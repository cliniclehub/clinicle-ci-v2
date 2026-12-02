// A deleted bot: what the platform kept for it goes (its memory, the runs it orchestrated, the findings it made, its
// data questions), nothing of its is sent or finished afterwards, and what other agents made stays.
import { describe, expect, it } from "vitest";

import { callTool, platformFixture, recordingDriver, unscoped, type PlatformFixture } from "./platform.testkit.ts";
import type { MemoryActor } from "./memory-gateway.ts";
import { PlatformCheckpointSaver } from "./semantic/checkpointer.ts";
import type { SqlDriver } from "./sql-connectors.ts";

const DELETED = "The agent was deleted.";
const SELECT = { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" };

/** "worker" (SQL, task tools, memory, delegation), "other" (SQL) and "boss", which may delegate to both. */
function bots(fixture: PlatformFixture, hook?: string) {
  const { ops, opsSpace } = fixture.knowledgeSetup();
  const { connector, mapping } = fixture.sqlSetup();
  const tool = fixture.platform.actions.saveTool(hook ? { name: "Ticketing", kind: "webhook", url: hook } : { name: "Follow-up list", kind: "follow_up" }, fixture.people.admin);
  const access = { everyone: false, teams: [ops.id], people: [] };
  const queries = (config: Parameters<Parameters<PlatformFixture["publish"]>[1]>[0]) => {
    config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    config.access = access;
  };
  fixture.publish("other", queries, "analytics");
  fixture.publish("worker", (config) => {
    queries(config);
    config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id];
    config.capabilities.taskExecution.toolIds = [tool.id];
    config.capabilities.longTermMemory.access = "read_write";
    config.capabilities.longTermMemory.scopes = ["user", "team"];
    config.capabilities.delegation.agentIds = ["other"];
  }, "hybrid");
  fixture.publish("boss", (config) => {
    config.capabilities.delegation.agentIds = ["worker", "other"];
    config.capabilities.delegation.scope = "listed";
    config.access = access;
  }, "orchestrator");
  return { tool };
}

const count = (fixture: PlatformFixture, sql: string, ...values: string[]) => unscoped(fixture.platform.db).get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...values)!.n;

describe("a deleted bot", () => {
  it("leaves no memory, run, finding, unsent action or data question behind", async () => {
    const fixture = platformFixture();
    const { tool } = bots(fixture);
    const { platform, people } = fixture;
    const remember = (botId: string, content: string, scope: "user" | "team") => platform.memory.write(
      { principal: people.alice, botId, policy: platform.authorizer.grantsFor(people.alice, "worker")!.longTerm } as MemoryActor,
      { scope, content, classification: "internal", provenance: {} }).record.id;
    const mine = [remember("worker", "Ward 4 reports on Fridays", "user"), remember("worker", "Escalate failed messages to the duty lead", "team")];
    const kept = remember("other", "Reporting closes at five", "user");

    const joint = platform.engine.start(people.alice, "boss", { goal: "Joint", steps: [
      { id: "read", agent_id: "worker", kind: "sql_query", input: SELECT },
      { id: "act", agent_id: "worker", kind: "prepare_action", input: { tool_id: tool.id, title: "Follow up" }, depends_on: ["read"] },
      { id: "after", agent_id: "other", kind: "sql_query", input: SELECT, depends_on: ["act"] },
      { id: "apart", agent_id: "other", kind: "sql_query", input: SELECT },
    ] });
    const own = platform.engine.start(people.alice, "worker", { goal: "Its own", steps: [{ id: "a", agent_id: "other", kind: "sql_query", input: SELECT }] });
    await fixture.until(() => platform.engine.view(joint.id)!.status === "waiting_approval" && platform.engine.view(own.id)!.status === "completed");
    const actionId = platform.engine.view(joint.id)!.steps.find(({ id }) => id === "act")!.actionId!;
    const grants = platform.authorizer.grantsFor(people.alice, "worker")!;
    const asked = await platform.semantic.ask({ principal: people.alice, botId: "worker", grants, question: "How many widgets were late?", conversationKey: "c" });
    expect(asked.status).toBe("clarify");
    expect(count(fixture, "analytics_queries WHERE bot_id = 'worker'")).toBe(1);
    expect(count(fixture, "graph_checkpoints WHERE thread_id = ?", asked.runId!)).toBeGreaterThan(0);

    platform.forgetBot("worker", "system:bot-deleted");
    await platform.engine.settled(joint.id);

    for (const id of mine) {
      expect(unscoped(platform.db).get("SELECT status, content, content_hash, provenance_json FROM memory_records WHERE id = ?", id))
        .toEqual({ status: "deleted", content: "", content_hash: "", provenance_json: "{}" });
    }
    expect(platform.memory.mine(people.alice).map(({ id }) => id)).toEqual([kept]);
    expect(platform.engine.view(own.id)).toBeNull();
    for (const table of ["workflow_steps", "workflow_checkpoints", "task_findings"]) expect(count(fixture, `${table} WHERE run_id = ?`, own.id)).toBe(0);
    expect(count(fixture, "task_findings WHERE producer_bot_id = 'worker'")).toBe(0);
    expect(count(fixture, "task_findings WHERE producer_bot_id = 'other' AND run_id = ?", joint.id)).toBe(1);
    const after = platform.engine.view(joint.id)!;
    expect(after.status).toBe("failed");
    expect(after.steps.map(({ id, status, error }) => [id, status, error])).toEqual([
      ["read", "completed", null], ["act", "failed", DELETED], ["after", "skipped", "A step it depends on did not complete."], ["apart", "completed", null],
    ]);
    expect(platform.actions.get(actionId)!.status).toBe("failed");
    await expect(platform.decideAction(actionId, people.alice, true)).rejects.toThrow("This action was already decided.");
    expect(platform.actions.followUps(people.admin)).toEqual([]);
    expect(count(fixture, "analytics_queries WHERE bot_id = 'worker'")).toBe(0);
    for (const table of ["graph_checkpoints", "graph_writes"]) expect(count(fixture, `${table} WHERE thread_id = ?`, asked.runId!)).toBe(0);
    expect(platform.semantic.runs.get(asked.runId!)).toBeNull();
    // The configuration it published stays for the audit trail, ended.
    expect(count(fixture, "bot_config_versions WHERE bot_id = 'worker'")).toBe(1);
    expect(platform.registry.published("worker")).toBeNull();
    expect(platform.registry.published("other")).not.toBeNull();
  });

  it("leaves nothing the Python app would resume its data question from", async () => {
    const fixture = platformFixture();
    bots(fixture);
    const { platform, people } = fixture;
    const grants = platform.authorizer.grantsFor(people.alice, "worker")!;
    const asked = await platform.semantic.ask({ principal: people.alice, botId: "worker", grants, question: "How many widgets were late?", conversationKey: "c" });
    expect(asked.status).toBe("clarify");
    // The Python app's own checkpoint tables (agentplatform/semantic/checkpoint.py), in the columns a delete reads.
    for (const table of ["graph_checkpoints_py", "graph_writes_py"]) {
      platform.db.db.exec(`CREATE TABLE ${table} (workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL)`);
      for (const thread of [asked.runId!, "another-run"]) unscoped(platform.db).run(`INSERT INTO ${table} VALUES (?, ?)`, platform.db.workspaceId, thread);
    }

    platform.forgetBot("worker", "system:bot-deleted");

    for (const table of ["graph_checkpoints_py", "graph_writes_py"]) {
      expect(unscoped(platform.db).all(`SELECT thread_id FROM ${table}`)).toEqual([{ thread_id: "another-run" }]);
    }
  });

  it("deletes both runtimes' saved progress of a run that is cleaned up", async () => {
    const fixture = platformFixture();
    const { db } = fixture.platform;
    const saver = new PlatformCheckpointSaver(db);
    // Without the Python app's tables, as a workspace it never ran in.
    await saver.deleteThread("run");
    for (const table of ["graph_checkpoints_py", "graph_writes_py"]) {
      db.db.exec(`CREATE TABLE ${table} (workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL)`);
      for (const thread of ["run", "another-run"]) unscoped(db).run(`INSERT INTO ${table} VALUES (?, ?)`, db.workspaceId, thread);
    }

    await saver.deleteThread("run");

    for (const table of ["graph_checkpoints_py", "graph_writes_py"]) {
      expect(unscoped(db).all(`SELECT thread_id FROM ${table}`)).toEqual([{ thread_id: "another-run" }]);
    }
  });

  it("keeps a memory another agent was told too, as that agent's, until it goes as well", () => {
    const fixture = platformFixture();
    bots(fixture);
    const { platform, people } = fixture;
    const write = (botId: string, content = "Reporting closes at five") => platform.memory.write(
      { principal: people.alice, botId, policy: platform.authorizer.grantsFor(people.alice, "worker")!.longTerm } as MemoryActor,
      { scope: "user", content, classification: "internal", provenance: { threadId: `thread-${botId}` } });
    const first = write("worker");
    expect(first.record.provenance).toEqual({ threadId: "thread-worker", botId: "worker", writtenFor: people.alice.id });
    for (const botId of ["other", "boss", "other", "worker"]) {
      const again = write(botId, "reporting  closes at FIVE");
      // One record, shown as its first writer's: who else was told it is not part of the view.
      expect(again).toMatchObject({ deduplicated: true, record: { id: first.record.id, botId: "worker" } });
      expect(again.record.provenance).toEqual(first.record.provenance);
    }
    expect(platform.memory.mine(people.alice).map(({ provenance }) => provenance)).toEqual([first.record.provenance]);

    platform.forgetBot("worker", "system:bot-deleted");
    expect(platform.memory.mine(people.alice)).toMatchObject([{ id: first.record.id, botId: "other", content: "Reporting closes at five",
      provenance: { threadId: "thread-other", botId: "other", writtenFor: people.alice.id } }]);
    expect(JSON.stringify(unscoped(platform.db).get("SELECT * FROM memory_records WHERE id = ?", first.record.id))).not.toContain("worker");

    platform.forgetBot("boss", "system:bot-deleted");
    expect(platform.memory.mine(people.alice)).toMatchObject([{ id: first.record.id, botId: "other" }]);
    platform.forgetBot("other", "system:bot-deleted");
    expect(platform.memory.mine(people.alice)).toEqual([]);
    expect(unscoped(platform.db).get("SELECT status, content, content_hash, provenance_json FROM memory_records WHERE id = ?", first.record.id))
      .toEqual({ status: "deleted", content: "", content_hash: "", provenance_json: "{}" });
  });

  it("finishes nothing of a step that was running when it went", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reading = 0;
    const inner = recordingDriver();
    const driver: SqlDriver = { ...inner, query: async (...args) => { reading++; await gate; return inner.query(...args); } };
    const fixture = platformFixture({ sqlDriver: driver });
    bots(fixture);
    const { platform, people } = fixture;
    const joint = platform.engine.start(people.alice, "boss", { goal: "Joint", steps: [{ id: "read", agent_id: "worker", kind: "sql_query", input: SELECT }] });
    const own = platform.engine.start(people.alice, "worker", { goal: "Its own", steps: [{ id: "a", agent_id: "other", kind: "sql_query", input: SELECT }] });
    await expect.poll(() => reading).toBe(2);
    const waiting = callTool(fixture, "worker", people.alice, "workflow_status", { run_id: own.id, wait_ms: 60_000 });

    platform.forgetBot("worker", "system:bot-deleted");
    expect((await waiting).text).toMatch(/No run of this person has that id/);
    release();
    await platform.engine.settled(joint.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(platform.engine.view(joint.id)!.steps.map(({ status, error, findingId }) => [status, error, findingId])).toEqual([["failed", DELETED, null]]);
    expect(count(fixture, "task_findings")).toBe(0);
    expect(count(fixture, "workflow_runs")).toBe(1);
    expect(count(fixture, "workflow_checkpoints WHERE run_id = ?", own.id)).toBe(0);
  });

  it("does not send again an action whose call was failing when it went", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sent = 0;
    const fixture = platformFixture({ fetch: (async () => { sent++; await gate; return new Response(null, { status: 503 }); }) as typeof fetch });
    const { tool } = bots(fixture, "https://tickets.clinic.test/hook");
    const { platform, people } = fixture;
    const run = platform.engine.start(people.alice, "boss", { goal: "Ticket", steps: [{ id: "act", agent_id: "worker", kind: "prepare_action", input: { tool_id: tool.id, title: "Open a ticket" } }] });
    await fixture.until(() => platform.engine.view(run.id)!.status === "waiting_approval");
    const actionId = platform.engine.view(run.id)!.steps[0]!.actionId!;
    await platform.decideAction(actionId, people.alice, true);
    await expect.poll(() => sent).toBe(1);

    platform.forgetBot("worker", "system:bot-deleted");
    release();
    await platform.engine.settled(run.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sent).toBe(1);
    expect(platform.actions.get(actionId)!.status).toBe("failed");
    expect(platform.actions.pending()).toEqual([]);
    expect(platform.engine.view(run.id)!.steps.map(({ status, error }) => [status, error])).toEqual([["failed", DELETED]]);
  });
});
