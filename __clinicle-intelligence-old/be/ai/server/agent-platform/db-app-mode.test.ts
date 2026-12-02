// The agent platform's store in "app" mode, as while the Python app writes agent-platform.db: opened read-only and
// query-only over the file its writer made, nothing created, altered, chmodded or minted, every write refused, the
// platform built over it without a single write and never started here; an audit row this server records goes to the
// writer instead.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AuditRowWrite } from "./audit.ts";
import { openPlatformDb, PlatformStoreNotReady, PlatformStoreNotWriter, platformDbPath, writesHere } from "./db.ts";
import { createAgentPlatform } from "./platform.ts";
import { memorySecrets, platformFixture, recordingDriver, unscoped } from "./platform.testkit.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "omb-platform-app-")); dirs.push(dir); return dir; };

/** The store's bytes and mode, and how much its write-ahead log holds: what a writer would change. A reader of a WAL
 * store may leave an empty log and its shared-memory index beside it (SQLite's own, never data). */
function files(dir: string) {
  const path = platformDbPath(dir);
  const wal = readdirSync(dir).includes("agent-platform.db-wal") ? statSync(`${path}-wal`).size : 0;
  return { db: createHash("sha256").update(readFileSync(path)).digest("hex"), mode: (statSync(path).mode & 0o777).toString(8), wal };
}

/** A store this server wrote, with a published SQL agent, closed: what the Python app would leave. */
function written(dir: string) {
  const fixture = platformFixture({ database: platformDbPath(dir), dataDir: dir });
  fixture.platform.db.run("INSERT OR IGNORE INTO platform_meta (key, value) VALUES ('workspace_id', ?)", fixture.workspaceId);
  const { connector, mapping } = fixture.sqlSetup();
  fixture.publish("sql-bot", (config) => {
    config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    config.access = { everyone: true, teams: [], people: [] };
  }, "analytics");
  fixture.platform.close();
  return fixture;
}

describe("the store in app mode", () => {
  it("reads what its writer wrote, with its workspace id, and writes nothing, not even the file's mode", () => {
    const dir = folder();
    const fixture = written(dir);
    const before = files(dir);
    const store = openPlatformDb(platformDbPath(dir), { writer: "app" });
    expect(store.writer).toBe("app");
    expect(writesHere(store)).toBe(false);
    expect(store.workspaceId).toBe(fixture.workspaceId);
    expect(unscoped(store).get<{ n: number }>("SELECT count(*) AS n FROM bot_publications")!.n).toBe(1);
    expect(() => store.run("DELETE FROM audit_events")).toThrow(PlatformStoreNotWriter);
    expect(() => store.transaction(() => 1)).toThrow(PlatformStoreNotWriter);
    // The raw connection refuses too: a write that skips the helpers still cannot land.
    expect(() => store.db.exec("DELETE FROM audit_events")).toThrow(/readonly|read-only|query_only/iu);
    expect(() => store.db.prepare("UPDATE bot_publications SET state = 'archived'").run()).toThrow();
    expect(unscoped(store).get<{ n: number }>("SELECT count(*) AS n FROM audit_events")!.n).toBeGreaterThan(0);
    store.close();
    expect(files(dir)).toEqual(before);
  });

  it("makes no file, folder or workspace id of its own: a store its writer has not made is not ready", () => {
    const dir = folder();
    const missing = join(dir, "nested", "agent-platform.db");
    expect(() => openPlatformDb(missing, { writer: "app" })).toThrow(PlatformStoreNotReady);
    expect(existsSync(join(dir, "nested"))).toBe(false);
    expect(() => openPlatformDb(":memory:", { writer: "app" })).toThrow(PlatformStoreNotReady);
    // An empty file (no tables), and tables with no workspace id yet.
    const here = openPlatformDb(join(dir, "agent-platform.db"));
    here.run("DELETE FROM platform_meta");
    here.close();
    expect(() => openPlatformDb(join(dir, "agent-platform.db"), { writer: "app" })).toThrow(PlatformStoreNotReady);
    expect(openPlatformDb(join(dir, "agent-platform.db"), { writer: "app", workspaceId: "ws_given" }).workspaceId).toBe("ws_given");
  });

  it("is this server's store, as before, unless asked otherwise", () => {
    const dir = folder();
    const store = openPlatformDb(join(dir, "agent-platform.db"));
    expect(store.writer).toBe("here");
    expect(writesHere(store) && writesHere({})).toBe(true);
    expect(store.run("INSERT INTO platform_meta (key, value) VALUES ('x', 'y')").changes).toBe(1);
    store.close();
  });
});

describe("the platform over a store in app mode", () => {
  it("is built without a write, answers the hot paths' reads, and is never started here", () => {
    const dir = folder();
    const fixture = written(dir);
    const before = files(dir);
    const forwarded: AuditRowWrite[] = [];
    const platform = createAgentPlatform({
      database: platformDbPath(dir), writer: "app", auditForward: (row) => forwarded.push(row), bots: { get: (id) => fixture.bots.get(id) ?? null },
      knowledge: fixture.knowledge, libraryDocuments: () => [], secrets: fixture.secrets, sqlDriver: recordingDriver(), background: true, now: () => 1_710_000_000_000,
    });
    expect(platform.writer).toBe("app");
    expect(platform.registry.published("sql-bot")?.config.capabilities.sqlExecution.enabled).toBe(true);
    expect(platform.sql.listConnectors().map(({ slug }) => slug)).toEqual(["reporting"]);
    expect(platform.teams.list()).toEqual([]);
    expect(platform.runtime.mounts("sql-bot")).toBe(true);
    expect(() => platform.start()).toThrow(PlatformStoreNotWriter);
    expect(() => platform.memory.sweep()).toThrow(PlatformStoreNotWriter);
    expect(() => platform.audit.prune(1)).toThrow(PlatformStoreNotWriter);
    // A delegation refused here is audited by the writer.
    expect(platform.delegationRefusal("sql-bot", "other", fixture.people.alice)).toMatch(/does not allow/u);
    expect(forwarded).toEqual([{ at: 1_710_000_000_000, actor: "alice@clinic.test", action: "delegation", targetKind: "bot", targetId: "other", outcome: "denied", detail: { from: "sql-bot" } }]);
    platform.close();
    expect(files(dir)).toEqual(before);
  });

  it("refuses an audit row it has nowhere to send", () => {
    const dir = folder();
    const fixture = written(dir);
    const platform = createAgentPlatform({
      database: platformDbPath(dir), writer: "app", bots: { get: (id) => fixture.bots.get(id) ?? null },
      knowledge: fixture.knowledge, libraryDocuments: () => [], secrets: memorySecrets(), sqlDriver: recordingDriver(),
    });
    expect(() => platform.audit.record({ actor: "x", action: "a", targetKind: "k", targetId: "t", outcome: "allowed" })).toThrow(PlatformStoreNotWriter);
    platform.close();
  });

  it("in this server's own mode still creates and alters the schema at start", () => {
    const dir = folder();
    platformFixture({ database: join(dir, "agent-platform.db"), dataDir: dir }).platform.close();
    const store = openPlatformDb(join(dir, "agent-platform.db"));
    store.db.exec("DROP TABLE alias_suggestions; DROP TABLE access_team_managers");
    store.close();
    const fixture = platformFixture({ database: join(dir, "agent-platform.db"), dataDir: dir });
    const tables = fixture.platform.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => name);
    expect(tables).toEqual(expect.arrayContaining(["alias_suggestions", "access_team_managers"]));
    fixture.platform.close();
  });
});
