// The hand-offs between the parts of the Data Context Engine, one test per interface, on one definition followed from a
// column SQL reports to a number a person is given: metadata, interpretation, proposals, clarification, validation,
// approval, the registry, the search index, the planner, the SQL guard, execution, the answer, and what a schema change, a
// withdrawal and a person without the right do to all of it. The data is real rows in an in-memory database, the platform
// database is a file that is closed and reopened part-way through, the embedding endpoint is a fake HTTP server behind
// the real client, and the vector store is the in-memory one. The same chain on real SQL Server, Milvus and a real
// embedding model is semantic.live.integration.test.ts.
//
// The tests run in order and share state on purpose: each interface is checked with what the one before it produced.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { MetricDefinition } from "../../../shared/semantic.ts";
import { memorySecrets, unscoped } from "../platform.testkit.ts";
import { memoryVectorStore } from "../vector-store.testkit.ts";
import { duckDriver, LATCH_ROWS, LATCH_VIEW, semanticFixture, type DuckDriver, type SemanticFixture, type TableSpec } from "./semantic.testkit.ts";

const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const MODEL = "qwen3-embedding:0.6b";
const COLLECTION = "semantic_glossary_qwen3_embedding_0_6b";
const EXPLANATION = "A completed lift is a state transition from zero to one for each LatchID. The same latch can perform multiple lifts.";
const columns: TableSpec["columns"] = [
  { name: "EventID", type: "bigint", nullable: false }, { name: "LatchID", type: "int", nullable: false, description: "The latch the reading belongs to" },
  { name: "EventTime", type: "datetime2", nullable: false }, { name: "State", type: "int", nullable: false }, { name: "Site", type: "nvarchar", maxLength: 20 },
];
const table = (overrides: Partial<Record<string, string>> = {}): TableSpec => ({ name: LATCH_VIEW, rows: LATCH_ROWS, columns: columns.map((column) => ({ ...column, type: overrides[column.name] ?? column.type })) });

const embedCalls: string[][] = [];
/** A stand-in embedding: text about lifts and latches points one way, and every other text its own way, far from the rest. */
function direction(text: string): number[] {
  const vector = Array.from({ length: 64 }, () => 0);
  if (/lift|latch|go up/iu.test(text)) vector[0] = 1;
  else vector[1 + [...text].reduce((sum, char) => (sum * 31 + char.codePointAt(0)!) % 63, 7)] = 1;
  return vector;
}
const embedEndpoint = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url).endsWith("/api/embed")) throw new Error(`unexpected request to ${String(url)}`);
  const body = JSON.parse(String(init?.body)) as { input: string[] };
  embedCalls.push(body.input);
  return new Response(JSON.stringify({ embeddings: body.input.map(direction) }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

describe("the interfaces between the engine's parts, on one definition from column to answer", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "semantic-contracts-"));
  const database = join(dataDir, "agent-platform.db");
  const secrets = memorySecrets();
  const vectors = memoryVectorStore();
  let driver: DuckDriver;
  let fx: SemanticFixture;
  let connectorId = "";
  let onboardingRun = "";
  let fingerprint = "";
  let timeQuestion = "";
  let liftQuestion = "";
  let metricId = "";
  let metricName = "";
  let answered: Awaited<ReturnType<SemanticFixture["ask"]>>;

  /** Opens the platform on the same database file, as a new server process would. */
  function open() {
    const opened = semanticFixture({ driver, now: () => NOW, database, dataDir, secrets, vectorStore: vectors, fetch: embedEndpoint });
    return opened;
  }
  const sqlQueries = () => fx.platform.audit.list({ action: "sql.query" });

  beforeAll(async () => {
    driver = await duckDriver([table()]);
    fx = open();
    fx.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "deterministic", timeoutMs: 10_000, embeddingModel: MODEL }, fx.people.admin);
    fx.semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: true }, fx.people.admin);
    connectorId = fx.connect().id;
  });

  it("1. metadata → semantic interpreter: every column, its type, description and profile reach the proposals, under one fingerprint", async () => {
    const run = await fx.semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" }, fx.people.admin);
    onboardingRun = run.id;
    const snapshot = fx.platform.discovery.latest(connectorId)!;
    fingerprint = snapshot.fingerprint;
    const view = snapshot.objects.find(({ name }) => name === LATCH_VIEW)!;
    const shape = (list: ReadonlyArray<{ name: string; type: string; nullable?: boolean }>) => list.map(({ name, type, nullable }) => `${name}:${type}:${nullable ?? true}`).sort();
    expect(shape(view.columns)).toEqual(shape(columns));
    expect(view.columns.find(({ name }) => name === "LatchID")!.description).toBe("The latch the reading belongs to");
    expect(view.columns.find(({ name }) => name === "Site")!.maxLength).toBe(20);
    // The profile: aggregates of the real rows, stored under the snapshot they were read from.
    const profiles = fx.platform.profiler.get(snapshot.id, LATCH_VIEW);
    expect(profiles.map(({ column }) => column).sort()).toEqual(columns.map(({ name }) => name).sort());
    expect(profiles.find(({ column }) => column === "State")).toMatchObject({ sampled: 16, nullFraction: 0, distinctInSample: 2, coded: true });
    // The proposals name the tenant, the source, the view, the column and the structure. No column was dropped on the way.
    const proposals = fx.semantic.onboarding.proposals({ runId: run.id });
    expect(proposals.every((proposal) => proposal.tenantId === fx.workspaceId && proposal.sourceId === connectorId && proposal.object === LATCH_VIEW && proposal.schemaFingerprint === fingerprint && proposal.runId === run.id)).toBe(true);
    expect([...new Set(proposals.flatMap(({ columnName }) => columnName ?? []))].sort()).toEqual(columns.map(({ name }) => name).sort());
    expect(proposals.every(({ evidenceReferences }) => evidenceReferences.some(({ kind, id }) => kind === "schema_snapshot" && id === snapshot.id))).toBe(true);
    // The state column's two values, with how often each occurs, are what a person is asked about; nothing was decided for them.
    const coded = fx.semantic.clarifications.list({ runId: run.id }).find(({ ambiguityType }) => ambiguityType === "coded_values")!;
    expect([...coded.context.values!].sort((a, b) => a.value.localeCompare(b.value))).toEqual([{ value: "0", count: 7 }, { value: "1", count: 9 }]);
    expect(proposals.find(({ columnName }) => columnName === "State")).toMatchObject({ requiresClarification: true, validationStatus: "unresolved", ambiguityType: "coded_values" });
    expect(fx.semantic.registry.approvedList()).toEqual([]);
  });

  it("2. semantic interpreter → proposal storage: proposals are rows, one per finding, and a second run adds none", async () => {
    const stored = () => fx.platform.db.all<{ proposal_key: string; run_id: string; validation_status: string }>("SELECT proposal_key, run_id, validation_status FROM semantic_proposals WHERE workspace_id = ? AND connector_id = ?", fx.workspaceId, connectorId);
    const before = stored();
    expect(before).toHaveLength(fx.semantic.onboarding.proposals({ connectorId }).length);
    expect(new Set(before.map(({ proposal_key }) => proposal_key)).size).toBe(before.length);
    const again = await fx.semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW], useModel: false }, fx.people.admin);
    expect(stored()).toHaveLength(before.length);
    // The second run found the same open questions and opened no new ones.
    expect(fx.semantic.clarifications.list({ status: "open" })).toHaveLength(3);
    await fx.semantic.onboarding.cancel(again.id, fx.people.admin);
  });

  it("3. clarification → workflow resume: a waiting run survives a restart and moves when its question is answered and approved", async () => {
    expect(fx.semantic.onboarding.get(onboardingRun)).toMatchObject({ status: "needs_clarification", step: "await_clarification" });
    const checkpoints = unscoped(fx.platform.db).get<{ n: number }>("SELECT COUNT(*) AS n FROM graph_checkpoints WHERE thread_id = ?", onboardingRun)!.n;
    expect(checkpoints).toBeGreaterThan(0);
    // A checkpoint holds where the run is, never the rows or values it read.
    const held = unscoped(fx.platform.db).all<{ checkpoint: Uint8Array }>("SELECT checkpoint FROM graph_checkpoints WHERE thread_id = ?", onboardingRun).map(({ checkpoint }) => Buffer.from(checkpoint).toString("utf8")).join("\n");
    expect(held).not.toMatch(/2026-01-01 0[89]:00:00|"topValues"/u);
    fx.platform.close();

    fx = open();
    expect(fx.semantic.onboarding.get(onboardingRun)).toMatchObject({ status: "needs_clarification", step: "await_clarification" });
    const time = fx.semantic.clarifications.list({ runId: onboardingRun }).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
    timeQuestion = time.id;
    const waiting = await fx.semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, fx.people.carol);
    expect(waiting.request.status).toBe("pending_approval");
    // The same answer sent again (a double click, a retried request) is one answer.
    await fx.semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, fx.people.carol);
    expect(fx.semantic.clarifications.get(time.id)!.answers).toHaveLength(1);
    const decided = await fx.semantic.decideClarification(time.id, true, fx.people.bob);
    expect(decided.request.status).toBe("resolved");
    // The run it belongs to was moved along by the decision, in the new process, and still waits for the other two questions.
    expect(decided.runs.map(({ id }) => id)).toEqual([onboardingRun]);
    expect(fx.semantic.onboarding.get(onboardingRun)!.status).toBe("needs_clarification");
    fx.bot("latches", connectorId, [fx.platform.sql.listMappingSets()[0]!.id], [LATCH_VIEW]);
  });

  it("4. clarification → validation: an explanation is checked against the real structure and rows before it can be proposed", async () => {
    const asked = await fx.ask("latches", fx.people.alice, "How many lifts happened today?");
    expect(asked).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    liftQuestion = asked.clarificationId!;
    expect(fx.semantic.clarifications.get(liftQuestion)).toMatchObject({ ambiguityType: "unknown_term", runId: asked.runId, context: { askedQuestions: ["How many lifts happened today?"] } });
    // A rule over a column that does not exist is not a proposal: the person is told what is missing.
    const wrong = await fx.semantic.answer(liftQuestion, { kind: "definition", text: "A lift is a 5 → 9 transition for each LatchID." }, fx.people.carol);
    expect(wrong.request.status).toBe("open");
    expect(wrong.request.definitionIds).toEqual([]);
    expect(wrong.request.answers.at(-1)!.validation).toMatchObject({ status: "incomplete", followUp: expect.stringMatching(/holds both/u) });
    const right = await fx.semantic.answer(liftQuestion, { kind: "definition", text: EXPLANATION }, fx.people.carol);
    expect(right.request.status).toBe("pending_approval");
    expect(right.request.answers.at(-1)).toMatchObject({ text: EXPLANATION, actor: "carol@clinic.test", actorRole: "steward", validation: { status: "valid" },
      extracted: expect.arrayContaining([expect.objectContaining({ kind: "metric", summary: expect.stringContaining("State goes from 0 to 1 for one LatchID") })]) });
    const metric = right.request.definitionIds.map((id) => fx.semantic.registry.get(id)!).find(({ kind }) => kind === "metric")!;
    metricId = metric.id;
    // The rule was run on the rows first: its evidence says what was sampled, under the structure it was sampled from.
    expect(metric).toMatchObject({ status: "pending_approval", version: 1 });
    expect(metric.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "validation", version: fingerprint.slice(0, 16), note: expect.stringContaining("sampled 16, entities 4") }),
      expect.objectContaining({ kind: "answer" }),
    ]));
  });

  it("5. approval → semantic registry: only an approver who did not give the answer makes it knowledge, as a version with its history", async () => {
    // An answer is evidence. It approves nothing: the question still cannot be answered.
    expect((await fx.ask("latches", fx.people.alice, "How many lifts happened today?", "still")).status).toBe("clarify");
    await expect(fx.semantic.decideClarification(liftQuestion, true, fx.people.carol)).rejects.toMatchObject({ status: 403 });
    await expect(fx.semantic.decideClarification(liftQuestion, true, fx.people.alice)).rejects.toMatchObject({ status: 403 });
    expect(fx.semantic.registry.approved(metricId)).toBeNull();
    const decided = await fx.semantic.decideClarification(liftQuestion, true, fx.people.bob, "Confirmed with the plant");
    expect(decided.request.status).toBe("resolved");
    const approved = fx.semantic.registry.approved(metricId)!;
    expect(approved).toMatchObject({ status: "approved", version: 1, kind: "metric", connectorId });
    metricName = (approved.body as MetricDefinition).metric.name;
    expect(fx.semantic.registry.history(metricId).map(({ decision, actor }) => `${decision}:${actor}`)).toEqual(expect.arrayContaining(["submitted:carol@clinic.test", "approved:bob@clinic.test"]));
    // Approved meaning and an approved source are two decisions: both exist, each with its own record.
    expect(fx.semantic.registry.approvedList({ kind: "concept" }).some(({ body }) => (body as { key: string }).key === (approved.body as MetricDefinition).conceptKey)).toBe(true);
    expect(fx.platform.sql.approvedMappingSet(approved.mappingSetId!)!.definition.metrics!.some(({ id }) => id === (approved.body as MetricDefinition).metric.id)).toBe(true);
    // The caller was told the vector index had not caught up yet.
    expect(decided.index.pending).toBeGreaterThan(0);
  });

  it("6. semantic registry → search index: the approved version is an index entry at once and a vector once the queue has run", async () => {
    const entry = fx.platform.db.get<{ kind: string; ref_json: string; active: number; vector_hash: string | null; content_hash: string }>("SELECT kind, ref_json, active, vector_hash, content_hash FROM semantic_index WHERE workspace_id = ? AND doc_id = ?", fx.workspaceId, `def:${metricId}`)!;
    expect(entry).toMatchObject({ kind: "metric", active: 1, vector_hash: null });
    expect(JSON.parse(entry.ref_json)).toMatchObject({ definitionId: metricId, version: 1, metricId: expect.any(String), mappingSetId: expect.any(String) });
    expect(await fx.semantic.index.sync()).toMatchObject({ retryable: 0, failed: 0, waiting: 0 });
    expect(vectors.rows(COLLECTION)).toEqual(expect.arrayContaining([expect.objectContaining({ workspaceId: fx.workspaceId, scope: "glossary", kind: "metric", entry: `def:${metricId}`, ref: metricId, version: 1, hash: entry.content_hash })]));
    const status = fx.semantic.index.status();
    expect(status).toMatchObject({ store: "memory", vectors: "on", model: MODEL, failed: 0 });
    expect(status.synced).toBe(status.entries);
    // What was embedded: approved definitions and the question that led to one. No answer text, no row of the data.
    expect(embedCalls.flat().some((text) => /2026-01-0|EventID|\b16\b/u.test(text))).toBe(false);
  });

  it("7. search index → canonical registry: a hit is only as good as the record it points at, read at search time", async () => {
    const find = async (query: string) => (await fx.semantic.resolve(query, fx.people.bob)).hits.filter(({ ref }) => ref.definitionId === metricId);
    expect(await find("completed lifts")).toMatchObject([{ kind: "metric", how: "exact", authoritative: true, title: metricName, ref: { definitionId: metricId, version: 1 } }]);
    expect(await find("how often did the latches go up")).toMatchObject([{ how: "vector", authoritative: true }]);
    // The index is tampered with to claim a version the registry never approved: the hit stops being authoritative.
    const ref = fx.platform.db.get<{ ref_json: string }>("SELECT ref_json FROM semantic_index WHERE workspace_id = ? AND doc_id = ?", fx.workspaceId, `def:${metricId}`)!.ref_json;
    fx.platform.db.run("UPDATE semantic_index SET ref_json = ? WHERE workspace_id = ? AND doc_id = ?", JSON.stringify({ ...JSON.parse(ref), version: 7 }), fx.workspaceId, `def:${metricId}`);
    expect(await find("completed lifts")).toMatchObject([{ authoritative: false }]);
    // An entry pointing at a record that does not exist is dropped and turned off.
    fx.platform.db.run("UPDATE semantic_index SET ref_json = ? WHERE workspace_id = ? AND doc_id = ?", JSON.stringify({ definitionId: "met_does_not_exist", version: 1 }), fx.workspaceId, `def:${metricId}`);
    expect((await fx.semantic.resolve("completed lifts", fx.people.bob)).hits.filter(({ kind }) => kind === "metric")).toEqual([]);
    // Rebuilding from the registry puts the true entry back.
    fx.semantic.start();
    await fx.semantic.index.sync();
    expect(await find("completed lifts")).toMatchObject([{ authoritative: true, ref: { version: 1 } }]);
  });

  it("8. registry → analytics planner: another employee's question is planned on the approved metric, and the answer records which version", async () => {
    answered = await fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "bob-1");
    expect(answered).toMatchObject({ status: "answered", outcome: "completed", value: 1 });
    expect(answered.clarificationId ?? null).toBeNull();
    const approved = fx.semantic.registry.approved(metricId)!;
    expect(answered.plan).toMatchObject({ metric: (approved.body as MetricDefinition).metric.id, mappingSetId: approved.mappingSetId });
    expect(fx.platform.db.get("SELECT definition_id, definition_version, outcome, run_id FROM analytics_queries WHERE workspace_id = ? AND run_id = ?", fx.workspaceId, answered.runId!))
      .toEqual({ definition_id: metricId, definition_version: 1, outcome: "completed", run_id: answered.runId });
    // The words of the people who asked before it was defined now resolve to it, as verified examples.
    expect(fx.semantic.index.examples({ status: "verified" })).toEqual(expect.arrayContaining([expect.objectContaining({ question: "How many lifts happened today?", metricDefinitionId: metricId, clarificationId: liftQuestion })]));
    expect(await fx.ask("latches", fx.people.alice, "number of lifts on 2026-01-01", "alice-2")).toMatchObject({ status: "answered", value: 4 });
    expect(await fx.ask("latches", fx.people.carol, "lift count on 2026-01-01", "carol-2")).toMatchObject({ status: "answered", value: 4 });
    // A phrase nobody approved as meaning the same is not treated as the same.
    expect((await fx.ask("latches", fx.people.bob, "Count latch cycles.", "bob-2")).status).not.toBe("answered");
  });

  it("9. planner → SQL validator: what is compiled from the typed rule is one guarded SELECT over the granted view, with bound values", () => {
    const { sql, parameters } = driver.calls.findLast(({ sql: text }) => /LAG\s*\(/iu.test(text))!;
    expect(sql).toMatch(/^\s*SELECT/iu);
    expect(sql).toMatch(/LAG \(e\.\[State\]\) OVER \(PARTITION BY e\.\[LatchID\] ORDER BY e\.\[EventTime\], e\.\[State\]\)/u);
    // Repeated readings count once, and the states compared are bound values too.
    expect(sql).toMatch(/SELECT DISTINCT t\.\[LatchID\], t\.\[EventTime\], t\.\[State\]/u);
    expect(sql).toMatch(/s\.state_now = @p\d+ AND s\.state_before = @p\d+/u);
    expect(sql).toMatch(/\[dbo\]\.\[vw_LatchHistory\]/u);
    expect(sql).not.toMatch(/;|--|\b(?:INSERT|UPDATE|DELETE|MERGE|EXEC|DROP)\b/iu);
    // Dates and states travel as parameters, never inside the statement.
    expect(sql).not.toMatch(/2026-01-0\d/u);
    expect(Object.values(parameters).some((value) => String(value).startsWith("2026-01-0"))).toBe(true);
  });

  it("10. SQL validator → executor: nothing but a read of granted views is run, whoever asks for it", async () => {
    const grants = fx.platform.authorizer.grantsFor(fx.people.bob, "latches")!;
    const before = driver.calls.length;
    for (const statement of ["DELETE FROM dbo.vw_LatchHistory", "SELECT * FROM dbo.vw_LatchHistory; DROP TABLE dbo.vw_LatchHistory", "SELECT name FROM sys.tables", "SELECT * FROM dbo.Salaries"]) {
      await expect(fx.platform.sql.run(fx.people.bob, "latches", grants.sql!, { sql: statement, trace: "contract-10" })).rejects.toMatchObject({ status: expect.any(Number) });
    }
    expect(driver.calls.length).toBe(before);
    expect(sqlQueries().filter(({ detail }) => (detail as { run?: string }).run === "contract-10").map(({ outcome }) => outcome)).toEqual(["denied", "denied", "denied", "denied"]);
  });

  it("11. executor → answer: the number given is the number the database returned, with what the rule could not count, under one run id", async () => {
    // The same count, written by hand and run on the same rows.
    const byHand = await driver.query({} as never, `SELECT COUNT(*) AS n FROM (SELECT EventTime, State, LAG(State) OVER (PARTITION BY LatchID ORDER BY EventTime, State) AS previous
      FROM (SELECT DISTINCT LatchID, EventTime, State FROM dbo.vw_LatchHistory WHERE EventTime >= '2025-12-03' AND EventTime < '2026-01-03') AS readings) AS ordered
      WHERE State = 1 AND previous = 0 AND EventTime >= '2026-01-02'`, {}, { maxRows: 5, timeoutMs: 5_000 });
    expect(answered.value).toBe(Number(byHand.rows[0]![0]));
    expect(answered.text).toContain(`${metricName}: 1`);
    const day = await fx.ask("latches", fx.people.bob, "How many lifts on 2026-01-01?", "bob-3");
    expect(day).toMatchObject({ status: "answered", value: 4, caveats: [expect.stringContaining("2 events have no earlier state")] });
    // One question followed end to end by its run id: asked, queried, answered, stored.
    const trail = fx.platform.audit.list({}).filter(({ detail }) => (detail as { run?: string } | null)?.run === answered.runId).map(({ action, outcome }) => `${action}:${outcome}`);
    expect(trail).toEqual(expect.arrayContaining(["sql.query:allowed", "analytics.ask:allowed"]));
    expect(fx.semantic.runs.get(answered.runId!)).toMatchObject({ kind: "analytics", status: "completed" });
  });

  it("12. schema drift → mapping invalidation: a changed column stops the rule built on it until someone looks again", async () => {
    await driver.setTable(table({ State: "varchar" }));
    const taken = await fx.platform.discovery.snapshot(connectorId, fx.people.admin);
    expect(taken.unchanged).toBe(false);
    expect(fx.semantic.registry.get(metricId)).toMatchObject({ status: "stale", staleReason: expect.stringMatching(/State/u) });
    const before = driver.calls.length;
    const blocked = await fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "bob-4");
    expect(blocked.status).not.toBe("answered");
    expect(blocked.value).toBeUndefined();
    expect(driver.calls.length).toBe(before);
    // The examples learned from it stop resolving questions, and the index stops calling it current.
    expect(fx.semantic.index.examples({ status: "verified" }).filter(({ metricDefinitionId }) => metricDefinitionId === metricId)).toEqual([]);
    expect((await fx.semantic.resolve("completed lifts", fx.people.bob)).hits.filter(({ ref, authoritative }) => ref.definitionId === metricId && authoritative)).toEqual([]);
    // The column goes back to what was approved and an approver confirms the rule against it: it answers again.
    await driver.setTable(table());
    await fx.platform.discovery.snapshot(connectorId, fx.people.admin);
    expect(fx.semantic.registry.get(metricId)!.status).toBe("stale");
    await expect(Promise.resolve().then(() => fx.semantic.registry.revalidate(metricId, fx.people.alice))).rejects.toMatchObject({ status: 403 });
    fx.semantic.registry.revalidate(metricId, fx.people.bob, "State is an int again");
    expect(fx.semantic.registry.approved(metricId)).toMatchObject({ status: "approved" });
    expect(await fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "bob-5")).toMatchObject({ status: "answered", value: 1 });
  });

  it("13. revocation → retrieval invalidation: a withdrawn definition is found by nothing and runs nothing, at once", async () => {
    await fx.semantic.index.sync();
    expect(vectors.rows(COLLECTION).some(({ ref }) => ref === metricId)).toBe(true);
    fx.semantic.registry.deprecate(metricId, fx.people.bob, "Replaced by the plant's own count");
    // Before the queue has run: the vector is still in the store, and nothing finds or uses the definition.
    expect(vectors.rows(COLLECTION).some(({ ref }) => ref === metricId)).toBe(true);
    for (const query of ["completed lifts", "how often did the latches go up"]) {
      expect((await fx.semantic.resolve(query, fx.people.bob)).hits.filter(({ ref, authoritative }) => ref.definitionId === metricId && authoritative)).toEqual([]);
    }
    const before = driver.calls.length;
    const after = await fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "bob-6");
    expect(after.status).not.toBe("answered");
    expect(after.value).toBeUndefined();
    expect(driver.calls.length).toBe(before);
    expect(await fx.semantic.index.sync()).toMatchObject({ failed: 0, retryable: 0, waiting: 0 });
    expect(vectors.rows(COLLECTION).some(({ ref }) => ref === metricId)).toBe(false);
    // The history of what it was and who withdrew it is kept.
    expect(fx.semantic.registry.history(metricId).map(({ decision }) => decision)).toEqual(expect.arrayContaining(["approved", "deprecated"]));
  });

  it("14. authorization → every knowledge and execution path: another workspace, a member and a person without the bot get nothing", async () => {
    const { semantic, people, platform } = fx;
    // Another workspace's administrator.
    await expect(semantic.resolve("completed lifts", people.stranger)).rejects.toMatchObject({ status: 403 });
    expect(() => semantic.overview(people.stranger)).toThrow(expect.objectContaining({ status: 403 }));
    await expect(semantic.answer(timeQuestion, { kind: "skip" }, people.stranger)).rejects.toMatchObject({ status: expect.any(Number) });
    await expect(semantic.indexAction("sync", people.stranger)).rejects.toMatchObject({ status: 403 });
    expect(platform.authorizer.grantsFor(people.stranger, "latches")).toBeNull();
    // A member of this workspace who neither explains nor approves.
    const open = semantic.clarifications.list({ status: "open" })[0]!;
    await expect(semantic.answer(open.id, { kind: "definition", text: "0 means down" }, people.alice)).rejects.toMatchObject({ status: 403 });
    await expect(semantic.decideClarification(open.id, true, people.alice)).rejects.toMatchObject({ status: 403 });
    expect(() => semantic.propose("concept", { key: "x", name: "X", description: "", synonyms: [] }, people.alice)).toThrow(expect.objectContaining({ status: 403 }));
    await expect(semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW] }, people.alice)).rejects.toMatchObject({ status: 403 });
    const seen = semantic.overview(people.alice);
    expect(seen).toMatchObject({ clarifications: [], runs: [], examples: [] });
    expect(seen.index).toBeUndefined();
    expect(seen.definitions.every(({ kind, status }) => kind === "concept" && status === "approved")).toBe(true);
    // A waiting question is continued only by the person who asked it.
    const waiting = await fx.ask("latches", people.alice, "How many gizmos were assembled?", "alice-9");
    expect(waiting.outcome).toBe("needs_clarification");
    await expect(semantic.resumeAsk(waiting.runId!, people.bob, (botId) => platform.authorizer.grantsFor(people.bob, botId))).rejects.toMatchObject({ status: 404 });
    // A bot that grants no SQL gives its user no way to the data.
    fx.publish("no-data", (config) => { config.access = { everyone: true, teams: [], people: [] }; });
    expect(platform.authorizer.grantsFor(people.alice, "no-data")?.sql ?? null).toBeNull();
    // Every refusal above is on the audit log.
    expect(platform.audit.list({ limit: 500 }).filter(({ outcome }) => outcome === "denied").length).toBeGreaterThanOrEqual(6);
    fx.platform.close();
  });
});
