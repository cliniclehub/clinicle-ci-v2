// SPEC-P6 T tests 16 and 17 (S6-4): the platform store's get, all and run check each statement before it is prepared, in both
// modes, and bind `:ws` from the store's own workspace id. The statements of the modules are checked by tenancy/platform-statements.test.ts.
// Another workspace's rows in the same file are made through its own platform: its runs, actions, memory, publications and
// teams are neither found nor changed from this one, and the audience stamp does not move with them.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UnscopedQueryError } from "../tenancy/scoped.ts";
import { openPlatformDb, platformDbPath } from "./db.ts";
import type { MemoryActor } from "./memory-gateway.ts";
import { asWorkspace, platformFixture, unscoped, type PlatformFixture } from "./platform.testkit.ts";
import { PlatformCheckpointSaver } from "./semantic/checkpointer.ts";
import { AUDIENCE_STAMP } from "./teams.ts";

const dirs: string[] = [];
const fixtures: PlatformFixture[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.platform.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-platform-scoped-"));
  dirs.push(dir);
  return dir;
};
/** A workspace's platform on `database`, whose runs wait to be started (nothing pumps them). */
const workspace = (database: string, workspaceId: string) => {
  const fixture = platformFixture({ database, dataDir: tempDir(), workspaceId, defer: () => {} });
  fixtures.push(fixture);
  return fixture;
};
/** A run of one knowledge step, an action awaiting approval and an organisation memory, through the workspace's own platform. */
function rowsOf(fixture: PlatformFixture) {
  const { opsSpace } = fixture.knowledgeSetup();
  const audience = { everyone: true, teams: [], people: [] };
  fixture.publish("doc-bot", (config) => {
    config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id];
    config.capabilities.longTermMemory = { ...config.capabilities.longTermMemory, enabled: true, access: "read_write", scopes: ["user", "organization"] };
    config.access = audience;
  }, "document");
  fixture.publish("orchestrator", (config) => {
    config.capabilities.delegation.agentIds = ["doc-bot"];
    config.capabilities.delegation.scope = "listed";
    config.access = audience;
  }, "orchestrator");
  const start = () => fixture.platform.engine.start(fixture.people.alice, "orchestrator", {
    goal: "Delivery check", steps: [{ id: "a", agent_id: "doc-bot", kind: "knowledge_search", input: { query: "delivery" } }],
  }).id;
  const tool = fixture.platform.actions.saveTool({ name: "Follow-up list", kind: "follow_up" }, fixture.people.admin);
  const action = fixture.platform.actions.request(fixture.people.alice, "doc-bot", tool.id, { title: "Call the lab back", detail: "About the results." }).id;
  const policy = fixture.platform.authorizer.grantsFor(fixture.people.admin, "doc-bot")!.longTerm;
  fixture.platform.memory.write({ principal: fixture.people.admin, botId: "doc-bot", policy }, { scope: "organization", content: "The clinic opens at 8am.", classification: "internal", provenance: {} });
  const memory = unscoped(fixture.platform.db).get<{ id: string }>("SELECT id FROM memory_records WHERE workspace_id = ?", fixture.workspaceId)!.id;
  return { run: start(), start, action, memory };
}
const TABLES = ["workflow_runs", "workflow_steps", "workflow_checkpoints", "action_receipts", "memory_records", "task_findings", "bot_publications", "access_teams", "graph_checkpoints"];
const everyRow = (fixture: PlatformFixture) => Object.fromEntries(TABLES.map((table) => [table, unscoped(fixture.platform.db).all(`SELECT * FROM ${table} ORDER BY rowid`)]));

const MEMORY = (id: string, ws: string) => ["INSERT INTO memory_records (id, workspace_id, memory_type, scope, owner_ref, bot_id, content, content_hash, classification, provenance_json, status, created_by, created_at, updated_at) "
  + "VALUES (?, ?, 'long_term', 'user', 'u', 'b', 'c', 'h', 'internal', '{}', 'active', 'u', 1, 1)", id, ws] as const;

describe("PlatformDb checks every statement (tests 16 and 17)", () => {
  it("refuses a statement on a tenant table that does not filter its workspace, on get, all and run", () => {
    const db = openPlatformDb(":memory:", { workspaceId: "ws_a" });
    expect(() => db.get("SELECT * FROM memory_records WHERE id = ?", "m1")).toThrow(UnscopedQueryError);
    expect(() => db.all("SELECT * FROM memory_records")).toThrow(UnscopedQueryError);
    expect(() => db.run("UPDATE memory_records SET status = 'deleted' WHERE id = ?", "m1")).toThrow(UnscopedQueryError);
    expect(() => db.run("INSERT OR REPLACE INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) VALUES (?, 'k', '{}', 'u', 1)", "ws_a")).toThrow(UnscopedQueryError);
    db.close();
  });

  it("binds :ws from the store, so another workspace's row with the same id is neither read nor changed", () => {
    const db = openPlatformDb(":memory:", { workspaceId: "ws_a" });
    unscoped(db).run(...MEMORY("m1", "ws_a"));
    unscoped(db).run("INSERT INTO memory_records SELECT 'm2', 'ws_b', memory_type, scope, owner_ref, bot_id, collection, content, content_hash, classification, source_spaces_json, provenance_json, confidence, status, supersedes_id, created_by, created_at, updated_at, expires_at FROM memory_records WHERE id = 'm1'");
    expect(db.run("UPDATE memory_records SET status = 'deleted' WHERE workspace_id = :ws AND id IN ('m1', 'm2')").changes).toBe(1);
    expect(db.get("SELECT id FROM memory_records WHERE workspace_id = :ws AND id = ?", "m2")).toBeUndefined();
    expect(unscoped(db).get<{ status: string }>("SELECT status FROM memory_records WHERE id = 'm2'")!.status).toBe("active");
    db.close();
  });

  it("refuses a positional workspace filter that was not given this store's id, and a child table without its run", () => {
    const db = openPlatformDb(":memory:", { workspaceId: "ws_a" });
    expect(() => db.get("SELECT * FROM memory_records WHERE workspace_id = ?", "ws_b")).toThrow("the workspace id is not among the parameters");
    expect(db.all("SELECT * FROM memory_records WHERE workspace_id = ?", "ws_a")).toEqual([]);
    expect(() => db.all("SELECT * FROM workflow_steps WHERE run_id = ?", "run_1")).toThrow("workflow_steps is reached only through workflow_runs");
    // A store over the same file as another workspace is checked against that workspace.
    expect(() => asWorkspace(db, "ws_b").get("SELECT * FROM memory_records WHERE workspace_id = ?", "ws_a")).toThrow(UnscopedQueryError);
    db.close();
  });

  it("checks reads in app mode too, and refuses its writes as before", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-platform-scoped-"));
    dirs.push(dir);
    openPlatformDb(platformDbPath(dir), { workspaceId: "ws_a" }).close();
    const app = openPlatformDb(platformDbPath(dir), { writer: "app", workspaceId: "ws_a" });
    expect(app.workspaceId).toBe("ws_a");
    expect(() => app.all("SELECT * FROM memory_records")).toThrow(UnscopedQueryError);
    expect(app.all("SELECT * FROM memory_records WHERE workspace_id = :ws")).toEqual([]);
    expect(() => app.run("DELETE FROM memory_records WHERE workspace_id = :ws")).toThrow("The Python app writes");
    app.close();
  });
});

describe("another workspace's ids in the same file (test 16)", () => {
  it("finds nothing by another workspace's run, action or memory id, and no write of this one changes its rows", async () => {
    const database = join(tempDir(), "shared.db");
    const theirs = rowsOf(workspace(database, "ws_b"));
    const mine = workspace(database, "ws_a");
    const before = everyRow(mine);
    const { engine, actions, memory } = mine.platform;
    expect([engine.view(theirs.run), engine.principalOf(theirs.run), engine.checkpoints(theirs.run), engine.list()]).toEqual([null, null, [], []]);
    expect(engine.runningSqlStep(theirs.run, "a")).toEqual({ refused: "No such running SQL step." });
    expect(() => engine.findings(mine.people.admin, "orchestrator", theirs.run)).toThrow("No such run for this person.");
    expect(() => engine.cancel(mine.people.admin, theirs.run)).toThrow("No such run.");
    expect([actions.get(theirs.action), actions.principalOf(theirs.action), actions.list()]).toEqual([null, null, []]);
    expect(() => actions.decide(theirs.action, mine.people.admin, true)).toThrow("No such action.");
    expect(memory.delete({ principal: mine.people.admin, botId: "doc-bot" } as MemoryActor, theirs.memory)).toBe(false);
    // The writes that sweep by a bot or by this workspace: a deleted bot of the same id, a restart, a decided action.
    mine.platform.forgetBot("doc-bot", mine.people.admin);
    mine.platform.forgetBot("orchestrator", mine.people.admin);
    engine.actionDecided(theirs.action);
    expect(engine.resume()).toBe(0);
    const saver = new PlatformCheckpointSaver(mine.platform.db);
    const listed = [];
    for await (const tuple of saver.list({ configurable: { thread_id: theirs.run } })) listed.push(tuple);
    expect(listed).toEqual([]);
    expect(everyRow(mine)).toEqual(before);
  });

  it("cancels a run, and a child row for a run that went meanwhile fails as the foreign key did, not as a silent 0-row insert", () => {
    const fixture = workspace(join(tempDir(), "platform.db"), "ws_a");
    const { run, start } = rowsOf(fixture);
    const { engine } = fixture.platform;
    engine.cancel(fixture.people.alice, run);
    expect(engine.view(run)).toMatchObject({ status: "cancelled", steps: [{ id: "a", status: "skipped" }] });
    expect(engine.checkpoints(run).map(({ state }) => state)).toEqual(["run.started", "run.cancelled"]);

    // Another writer of the file (the Python app shares it) removes the run between the engine's read and its checkpoint.
    const other = start();
    const write = fixture.platform.db.run;
    vi.spyOn(fixture.platform.db, "run").mockImplementation((sql, ...params) => {
      if (sql.startsWith("INSERT INTO workflow_checkpoints")) {
        for (const table of ["workflow_checkpoints", "workflow_steps"]) unscoped(fixture.platform.db).run(`DELETE FROM ${table} WHERE run_id = ?`, other);
        unscoped(fixture.platform.db).run("DELETE FROM workflow_runs WHERE id = ?", other);
      }
      return write(sql, ...params);
    });
    expect(() => engine.cancel(fixture.people.alice, other)).toThrow("FOREIGN KEY constraint failed");
  });

  it("lists this workspace's graph checkpoints only, also under another's copy with the same ids", async () => {
    const fixture = workspace(join(tempDir(), "platform.db"), "ws_a");
    const saver = new PlatformCheckpointSaver(fixture.platform.db, () => 1);
    const config = { configurable: { thread_id: "thread-1", checkpoint_ns: "" } };
    await saver.put(config, { v: 4, id: "cp-1", ts: "2026-11-30T00:00:00.000Z", channel_values: {}, channel_versions: {}, versions_seen: {} }, { source: "input", step: 0, parents: {} }, {});
    unscoped(fixture.platform.db).run(`INSERT INTO graph_checkpoints (workspace_id, thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, created_at)
      SELECT 'ws_b', thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, created_at FROM graph_checkpoints`);
    const listed = [];
    for await (const tuple of saver.list(config)) listed.push(tuple.config.configurable?.checkpoint_id);
    expect(listed).toEqual(["cp-1"]);
  });
});

describe("the audience stamp (test 17)", () => {
  it("moves with this workspace's publications and teams, never with another's", () => {
    const database = join(tempDir(), "shared.db");
    const mine = workspace(database, "ws_a");
    const theirs = workspace(database, "ws_b");
    const stamp = () => mine.platform.db.get<{ stamp: string }>(AUDIENCE_STAMP)!.stamp;
    const empty = stamp();
    theirs.publish("their-bot", (config) => { config.access.everyone = true; });
    theirs.platform.teams.save({ name: "Their team", members: ["bob@clinic.test"] }, theirs.people.admin);
    expect(stamp()).toBe(empty);
    mine.publish("my-bot", (config) => { config.access.everyone = true; });
    const published = stamp();
    expect(published).not.toBe(empty);
    mine.platform.teams.save({ name: "My team", members: ["bob@clinic.test"] }, mine.people.admin);
    expect(stamp()).not.toBe(published);
  });
});
