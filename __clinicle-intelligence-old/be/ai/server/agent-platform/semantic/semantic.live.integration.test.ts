// The whole chain on real systems, opt-in and local only. Nothing here is mocked that an environment variable can make real:
//
//   OMB_TEST_MILVUS_URL='http://127.0.0.1:19530'
//       the vector store's contract on a real Milvus, in collections of its own that are dropped afterwards
//   OMB_TEST_OLLAMA_EMBED='{"url":"http://127.0.0.1:11434","model":"qwen3-embedding:0.6b"}'
//       with Milvus: the glossary index's lifecycle with real embeddings
//   OMB_TEST_LATCH_MSSQL='{"host":"127.0.0.1","port":51433,"adminUser":"sa","adminPassword":"…"}'
//       the lift scenario on SQL Server: the test creates a database of its own with the synthetic latch history, a view
//       and a login that may only SELECT from that view, runs the engine as that login through the production driver,
//       and drops the database and the login afterwards. The admin login is used for that set-up and for the
//       hand-written SQL the answers are checked against, never by the engine.
//
// OMB_TEST_REPORT=<file> writes the timings measured along the way.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MetricDefinition } from "../../../shared/semantic.ts";
import { mssqlDriver } from "../mssql-driver.ts";
import { memoryVectorStore } from "../vector-store.testkit.ts";
import { collectionFor, createMilvusVectorStore, type VectorRecord, type VectorStore } from "../vector-store.ts";
import { duckDriver, LATCH_ROWS, LATCH_VIEW, latchTable, semanticFixture, type SemanticFixture } from "./semantic.testkit.ts";
import { createLatchDatabase, type LatchDatabase } from "./semantic.testkit.sqlserver.ts";

const milvusUrl = process.env.OMB_TEST_MILVUS_URL || null;
const embedTarget = process.env.OMB_TEST_OLLAMA_EMBED ? JSON.parse(process.env.OMB_TEST_OLLAMA_EMBED) as { url: string; model: string } : null;
const mssql = process.env.OMB_TEST_LATCH_MSSQL ? JSON.parse(process.env.OMB_TEST_LATCH_MSSQL) as { host: string; port: number; adminUser: string; adminPassword: string } : null;

const RUN = randomBytes(4).toString("hex");
const PREFIX = `it_${RUN}`;
// Saturday 3 January 2026, 09:00 UTC: "yesterday" is 2 January, and the latch history ends there.
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const EXPLANATION = "A completed lift is a state transition from zero to one for each LatchID. The same latch can perform multiple lifts.";
const timings: Record<string, number> = {};
async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try { return await run(); } finally { timings[name] = Math.round((performance.now() - started) * 10) / 10; }
}

async function dropTestCollections() {
  if (!milvusUrl) return;
  const call = async (path: string, body: unknown) => (await (await fetch(new URL(`/v2/vectordb/${path}`, milvusUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { data?: unknown };
  for (const name of ((await call("collections/list", {})).data as string[] | undefined) ?? []) if (name.startsWith(PREFIX)) await call("collections/drop", { collectionName: name });
}
afterAll(async () => {
  await dropTestCollections();
  if (process.env.OMB_TEST_REPORT) writeFileSync(process.env.OMB_TEST_REPORT, `${JSON.stringify(timings, null, 2)}\n`);
});

describe.skipIf(!milvusUrl)("the vector store on a real Milvus", () => {
  const store = createMilvusVectorStore({ url: milvusUrl! });
  const collection = `${PREFIX}_contract`;
  const row = (workspaceId: string, entry: string, vector: number[], extra: Partial<VectorRecord> = {}): VectorRecord =>
    ({ workspaceId, scope: "glossary", kind: "concept", entry, ref: `${workspaceId}:${entry}`, version: 1, hash: "a1", vector, ...extra });

  it("answers, and says plainly when a Milvus is not there", async () => {
    expect(await store.ping()).toEqual({ ok: true });
    const absent = createMilvusVectorStore({ url: "http://127.0.0.1:9", timeoutMs: 1_500 });
    expect(await absent.ping()).toMatchObject({ ok: false, problem: expect.stringContaining("did not answer") });
    await expect(absent.search(collection, { workspaceId: "ws_a", scope: "glossary", vector: [1, 0, 0], limit: 3 })).rejects.toThrow(/did not answer/u);
  });

  it("finds nothing in a collection that does not exist yet, and creates it on the first write", async () => {
    expect(await store.search(collection, { workspaceId: "ws_a", scope: "glossary", vector: [1, 0, 0], limit: 3 })).toEqual([]);
    expect(await store.list(collection, "ws_a", "glossary")).toEqual([]);
    await timed("milvus.upsert_4_rows_first_write", () => store.upsert(collection, [
      row("ws_a", "def:1", [1, 0, 0]), row("ws_b", "def:1", [1, 0, 0]),
      row("ws_a", "ex:1", [0.6, 0.8, 0], { kind: "example", version: 0 }), row("ws_a", "aa", [1, 0, 0], { scope: "catalog", kind: "catalog" }),
    ]));
  });

  it("ranks one workspace's rows of one scope by cosine similarity and returns the ids that lead back to the registry", async () => {
    const hits = await timed("milvus.search", () => store.search(collection, { workspaceId: "ws_a", scope: "glossary", vector: [2, 0, 0], limit: 10 }));
    expect(hits.map(({ entry }) => entry)).toEqual(["def:1", "ex:1"]);
    expect(hits[0]).toMatchObject({ entry: "def:1", kind: "concept", ref: "ws_a:def:1", version: 1, hash: "a1" });
    expect(hits[0]!.score).toBeCloseTo(1, 4);
    expect(hits[1]!.score).toBeCloseTo(0.6, 4);
  });

  it("never returns another workspace's row, though it has the same entry id and the same vector", async () => {
    expect(await store.search(collection, { workspaceId: "ws_b", scope: "glossary", vector: [1, 0, 0], limit: 10 })).toMatchObject([{ entry: "def:1", ref: "ws_b:def:1" }]);
    expect(await store.search(collection, { workspaceId: "ws_none", scope: "glossary", vector: [1, 0, 0], limit: 10 })).toEqual([]);
    expect((await store.list(collection, "ws_b", "glossary")).map(({ entry }) => entry)).toEqual(["def:1"]);
  });

  it("narrows by kind, by scope and by a set of entries", async () => {
    const search = (extra: object) => store.search(collection, { workspaceId: "ws_a", scope: "glossary", vector: [1, 0, 0], limit: 10, ...extra });
    expect((await search({ kinds: ["example"] })).map(({ entry }) => entry)).toEqual(["ex:1"]);
    expect((await search({ entries: ["ex:1", "def:404"] })).map(({ entry }) => entry)).toEqual(["ex:1"]);
    expect((await search({ entries: [] }))).toEqual([]);
    expect((await search({ scope: "catalog" })).map(({ entry }) => entry)).toEqual(["aa"]);
  });

  it("refuses a workspace id, kind or collection that could change the filter, before anything is sent", async () => {
    const vector = [1, 0, 0];
    await expect(store.search(collection, { workspaceId: `ws_a" or workspace_id != "`, scope: "glossary", vector, limit: 5 })).rejects.toThrow("Invalid workspace id");
    await expect(store.search(collection, { workspaceId: "ws_a", scope: "glossary", vector, limit: 5, kinds: [`concept"] or kind in ["x`] })).rejects.toThrow("Invalid kind");
    await expect(store.search("x; drop", { workspaceId: "ws_a", scope: "glossary", vector, limit: 5 })).rejects.toThrow("Invalid collection name");
    await expect(store.upsert(collection, [row("ws_a", "def:9", [1, 0])])).rejects.toThrow();
  });

  it("replaces a row written again, and removes only what it is asked to", async () => {
    await store.upsert(collection, [row("ws_a", "def:1", [0, 1, 0], { version: 2, hash: "b2" })]);
    expect(await store.list(collection, "ws_a", "glossary")).toEqual(expect.arrayContaining([{ entry: "def:1", hash: "b2", version: 2 }]));
    expect(await store.list(collection, "ws_a", "glossary")).toHaveLength(2);
    await store.remove(collection, "ws_a", "glossary", ["def:1"]);
    expect((await store.list(collection, "ws_a", "glossary")).map(({ entry }) => entry)).toEqual(["ex:1"]);
    expect(await store.list(collection, "ws_b", "glossary")).toHaveLength(1);
    await store.clear(collection, "ws_a", "glossary");
    expect(await store.list(collection, "ws_a", "glossary")).toEqual([]);
    expect(await store.list(collection, "ws_a", "catalog")).toHaveLength(1);
    expect(await store.list(collection, "ws_b", "glossary")).toHaveLength(1);
  });
});

/** Onboards the latch view, settles its time column and publishes a bot over it. Carol explains, Bob approves, nobody decides their own answer. */
async function onboard(fx: SemanticFixture, connectorId: string) {
  const { semantic, people, platform } = fx;
  semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: true }, people.admin);
  const run = await semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" }, people.admin);
  const time = semantic.clarifications.list({ status: "open" }).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
  await semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, people.carol);
  await semantic.decideClarification(time.id, true, people.bob);
  fx.bot("latches", connectorId, [platform.sql.listMappingSets()[0]!.id], [LATCH_VIEW]);
  return run;
}

describe.skipIf(!milvusUrl || !embedTarget)("the glossary index on a real Milvus with a real embedding model", () => {
  let fx: SemanticFixture;
  let store: VectorStore;
  let collection = "";
  let definitionId = "";

  beforeAll(async () => {
    store = createMilvusVectorStore({ url: milvusUrl! });
    fx = semanticFixture({ driver: await duckDriver([latchTable()]), now: () => NOW, vectorStore: store, vectorCollectionPrefix: PREFIX });
    fx.platform.analyticsSettings.save({ ollamaUrl: embedTarget!.url, model: "", planner: "deterministic", timeoutMs: 60_000, embeddingModel: embedTarget!.model }, fx.people.admin);
    collection = collectionFor(`${PREFIX}_glossary`, embedTarget!.model);
    await onboard(fx, fx.connect().id);
  }, 120_000);

  it("writes an approved definition's vector to Milvus, keyed to the registry record and version, and nothing of its text", async () => {
    const { semantic, people } = fx;
    const asked = await fx.ask("latches", people.alice, "How many lifts happened today?");
    expect(asked).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    await semantic.answer(asked.clarificationId!, { kind: "definition", text: EXPLANATION }, people.carol);
    const decided = await semantic.decideClarification(asked.clarificationId!, true, people.bob);
    expect(decided.request.status).toBe("resolved");
    expect(decided.index.pending).toBeGreaterThan(0);
    expect(await timed("index.sync_after_approval", () => semantic.index.sync())).toMatchObject({ retryable: 0, failed: 0, waiting: 0 });
    const status = semantic.index.status();
    expect(status).toMatchObject({ store: "milvus", vectors: "on", model: embedTarget!.model, collection, failed: 0, problem: null });
    expect(status.synced).toBe(status.entries);
    const metric = semantic.registry.approvedList({ kind: "metric" }).find(({ body }) => (body as MetricDefinition).metric.aggregation === "transition_count")!;
    definitionId = metric.id;
    const held = await store.list(collection, fx.workspaceId, "glossary");
    expect(held).toHaveLength(status.entries);
    expect(held).toEqual(expect.arrayContaining([expect.objectContaining({ entry: `def:${definitionId}`, version: metric.version })]));
  }, 120_000);

  it("finds the definition by meaning for wording that shares none of its words, offers it, and runs nothing until the person chooses", async () => {
    const { semantic, people } = fx;
    const { hits } = await timed("resolve.by_meaning", () => semantic.resolve("how often did the latches go up", people.bob));
    expect(hits.filter(({ how }) => how === "vector")).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "metric", title: "Completed lifts", authoritative: true, ref: expect.objectContaining({ definitionId }) })]));
    const offered = await fx.ask("latches", people.bob, "how often did the latches go up on 2026-01-01?", "meaning");
    expect(offered).toMatchObject({ status: "clarify", clarify: { options: expect.arrayContaining(["Completed lifts"]) } });
    expect(offered.value).toBeUndefined();
    for (const unrelated of ["what is the weather tomorrow", "how many employees do we have"]) expect((await semantic.resolve(unrelated, people.bob)).hits.filter(({ how }) => how === "vector")).toEqual([]);
  }, 120_000);

  it("answers an exact approved name without asking the embedding model or Milvus", async () => {
    const before = fx.platform.audit.list({ action: "semantic.index.search" }).length;
    const answer = await timed("ask.exact_name", () => fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "exact"));
    expect(answer).toMatchObject({ status: "answered", outcome: "completed", value: 1 });
    expect(fx.platform.audit.list({ action: "semantic.index.search" })).toHaveLength(before);
  }, 60_000);

  it("keeps another workspace on the same Milvus collection from finding it", async () => {
    const other = semanticFixture({ driver: await duckDriver([latchTable()]), now: () => NOW, vectorStore: store, vectorCollectionPrefix: PREFIX, workspaceId: "ws_other_plant" });
    other.platform.analyticsSettings.save({ ollamaUrl: embedTarget!.url, model: "", planner: "deterministic", timeoutMs: 60_000, embeddingModel: embedTarget!.model }, other.people.admin);
    const admin = { ...other.people.admin, workspaceId: "ws_other_plant" };
    const proposed = other.semantic.propose("concept", { key: "passenger_lift", name: "Passenger lift trip", description: "One ride of the passenger lift between two floors.", synonyms: [] }, admin, { submit: true });
    await other.semantic.decideDefinition(proposed.id, proposed.version, true, admin);
    await other.semantic.index.sync();
    const found = (await other.semantic.resolve("how often did the latches go up", admin)).hits;
    expect(found.every(({ ref }) => ref.definitionId !== definitionId)).toBe(true);
    expect((await store.list(collection, "ws_other_plant", "glossary")).map(({ entry }) => entry)).toEqual([`def:${proposed.id}`]);
    // And the first workspace still finds its own, not the other's.
    expect((await fx.semantic.resolve("how often did the latches go up", fx.people.bob)).hits.some(({ ref }) => ref.definitionId === proposed.id)).toBe(false);
  }, 120_000);

  it("removes the vector when the definition is withdrawn, after which neither words nor meaning find it", async () => {
    const { semantic, people } = fx;
    semantic.registry.deprecate(definitionId, people.bob, "Withdrawn for the test");
    expect((await semantic.resolve("how often did the latches go up", people.bob)).hits.filter(({ ref }) => ref.definitionId === definitionId)).toEqual([]);
    expect(await semantic.index.sync()).toMatchObject({ failed: 0, retryable: 0, waiting: 0 });
    expect((await store.list(collection, fx.workspaceId, "glossary")).some(({ entry }) => entry === `def:${definitionId}`)).toBe(false);
    const blocked = await fx.ask("latches", people.bob, "How many lifts did we complete yesterday?", "after");
    expect(blocked.status).not.toBe("answered");
    expect(blocked.value).toBeUndefined();
  }, 120_000);
});

describe.skipIf(!mssql)("the lift scenario on a SQL Server database of its own", () => {
  const store: VectorStore = milvusUrl && embedTarget ? createMilvusVectorStore({ url: milvusUrl }) : memoryVectorStore();
  let db: LatchDatabase;
  let fx: SemanticFixture;
  let connectorId = "";
  let clarificationId = "";
  /** Hand-written SQL, run as the admin login outside the engine: what the answers are checked against. */
  const admin = (sql: string, _database?: string) => db.admin(sql);
  const readerConnection = () => db.connection();
  const database = "";

  beforeAll(async () => {
    db = await createLatchDatabase(mssql!, RUN);
    fx = semanticFixture({ driver: mssqlDriver, now: () => NOW, vectorStore: store, vectorCollectionPrefix: PREFIX, workspaceId: `ws_latch_${RUN}` });
    if (milvusUrl && embedTarget) fx.platform.analyticsSettings.save({ ollamaUrl: embedTarget.url, model: "", planner: "deterministic", timeoutMs: 60_000, embeddingModel: embedTarget.model }, fx.people.admin);
    connectorId = fx.platform.sql.saveConnector({ name: "Latch history", ...db.connection(), maxRows: 500, timeoutMs: 30_000 }, fx.people.admin).id;
  }, 120_000);

  afterAll(async () => { await db?.drop(); }, 60_000);

  it("A. discovers the view as SQL Server describes it and carries that to the semantic layer", async () => {
    const run = await timed("onboarding.discover_profile_detect", () => onboard(fx, connectorId));
    expect(run.status).toBe("needs_clarification");
    const snapshot = fx.platform.discovery.latest(connectorId)!;
    const view = snapshot.objects.find(({ name }) => name === LATCH_VIEW)!;
    expect(view).toMatchObject({ type: "view", description: "One reading of one latch" });
    expect(view.columns.map(({ name, type }) => `${name}:${type}`).sort()).toEqual(["EventID:bigint", "EventTime:datetime2", "LatchID:int", "Site:nvarchar", "State:int"]);
    expect(view.columns.find(({ name }) => name === "LatchID")).toMatchObject({ description: "The latch the reading belongs to" });
    expect(view.columns.find(({ name }) => name === "Site")).toMatchObject({ maxLength: 20 });
    // The profile of the real rows reached the question a person is asked: the two states and how often each occurs.
    const coded = fx.semantic.clarifications.list({ runId: run.id }).find(({ ambiguityType }) => ambiguityType === "coded_values")!;
    expect(coded.context).toMatchObject({ connectorId, object: LATCH_VIEW, column: "State" });
    expect([...coded.context.values!].sort((a, b) => a.value.localeCompare(b.value))).toEqual([{ value: "0", count: 7 }, { value: "1", count: 9 }]);
    // Every proposal names its tenant, its source and the structure it was made from.
    const proposals = fx.semantic.onboarding.proposals({ runId: run.id });
    expect(proposals.length).toBeGreaterThanOrEqual(5);
    expect(proposals.every((proposal) => proposal.tenantId === fx.workspaceId && proposal.sourceId === connectorId && proposal.schemaFingerprint === snapshot.fingerprint && proposal.object === LATCH_VIEW)).toBe(true);
  }, 120_000);

  it("B. does not know what a lift is: it asks, and no query for it reaches SQL Server", async () => {
    const before = fx.platform.audit.list({ action: "sql.query" }).length;
    const answer = await fx.ask("latches", fx.people.alice, "How many lifts happened today?");
    expect(answer).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    expect(answer.value).toBeUndefined();
    expect(fx.platform.audit.list({ action: "sql.query" })).toHaveLength(before);
    clarificationId = answer.clarificationId!;
  }, 60_000);

  it("C-E. turns the explanation into a typed rule checked on the real rows, and makes it knowledge only when approved", async () => {
    const { semantic, people } = fx;
    const answered = await timed("clarification.answer_and_validate", () => semantic.answer(clarificationId, { kind: "definition", text: EXPLANATION }, people.carol));
    expect(answered.request.status).toBe("pending_approval");
    const proposed = answered.request.definitionIds.map((id) => semantic.registry.get(id)!);
    const metric = proposed.find(({ kind }) => kind === "metric")!;
    expect((metric.body as MetricDefinition).metric).toMatchObject({ aggregation: "transition_count", object: LATCH_VIEW,
      transition: { entity: "LatchID", state: "State", from: ["0"], to: ["1"], orderBy: "EventTime", duplicates: "collapse", missingPrevious: "exclude", lookbackDays: 30 } });
    // The rule was run against SQL Server before anyone was asked to approve it.
    expect(metric.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "validation", note: expect.stringContaining("sampled 16, entities 4") })]));
    // Still not knowledge: an answer approves nothing, and the person who gave it may not approve it.
    expect((await fx.ask("latches", people.alice, "How many lifts happened today?", "again")).status).toBe("clarify");
    await expect(semantic.decideClarification(clarificationId, true, people.carol)).rejects.toMatchObject({ status: 403 });
    const decided = await semantic.decideClarification(clarificationId, true, people.bob, "Confirmed with the plant");
    expect(decided.request.status).toBe("resolved");
    expect(semantic.registry.approved(metric.id)).toMatchObject({ status: "approved", version: 1 });
    // The clarification is the provenance: the words as they were said, who said them, and the definitions they led to.
    expect(semantic.clarifications.get(clarificationId)).toMatchObject({ definitionIds: expect.arrayContaining([metric.id]), answers: [expect.objectContaining({ text: EXPLANATION, actor: "carol@clinic.test", actorRole: "steward", validation: expect.objectContaining({ status: "valid" }) })] });
    expect(await timed("index.sync_after_approval_sqlserver_run", () => semantic.index.sync())).toMatchObject({ failed: 0, retryable: 0, waiting: 0 });
  }, 120_000);

  it("G. answers another employee in a new conversation from the approved rule, with the count SQL Server itself gives", async () => {
    const window = (from: string, to: string) => `SELECT COUNT(*) FROM (SELECT EventTime, State, LAG(State) OVER (PARTITION BY LatchID ORDER BY EventTime, State) AS previous
      FROM (SELECT DISTINCT LatchID, EventTime, State FROM dbo.vw_LatchHistory WHERE EventTime >= DATEADD(day, -30, '${from}') AND EventTime < '${to}') AS readings) AS ordered
      WHERE State = 1 AND previous = 0 AND EventTime >= '${from}'`;
    const byHand = async (from: string, to: string) => Number((await admin(window(from, to), database))[0]![0]);
    const yesterday = await timed("ask.end_to_end_sqlserver", () => fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "bob-1"));
    expect(yesterday).toMatchObject({ status: "answered", outcome: "completed", value: 1 });
    expect(yesterday.value).toBe(await byHand("2026-01-02", "2026-01-03"));
    expect(yesterday.clarificationId ?? null).toBeNull();
    const first = await fx.ask("latches", fx.people.carol, "number of lifts on 2026-01-01", "other-1");
    expect(first).toMatchObject({ status: "answered", value: 4 });
    expect(first.value).toBe(await byHand("2026-01-01", "2026-01-02"));
    expect(first.caveats?.join(" ")).toMatch(/2 events have no earlier state/u);
    expect(await fx.ask("latches", fx.people.alice, "lift count on 2026-01-01", "other-2")).toMatchObject({ status: "answered", value: 4 });
    // One question, followed from asking to rows by its run id: the audit of the ask, the audit of the query, the stored answer.
    const trail = fx.platform.audit.list({ action: "sql.query" }).find(({ detail }) => (detail as { run?: string }).run === yesterday.runId)!;
    expect(trail).toMatchObject({ outcome: "allowed", detail: { connector: connectorId, rows: 1, objects: [expect.stringMatching(/vw_LatchHistory/iu)] } });
    expect(fx.platform.audit.list({ action: "analytics.ask" }).some(({ detail }) => (detail as { run?: string }).run === yesterday.runId)).toBe(true);
    expect(fx.platform.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM analytics_queries WHERE run_id = ? AND outcome = 'completed' AND definition_id IS NOT NULL", yesterday.runId!)!.n).toBe(1);
  }, 120_000);

  it("does not treat a word nobody approved as the same thing", async () => {
    const answer = await fx.ask("latches", fx.people.bob, "Count latch cycles.", "cycles");
    expect(answer.status).not.toBe("answered");
    expect(answer.value).toBeUndefined();
  }, 60_000);

  it("reads only: the engine's login cannot write, and the rows are as they were", async () => {
    await expect(mssqlDriver.query(readerConnection(), "INSERT INTO dbo.LatchHistory (EventID, LatchID, EventTime, State, Site) VALUES (99, 9, '2026-01-02', 1, N'Z')", {}, { maxRows: 1, timeoutMs: 15_000 })).rejects.toThrow();
    await expect(mssqlDriver.query(readerConnection(), "SELECT TOP 1 * FROM dbo.LatchHistory", {}, { maxRows: 1, timeoutMs: 15_000 })).rejects.toThrow();
    expect(Number((await admin("SELECT COUNT(*) FROM dbo.LatchHistory", database))[0]![0])).toBe(LATCH_ROWS.length);
  }, 60_000);

  it("H. stops answering when the view's structure changes under the approved rule, and says why", async () => {
    await admin("ALTER VIEW dbo.vw_LatchHistory AS SELECT EventID, LatchID, EventTime, CAST(State AS varchar(5)) AS State, Site FROM dbo.LatchHistory", database);
    const taken = await timed("discovery.revalidate", () => fx.platform.discovery.snapshot(connectorId, fx.people.admin));
    expect(taken.unchanged).toBe(false);
    expect(fx.semantic.registry.list({ connectorId, status: "stale", latest: false }).some(({ kind }) => kind === "metric")).toBe(true);
    const before = fx.platform.audit.list({ action: "sql.query" }).length;
    const answer = await fx.ask("latches", fx.people.bob, "How many lifts did we complete yesterday?", "stale");
    expect(answer.status).not.toBe("answered");
    expect(answer.value).toBeUndefined();
    expect(answer.text).toMatch(/chang|stale|no longer|review/iu);
    expect(fx.platform.audit.list({ action: "sql.query" })).toHaveLength(before);
  }, 120_000);
});
