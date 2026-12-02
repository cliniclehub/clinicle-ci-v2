// Measures the Data Context Engine end to end on real systems on this machine, and prints the numbers as JSON: how long
// each stage takes, what the model costs, and whether the caches and bounds that are supposed to hold do hold.
//
//   OMB_TEST_MILVUS_URL='http://127.0.0.1:19530' \
//   OMB_TEST_OLLAMA_EMBED='{"url":"http://127.0.0.1:11434","model":"qwen3-embedding:0.6b"}' \
//   OMB_TEST_OLLAMA='{"url":"http://127.0.0.1:11434","model":"qwen2.5:7b-instruct"}' \
//   OMB_TEST_LATCH_MSSQL='{"host":"127.0.0.1","port":51433,"adminUser":"sa","adminPassword":"…"}' \
//   node --experimental-strip-types devops/scripts/agent-app/semantic-measure.ts
//
// It creates a SQL Server database and Milvus collections of its own and drops them at the end. Every variable is
// optional: a stage whose system is not given is reported as not measured, and an in-memory database stands in for SQL
// Server so the rest can still be timed. The workload is the synthetic latch history (16 rows, 5 columns), so the
// numbers describe the engine's own overhead, not a large view: see the report for what that does and does not show.
import { randomBytes } from "node:crypto";

import type { MetricDefinition } from "../../../be/ai/shared/semantic.ts";
import { mssqlDriver } from "../../../be/ai/server/agent-platform/mssql-driver.ts";
import { memoryVectorStore } from "../../../be/ai/server/agent-platform/vector-store.testkit.ts";
import { createMilvusVectorStore } from "../../../be/ai/server/agent-platform/vector-store.ts";
import { duckDriver, LATCH_VIEW, latchTable, semanticFixture } from "../../../be/ai/server/agent-platform/semantic/semantic.testkit.ts";
import { createLatchDatabase } from "../../../be/ai/server/agent-platform/semantic/semantic.testkit.sqlserver.ts";

const env = <T>(name: string): T | null => process.env[name] ? JSON.parse(process.env[name]!) as T : null;
const milvusUrl = process.env.OMB_TEST_MILVUS_URL || null;
const embedTarget = env<{ url: string; model: string }>("OMB_TEST_OLLAMA_EMBED");
const chatTarget = env<{ url: string; model: string }>("OMB_TEST_OLLAMA");
const mssql = env<{ host: string; port: number; adminUser: string; adminPassword: string }>("OMB_TEST_LATCH_MSSQL");
const tag = randomBytes(4).toString("hex");
const prefix = `measure_${tag}`;
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);

const round = (ms: number) => Math.round(ms * 10) / 10;
async function once<T>(run: () => Promise<T> | T): Promise<{ ms: number; value: T }> {
  const started = performance.now();
  const value = await run();
  return { ms: round(performance.now() - started), value };
}
/** The first run (cold) apart, then the middle and the slow end of the rest. */
async function repeated(times: number, run: (index: number) => Promise<unknown> | unknown) {
  const all: number[] = [];
  for (let index = 0; index < times; index++) all.push((await once(() => run(index))).ms);
  const warm = all.slice(1).sort((a, b) => a - b);
  return { runs: times, firstMs: all[0], p50Ms: warm[Math.floor(warm.length / 2)], p95Ms: warm[Math.min(warm.length - 1, Math.floor(warm.length * 0.95))] };
}

// Every HTTP call the platform makes to a model is counted here, so "no model was called" is a measurement.
const http = { embedPassages: 0, embedQueries: 0, embedCalls: 0, chatCalls: 0 };
const counted = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  if (target.endsWith("/api/embed")) {
    const input = (JSON.parse(String(init?.body)) as { input: string[] }).input;
    http.embedCalls++;
    for (const text of input) { if (text.startsWith("Instruct:")) http.embedQueries++; else http.embedPassages++; }
  } else if (target.includes("/api/chat")) http.chatCalls++;
  return fetch(url as string, init);
}) as typeof fetch;

const db = mssql ? await createLatchDatabase(mssql, tag) : null;
const store = milvusUrl ? createMilvusVectorStore({ url: milvusUrl }) : memoryVectorStore();
const duck = db ? null : await duckDriver([latchTable()]);
const fx = semanticFixture({ driver: db ? mssqlDriver : duck!, now: () => NOW, vectorStore: store, vectorCollectionPrefix: prefix, fetch: counted, workspaceId: `ws_measure_${tag}` });
const { semantic, people, platform } = fx;
const report: Record<string, unknown> = {
  systems: { sqlServer: db ? "SQL Server (disposable database, read-only login)" : "not given: in-memory stand-in", vectorStore: store.name, embeddingModel: embedTarget?.model ?? "not given", chatModel: chatTarget?.model ?? "not given" },
  workload: "synthetic latch history: one view, 5 columns, 16 rows",
};

try {
  platform.analyticsSettings.save({ ollamaUrl: (chatTarget ?? embedTarget)?.url ?? "http://127.0.0.1:11434", model: chatTarget?.model ?? "", planner: "deterministic", timeoutMs: 300_000, ...(embedTarget ? { embeddingModel: embedTarget.model } : {}) }, people.admin);
  const connectorId = db
    ? platform.sql.saveConnector({ name: "Latch history", ...db.connection(), maxRows: 500, timeoutMs: 30_000 }, people.admin).id
    : fx.connect().id;

  // Discovery: the first read, then reads of an unchanged structure.
  const first = await once(() => platform.discovery.snapshot(connectorId, people.admin));
  const again = await repeated(6, () => platform.discovery.snapshot(connectorId, people.admin));
  const unchanged = (await platform.discovery.snapshot(connectorId, people.admin)).unchanged;
  report.metadataDiscovery = { firstMs: first.ms, repeatP50Ms: again.p50Ms, repeatP95Ms: again.p95Ms, unchangedStructureIsRecognised: unchanged };

  // Profiling, bounded: the policy's row limit is what is read.
  const snapshot = platform.discovery.latest(connectorId)!;
  const bounded = await once(() => platform.profiler.profile(snapshot.id, LATCH_VIEW, { sampleRows: 10, topValues: 20, timeoutMs: 30_000 }, people.admin));
  const full = await repeated(6, () => platform.profiler.profile(snapshot.id, LATCH_VIEW, { sampleRows: 5_000, topValues: 20, timeoutMs: 30_000 }, people.admin));
  report.profiling = { rowLimitOf10Read: Math.max(...bounded.value.map(({ sampled }) => sampled)), p50Ms: full.p50Ms, p95Ms: full.p95Ms, columns: bounded.value.length };

  // Semantic inference with the local model: one description of the view, then the same evidence again.
  if (chatTarget) {
    const before = http.chatCalls;
    const inferred = await once(() => platform.metadataAgent.propose(snapshot.id, LATCH_VIEW, people.admin));
    const calls = http.chatCalls - before;
    const cached = await once(() => platform.metadataAgent.propose(snapshot.id, LATCH_VIEW, people.admin));
    const provenance = inferred.value.provenance as Record<string, unknown>;
    report.semanticInference = {
      model: chatTarget.model, ms: inferred.ms, modelCalls: calls, columnsDescribed: inferred.value.proposal.columns.length, columnsInView: snapshot.objects.find(({ name }) => name === LATCH_VIEW)!.columns.length,
      promptTokens: provenance.promptTokens ?? null, outputTokens: provenance.outputTokens ?? null,
      sameEvidenceAgain: { ms: cached.ms, modelCalls: http.chatCalls - before - calls },
    };
  } else report.semanticInference = "not measured: no chat model given";

  // Onboarding without the model: discovery, profiling, findings, questions.
  const onboarding = await once(() => semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW], useModel: false, audience: { everyone: true, teams: [], people: [] }, catalogName: "Latches" }, people.admin));
  report.onboarding = { ms: onboarding.ms, status: onboarding.value.status, nodeMs: onboarding.value.metrics.nodes, modelCalls: onboarding.value.metrics.modelCalls, questionsOpened: semantic.clarifications.list({ status: "open" }).length };
  const time = semantic.clarifications.list({ status: "open" }).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
  await semantic.answer(time.id, { kind: "option", optionId: "EventTime", time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }, people.admin);
  await semantic.decideClarification(time.id, true, people.admin);
  fx.bot("latches", connectorId, [platform.sql.listMappingSets()[0]!.id], [LATCH_VIEW]);

  // Clarification: asking, the explanation checked against the rows, the approval, and the vector index catching up.
  const asked = await once(() => fx.ask("latches", people.alice, "How many lifts happened today?", "m0"));
  const explained = await once(() => semantic.answer(asked.value.clarificationId!, { kind: "definition", text: "A completed lift is a state transition from zero to one for each LatchID. The same latch can perform multiple lifts." }, people.admin));
  const approved = await once(() => semantic.decideClarification(asked.value.clarificationId!, true, people.admin));
  const passagesBefore = http.embedPassages;
  const indexed = await once(() => semantic.index.sync());
  report.clarification = { askUnknownTermMs: asked.ms, answerAndValidateOnRowsMs: explained.ms, approveAndPublishMs: approved.ms, statusAfterAnswer: explained.value.request.status };
  report.indexing = embedTarget
    ? { approvalToVectorSearchableMs: indexed.ms, result: indexed.value, entriesEmbedded: http.embedPassages - passagesBefore, status: semantic.index.status() }
    : "not measured: no embedding model given";
  if (embedTarget) {
    const before = http.embedPassages;
    semantic.start();
    await semantic.index.sync();
    await semantic.index.repair();
    await semantic.index.sync();
    report.embeddingReuse = { passagesEmbeddedOnRebuildAndRepair: http.embedPassages - before };
  }

  // Lookups: an exact approved name from the platform database, and a search by meaning through the model and Milvus.
  const queriesBefore = http.embedQueries;
  const exact = await repeated(40, () => semantic.resolve("completed lifts", people.bob));
  report.registryLookup = { ...exact, embeddingCallsDuringExactLookups: http.embedQueries - queriesBefore };
  if (embedTarget) {
    const metric = semantic.registry.approvedList({ kind: "metric" }).find(({ body }) => (body as MetricDefinition).metric.aggregation === "transition_count")!;
    // Right after the index was written the search waits for Milvus to show every write; a few seconds later it does not.
    const justWritten = await repeated(4, () => semantic.resolve("how often did the latches go up", people.bob));
    await new Promise((resolve) => setTimeout(resolve, 6_500));
    const settled = await repeated(20, () => semantic.resolve("how often did the latches go up", people.bob));
    const fresh = await repeated(6, (index) => semantic.resolve(`how often did latch number ${index} go up`, people.bob));
    const found = (await semantic.resolve("how often did the latches go up", people.bob)).hits.some(({ how, ref }) => how === "vector" && ref.definitionId === metric.id);
    report.retrievalByMeaning = {
      foundTheApprovedMetric: found,
      withinSixSecondsOfAWrite: { p50Ms: justWritten.p50Ms, note: "Milvus is asked for strong consistency" },
      sameQuestionAgain: { runs: settled.runs, p50Ms: settled.p50Ms, p95Ms: settled.p95Ms, note: "question vector reused; one Milvus search" },
      newWordingEachTime: { runs: fresh.runs, p50Ms: fresh.p50Ms, p95Ms: fresh.p95Ms, note: "one query embedding and one Milvus search" },
    };
  } else report.retrievalByMeaning = "not measured: no embedding model given";

  // Questions end to end, by another person in a new conversation each time.
  const chatBefore = http.chatCalls;
  const embedBefore = http.embedQueries;
  const values = new Set<unknown>();
  const answered = await repeated(20, async (index) => { const answer = await fx.ask("latches", people.bob, "How many lifts did we complete yesterday?", `m-${index}`); values.add(`${answer.status}:${String(answer.value)}`); });
  const last = await fx.ask("latches", people.bob, "How many lifts did we complete yesterday?", "m-nodes");
  report.analytics = {
    question: "How many lifts did we complete yesterday?", answers: [...values], ...answered,
    // `execute_read_only` is the round trip to the database: the guard, the query and reading its row.
    nodeMs: semantic.runs.get(last.runId!)!.metrics.nodes,
    modelCallsFor20Questions: http.chatCalls - chatBefore, embeddingCallsFor20Questions: http.embedQueries - embedBefore,
    tokensFor20Questions: 0,
  };

  // A second onboarding of the same view: what is approved is reused.
  const second = await once(() => semantic.onboarding.start({ connectorId, objects: [LATCH_VIEW], useModel: Boolean(chatTarget) }, people.admin));
  report.secondOnboarding = { ms: second.ms, reused: second.value.summary.reused ?? 0, modelCalls: second.value.metrics.modelCalls };
  report.modelHttpCallsInTotal = http;
} finally {
  platform.close();
  await db?.drop();
  if (milvusUrl) {
    const call = async (path: string, body: unknown) => (await (await fetch(new URL(`/v2/vectordb/${path}`, milvusUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { data?: unknown };
    for (const name of ((await call("collections/list", {})).data as string[] | undefined) ?? []) if (name.startsWith(prefix)) await call("collections/drop", { collectionName: name });
  }
}
console.log(JSON.stringify(report, null, 2));
