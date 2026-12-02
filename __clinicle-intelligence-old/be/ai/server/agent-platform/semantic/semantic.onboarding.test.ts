// Workflow A on synthetic views: discovery and bounded profiling, questions only where a number depends on the answer,
// nothing invented, nothing personal sent anywhere, reuse of what is approved, and recovery from failures and restarts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ColumnMapping, MetricDefinition } from "../../../shared/semantic.ts";
import { ModelError, type JsonModel } from "../analytics/ollama.ts";
import { memorySecrets, unscoped } from "../platform.testkit.ts";
import { PlatformError } from "../principal.ts";
import { duckDriver, semanticFixture, type SemanticFixture } from "./semantic.testkit.ts";
import { MESSAGES_VIEW, messagesTable } from "./semantic.testkit.data.ts";

// Saturday 3 January 2026, 09:00 UTC.
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const EVERYONE = { everyone: true, teams: [], people: [] };
const PERSONAL = ["Layla", "Haddad", "Omar", "Nasser", "+96279", "rana@example.test", "Your appointment is confirmed", "Invoice attached"];

/** A model that describes the view the way a small model does: plausible words, and a guess at what status 3 means. */
function guessingModel() {
  const prompts: string[] = [];
  const model: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => {
    prompts.push(`${call.system}\n${call.user}`);
    return { value: call.parse({
      objectDescription: "Outbound messages", grain: "one message", warnings: [],
      columns: [
        { name: "Status", description: "Delivery status of the message", role: "dimension", synonyms: ["delivery status", "الحالة"], observedValues: ["1", "2", "3", "9"], unresolvedQuestions: ["What does each status mean?"] },
        { name: "Channel", description: "How the message was sent", role: "dimension", synonyms: ["channel"], observedValues: ["SMS", "Email"], unresolvedQuestions: [] },
        { name: "CostJod", description: "Cost of the message", role: "measure", synonyms: ["cost"], observedValues: [], unresolvedQuestions: [] },
        { name: "Recipient", description: "Who it was sent to", role: "dimension", synonyms: [], observedValues: ["Layla Haddad"], unresolvedQuestions: [] },
        { name: "Invented", description: "Not a column", role: "dimension", synonyms: [], observedValues: [], unresolvedQuestions: [] },
      ],
      candidateMetrics: [
        { name: "Messages", description: "All messages", aggregation: "count", column: null, filterColumn: null, filterValues: [] },
        { name: "Delivered messages", description: "Messages that reached the handset", aggregation: "count", column: null, filterColumn: "Status", filterValues: ["3"] },
        { name: "Delivery rate", description: "Share delivered", aggregation: "count", column: "DeliveredAt", filterColumn: null, filterValues: [] },
      ],
    }) as T, model: "fake-7b", attempts: 1, usage: { promptTokens: 900, outputTokens: 400, ms: 5, calls: 1 } };
  };
  return { model, prompts };
}

async function messaging(options: { jsonModel?: JsonModel; database?: string; dataDir?: string; secrets?: ReturnType<typeof memorySecrets> } = {}) {
  const driver = await duckDriver([messagesTable()]);
  const fx = semanticFixture({ driver, now: () => NOW, ...options });
  if (options.jsonModel) fx.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: "deterministic", timeoutMs: 30_000 }, fx.people.admin);
  const connector = fx.platform.sql.listConnectors()[0] ?? fx.connect("Messaging");
  const start = (extra: Record<string, unknown> = {}) => fx.semantic.onboarding.start({ connectorId: connector.id, objects: [MESSAGES_VIEW], useModel: Boolean(options.jsonModel), audience: EVERYONE, catalogName: "Messaging", ...extra }, fx.people.admin);
  return { fx, driver, connector, start };
}
const open = (fx: SemanticFixture) => fx.semantic.clarifications.list({ status: "open" });
const kinds = (fx: SemanticFixture) => open(fx).map(({ ambiguityType }) => ambiguityType).sort();

describe("discovery and bounded profiling", () => {
  it("reads the view's structure, profiles it within limits, and reports what it did and what it cost", async () => {
    const { fx, driver, start } = await messaging();
    const run = await start({ sampleRows: 5 });
    const snapshot = fx.platform.discovery.latest(run.connectorId!)!;
    expect(snapshot.objects.map(({ name, columns }) => [name, columns.map(({ name: column, type }) => `${column} ${type}`)])).toEqual([[MESSAGES_VIEW,
      ["Body nvarchar", "Channel varchar", "CostJod decimal", "CreatedAt datetime2", "DeliveredAt datetime2", "MessageID bigint", "Recipient nvarchar", "Status int"]]]);
    const profiles = Object.fromEntries(fx.platform.profiler.get(snapshot.id, MESSAGES_VIEW).map((profile) => [profile.column, profile]));
    // Every statement read at most the five rows asked for.
    expect(driver.calls.filter(({ sql }) => sql.includes("TOP (@sample)")).every(({ parameters }) => parameters.sample === 5)).toBe(true);
    expect(profiles.Status).toMatchObject({ strategy: "numeric", coded: true, sampled: 5, min: 1, max: 3 });
    expect(profiles.Status!.topValues!.map(({ value }) => value).sort()).toEqual(["1", "2", "3"]);
    expect(profiles.MessageID).toMatchObject({ strategy: "identifier", duplicates: 0 });
    expect(profiles.CreatedAt).toMatchObject({ strategy: "temporal", min: "2026-01-01 08:00:00" });
    expect(profiles.DeliveredAt!.nullFraction).toBeCloseTo(0.4);
    expect(run).toMatchObject({ kind: "onboarding", status: "needs_clarification", step: "await_clarification", error: null, summary: { reused: 0, proposed: 9, blocked: [], warnings: [] } });
    expect(Object.keys(run.metrics.nodes)).toEqual(["discover_schema", "profile_data", "load_existing_memory", "infer_semantics", "validate_proposals", "detect_ambiguities"]);
    expect(run.metrics.modelCalls).toBe(0);
  });

  it("says a view it cannot read is blocked, and makes nothing up about it", async () => {
    const { fx, start } = await messaging();
    const run = await start({ objects: [MESSAGES_VIEW, "dbo.vw_Refunds"] });
    expect(run.summary.blocked).toEqual([{ subject: "dbo.vw_Refunds", reason: "dbo.vw_Refunds is not a view this connection's login can read. Grant the login SELECT on it, or check its name." }]);
    expect(fx.semantic.onboarding.proposals().every(({ object }) => object === MESSAGES_VIEW)).toBe(true);
    const only = await fx.semantic.onboarding.start({ connectorId: run.connectorId!, objects: ["dbo.vw_Refunds"], useModel: false }, fx.people.admin);
    expect(only).toMatchObject({ status: "blocked", summary: { proposed: 0, published: [] } });
  });

  it("is an administrator's to start, and the same request twice is one run", async () => {
    const { fx, connector, start } = await messaging();
    await expect(fx.semantic.onboarding.start({ connectorId: connector.id, objects: [MESSAGES_VIEW] }, fx.people.alice)).rejects.toMatchObject({ status: 403 });
    const first = await start({ idempotencyKey: "onboard-messages" });
    const again = await start({ idempotencyKey: "onboard-messages" });
    expect(again.id).toBe(first.id);
    expect(fx.semantic.onboarding.list()).toHaveLength(1);
    expect(open(fx)).toHaveLength(3);
  });
});

describe("an ambiguous column", () => {
  it("asks what unexplained status codes mean instead of deciding, with or without a model", async () => {
    const { fx, start } = await messaging();
    await start();
    // Message 8 is on two rows, so whether a row is a message is asked too: a count depends on it.
    expect(kinds(fx)).toEqual(["coded_values", "deduplication", "time_basis"]);
    expect(open(fx).find(({ ambiguityType }) => ambiguityType === "deduplication")).toMatchObject({
      question: "Does one row of dbo.vw_Messages stand for one message, or can the same MessageID appear on several rows?",
      why: "1 of 9 sampled rows share their MessageID with another row. Counting rows and counting distinct MessageID values give different numbers.",
    });
    const status = open(fx).find(({ ambiguityType }) => ambiguityType === "coded_values")!;
    expect(status).toMatchObject({ question: "What do the values of Status mean in dbo.vw_Messages?", context: { object: MESSAGES_VIEW, column: "Status" } });
    expect(status.context.values!.map(({ value, count }) => [value, count]).sort()).toEqual([["1", 1], ["2", 2], ["3", 6]]);
    const proposal = fx.semantic.onboarding.proposals().find(({ columnName }) => columnName === "Status")!;
    expect(proposal).toMatchObject({ requiresClarification: true, validationStatus: "unresolved", ambiguityType: "coded_values", evidenceSufficiency: "insufficient", inferenceConfidence: null, candidateMeanings: [], tenantId: fx.workspaceId });
    expect(proposal.missingInformation).toEqual(["the meaning of Status = 3", "the meaning of Status = 2", "the meaning of Status = 1"]);
    expect(proposal.evidenceReferences.map(({ kind }) => kind)).toEqual(["schema_snapshot", "profile"]);
    // Nothing reached a catalog, and no definition exists.
    expect(fx.platform.sql.listMappingSets()).toEqual([]);
    expect(fx.semantic.registry.list()).toEqual([]);
  });

  it("turns a model's guesses into questions, never into catalog entries", async () => {
    const { model } = guessingModel();
    const { fx, start } = await messaging({ jsonModel: model });
    const run = await start();
    const proposal = fx.platform.metadataAgent.list()[0]!.proposal;
    // The value the profile never saw and the column that does not exist are dropped, and said so.
    expect(proposal.rejected).toEqual(expect.arrayContaining(["Status: 1 value(s) the profile never saw were dropped.", "Recipient: 1 value(s) the profile never saw were dropped.", "Column Invented is not in the view."]));
    expect(proposal.candidateMetrics.map(({ name, needsClarification }) => [name, needsClarification])).toEqual([
      ["Messages", undefined],
      ["Delivered messages", "Nobody has said what Status = 3 means."],
      ["Delivery rate", "It counts rows, not DeliveredAt. It is named a rate, but a rate needs a numerator and a denominator, and this is a count."],
    ]);
    expect(kinds(fx)).toEqual(["coded_values", "deduplication", "metric_definition", "metric_definition", "time_basis"]);
    expect(run.metrics).toMatchObject({ modelCalls: 1, promptTokens: 900, outputTokens: 400 });
    // Accepting the proposal the old way still leaves the unsupported metrics out of the draft.
    const draft = fx.platform.metadataAgent.accept(fx.platform.metadataAgent.list()[0]!.id, fx.people.admin, { name: "Messages draft" });
    expect(draft.status).toBe("draft");
    expect(draft.definition.metrics!.map(({ name }) => name)).toEqual(["Messages"]);
    expect(draft.definition.statusMappings).toEqual([]);
  });

  it("sets a question aside when nobody knows, and does not ask it again until it is due", async () => {
    const { fx, start } = await messaging();
    await start();
    const status = open(fx).find(({ ambiguityType }) => ambiguityType === "coded_values")!;
    const skipped = await fx.semantic.answer(status.id, { kind: "unknown", text: "Nobody here knows; the vendor defined them." }, fx.people.admin);
    expect(skipped.request).toMatchObject({ status: "skipped" });
    expect(skipped.definitions).toEqual([]);
    const second = await start();
    expect(kinds(fx)).toEqual(["deduplication", "time_basis"]);
    expect(second.summary.clarifications).toHaveLength(2);
    // "Ask a data owner" keeps it open and says who has it.
    const time = open(fx).find(({ ambiguityType }) => ambiguityType === "time_basis")!;
    expect((await fx.semantic.answer(time.id, { kind: "ask_owner", text: "the messaging team lead" }, fx.people.admin)).request).toMatchObject({ status: "open", assignedTo: "the messaging team lead" });
  });
});

describe("a delivery rate, from nothing known to an approved calculation", () => {
  it("asks for the status meanings, the time basis and the rate's parts before it calculates anything", async () => {
    const { fx, driver, connector, start } = await messaging();
    const run = await start();
    const byKind = (kind: string) => open(fx).find(({ ambiguityType }) => ambiguityType === kind)!;
    const time = byKind("time_basis");
    await fx.semantic.answer(time.id, { kind: "option", optionId: "CreatedAt", time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } }, fx.people.admin);
    const settled = await fx.semantic.decideClarification(time.id, true, fx.people.admin);
    // One question is settled; the run still waits for the other.
    expect(settled.runs.map(({ id, status }) => [id, status])).toEqual([[run.id, "needs_clarification"]]);
    const catalog = fx.platform.sql.listMappingSets()[0]!;
    fx.bot("messages", connector.id, [catalog.id], [MESSAGES_VIEW]);

    const before = driver.calls.length;
    const asked = await fx.ask("messages", fx.people.alice, "What was the delivery rate on 2026-01-01?");
    expect(asked).toMatchObject({ status: "clarify", outcome: "needs_clarification" });
    expect(driver.calls.length).toBe(before);
    expect(kinds(fx)).toEqual(["coded_values", "deduplication", "unknown_term"]);

    // The data owner says that a message can repeat, what the codes mean, what is counted, and what the rate divides.
    const repeats = byKind("deduplication");
    await fx.semantic.answer(repeats.id, { kind: "option", optionId: "distinct" }, fx.people.admin);
    await fx.semantic.decideClarification(repeats.id, true, fx.people.admin);
    const status = byKind("coded_values");
    await fx.semantic.answer(status.id, { kind: "definition", text: "1 = Queued\n2 = Sent\n3 = Delivered" }, fx.people.admin);
    const afterStatus = await fx.semantic.decideClarification(status.id, true, fx.people.admin);
    expect(afterStatus.runs.map(({ status: state }) => state)).toEqual(["completed"]);
    expect(fx.semantic.onboarding.get(run.id)!.summary.published).toHaveLength(10);
    for (const metric of [
      { id: "messages", name: "Messages", object: MESSAGES_VIEW, aggregation: "count" },
      { id: "delivered_messages", name: "Delivered messages", object: MESSAGES_VIEW, aggregation: "count", filters: [{ column: "Status", op: "eq", values: ["3"] }] },
    ]) {
      const proposed = fx.semantic.propose("metric", { conceptKey: metric.id, connectorId: connector.id, metric }, fx.people.admin, { submit: true });
      await fx.semantic.decideDefinition(proposed.id, proposed.version, true, fx.people.admin);
    }
    // A rate over a metric nobody approved is refused.
    await expect(fx.semantic.answer(asked.clarificationId!, { kind: "definition", metric: { name: "Delivery rate", aggregation: "ratio", numerator: "delivered_messages", denominator: "sent_messages" } }, fx.people.admin))
      .rejects.toThrow(/a rate needs approved numerator and denominator metrics/);
    const rate = await fx.semantic.answer(asked.clarificationId!, { kind: "definition", text: "Delivered messages divided by all messages created that day.",
      metric: { id: "delivery_rate", name: "Delivery rate", aggregation: "ratio", numerator: "delivered_messages", denominator: "messages" } }, fx.people.admin);
    expect(rate.answer.validation.status).toBe("valid");
    await fx.semantic.decideClarification(asked.clarificationId!, true, fx.people.admin);

    const resumed = await fx.semantic.resumeAsk(asked.runId!, fx.people.alice, (botId) => fx.platform.authorizer.grantsFor(fx.people.alice, botId));
    expect(resumed).toMatchObject({ status: "answered", outcome: "completed", numerator: 2, denominator: 4, value: 0.5 });
    expect(resumed.text).toBe("Delivery rate: 50% (2 delivered messages of 4 messages), on 2026-01-01 (UTC).");
    // A day with no messages has no rate, not a rate of zero.
    const empty = await fx.ask("messages", fx.people.bob, "delivery rate on 2026-01-05", "b1");
    expect(empty).toMatchObject({ status: "answered", value: null, denominator: 0, text: "Delivery rate: no messages in this period, so there is no rate, on 2026-01-05 (UTC)." });
    // The approved meaning of a code resolves as a word people use.
    expect(await fx.ask("messages", fx.people.bob, "How many messages were delivered on 2026-01-02?", "b2")).toMatchObject({ value: 4 });
    expect((fx.semantic.registry.approvedList({ kind: "metric" }).map((definition) => (definition.body as MetricDefinition).metric.id)).sort()).toEqual(["delivered_messages", "delivery_rate", "messages"]);
  });
});

describe("what is approved is reused", () => {
  it("asks nothing the second time, and does not call the model again for the same evidence", async () => {
    const { model, prompts } = guessingModel();
    const { fx, start } = await messaging({ jsonModel: model });
    await start();
    for (const request of open(fx)) {
      const input = request.ambiguityType === "coded_values" ? { kind: "definition" as const, values: { 1: "Queued", 2: "Sent", 3: "Delivered" } }
        : request.ambiguityType === "time_basis" ? { kind: "option" as const, optionId: "CreatedAt", time: { column: "CreatedAt", storedAs: "utc" as const, timezone: "UTC" } }
        : { kind: "skip" as const };
      const answered = await fx.semantic.answer(request.id, input, fx.people.admin);
      if (answered.request.status === "pending_approval") await fx.semantic.decideClarification(request.id, true, fx.people.admin);
    }
    expect(prompts).toHaveLength(1);
    const again = await start();
    expect(again).toMatchObject({ status: "completed", summary: { clarifications: [], pendingApprovals: [] } });
    // Three code meanings and the time column from the registry, and the status mapping the catalog carries.
    expect(again.summary.reused).toBe(5);
    expect(open(fx)).toEqual([]);
    // The same snapshot, profile and prompt: the pending proposal was returned and no model was asked.
    expect(prompts).toHaveLength(1);
    expect(again.metrics.modelCalls).toBe(0);
    expect(fx.platform.audit.list({ action: "catalog.propose" }).map(({ detail }) => Boolean(detail.reused))).toEqual([true, false]);
    expect((fx.semantic.registry.approvedList({ kind: "mapping" }).map((definition) => (definition.body as ColumnMapping).role)).sort()).toEqual(["code_value", "code_value", "code_value", "time"]);
  });
});

describe("privacy", () => {
  it("keeps personal values out of prompts, questions, proposals, checkpoints and the audit log", async () => {
    const { model, prompts } = guessingModel();
    const { fx, start } = await messaging({ jsonModel: model });
    await start();
    const profiles = fx.platform.profiler.get(fx.platform.discovery.latest(fx.platform.sql.listConnectors()[0]!.id)!.id, MESSAGES_VIEW);
    expect(profiles.find(({ column }) => column === "Recipient")).toMatchObject({ strategy: "schema_only", sampled: 0 });
    expect(profiles.find(({ column }) => column === "Body")).toMatchObject({ strategy: "free_text" });
    expect(profiles.find(({ column }) => column === "Body")!.topValues).toBeUndefined();
    const stored = ["column_profiles", "catalog_proposals", "semantic_proposals", "clarification_requests", "clarification_answers", "semantic_runs", "semantic_index", "audit_events"]
      .map((table) => JSON.stringify(unscoped(fx.platform.db).all(`SELECT * FROM ${table}`))).join("\n");
    const checkpoints = unscoped(fx.platform.db).all<{ checkpoint: Uint8Array; metadata: Uint8Array }>("SELECT checkpoint, metadata FROM graph_checkpoints")
      .map(({ checkpoint, metadata }) => Buffer.from(checkpoint).toString("utf8") + Buffer.from(metadata).toString("utf8")).join("\n");
    const writes = unscoped(fx.platform.db).all<{ value: Uint8Array }>("SELECT value FROM graph_writes").map(({ value }) => Buffer.from(value).toString("utf8")).join("\n");
    expect(checkpoints.length).toBeGreaterThan(100);
    for (const value of PERSONAL) {
      expect(prompts.join("\n"), `prompt: ${value}`).not.toContain(value);
      expect(stored, `stored: ${value}`).not.toContain(value);
      expect(checkpoints + writes, `checkpoint: ${value}`).not.toContain(value);
    }
    // What the model does see of the personal column is its name and type, nothing else.
    expect(prompts[0]).toContain("\"name\":\"Recipient\",\"type\":\"nvarchar\"");
    expect(prompts[0]).toMatch(/"name":"Recipient"[^}]*"profile":\{"strategy":"schema_only"[^}]*"values":\[\]/);
  });
});

describe("failures and restarts", () => {
  it("goes on without the model when its output cannot be used, and says so", async () => {
    const broken: JsonModel = async () => { throw new ModelError(502, "invalid_output", "The local model did not return valid structured output: Unexpected token"); };
    const { fx, start } = await messaging({ jsonModel: broken });
    const run = await start();
    expect(run.status).toBe("needs_clarification");
    expect(run.summary.warnings).toEqual(["The model could not describe dbo.vw_Messages (invalid_output): The local model did not return valid structured output: Unexpected token"]);
    expect(fx.platform.metadataAgent.list()).toEqual([]);
    expect(kinds(fx)).toEqual(["coded_values", "deduplication", "time_basis"]);
    expect(fx.platform.audit.list({ action: "catalog.propose" }).map(({ outcome, detail }) => [outcome, detail.category])).toEqual([["error", "invalid_output"]]);
  });

  it("retries a passing failure, and stops with its diagnostics when the failure stays", async () => {
    const { fx, driver, start } = await messaging();
    driver.fail = new PlatformError(503, "The server is not responding.");
    driver.failures = 1;
    expect((await start()).status).toBe("needs_clarification");

    const second = await messaging();
    second.driver.fail = new Error("Login failed for user 'reader'.");
    second.driver.failures = 99;
    const failed = await second.start();
    expect(failed).toMatchObject({ status: "failed", step: "discover_schema", error: { category: "unavailable", node: "discover_schema", attempts: 2, message: "Schema discovery failed: Login failed for user 'reader'." } });
    expect(second.fx.semantic.clarifications.list()).toEqual([]);
    expect(second.fx.platform.audit.list({ action: "semantic.onboarding.fail" })).toHaveLength(1);
    // Once the cause is fixed the same run continues from the step that failed.
    second.driver.failures = 0;
    const retried = await second.fx.semantic.onboarding.retry(failed.id, second.fx.people.admin);
    expect(retried).toMatchObject({ id: failed.id, status: "needs_clarification", error: null });
    expect(fx.semantic.onboarding.list()).toHaveLength(1);
  });

  it("does not try again a failed run whose saved progress is gone, as a restored copy leaves it", async () => {
    const { fx, driver, start } = await messaging();
    driver.fail = new Error("Login failed for user 'reader'.");
    driver.failures = 99;
    const failed = await start();
    await fx.semantic.checkpointer.deleteThread(failed.id);
    driver.failures = 0;
    await expect(fx.semantic.onboarding.retry(failed.id, fx.people.admin)).rejects.toMatchObject({ status: 409, message: "This run can't be tried again. Start it again." });
    expect(fx.semantic.onboarding.get(failed.id)).toEqual(failed);
    expect(fx.platform.audit.list({ action: "semantic.onboarding.retry" })).toEqual([]);
  });

  it("continues a run that waited for people across a restart, without asking twice", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "semantic-onboarding-"));
    const database = join(dataDir, "agent-platform.db");
    const secrets = memorySecrets();
    const first = await messaging({ database, dataDir, secrets });
    const run = await first.start();
    const questions = open(first.fx).map(({ id }) => id).sort();
    expect(run.status).toBe("needs_clarification");
    first.fx.platform.close();

    const { fx } = await messaging({ database, dataDir, secrets });
    expect(fx.semantic.onboarding.get(run.id)).toMatchObject({ status: "needs_clarification", step: "await_clarification" });
    expect(open(fx).map(({ id }) => id).sort()).toEqual(questions);
    const [status, time, repeats] = ["coded_values", "time_basis", "deduplication"].map((kind) => open(fx).find(({ ambiguityType }) => ambiguityType === kind)!);
    await fx.semantic.answer(repeats!.id, { kind: "option", optionId: "row" }, fx.people.admin);
    await fx.semantic.answer(time!.id, { kind: "option", optionId: "CreatedAt", time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } }, fx.people.admin);
    const waiting = await fx.semantic.answer(status!.id, { kind: "definition", values: { 3: "Delivered", 2: "Sent", 1: "Queued" } }, fx.people.admin);
    expect(waiting.runs.map(({ status: state, step }) => [state, step])).toEqual([["pending_approval", "await_approval"]]);
    await fx.semantic.decideClarification(time!.id, true, fx.people.admin);
    await fx.semantic.decideClarification(repeats!.id, true, fx.people.admin);
    const done = await fx.semantic.decideClarification(status!.id, true, fx.people.admin);
    expect(done.runs.map(({ id, status: state }) => [id, state])).toEqual([[run.id, "completed"]]);
    expect(fx.semantic.clarifications.list()).toHaveLength(3);
    expect(unscoped(fx.platform.db).all("SELECT 1 FROM graph_checkpoints WHERE thread_id = ?", run.id)).toEqual([]);
    fx.platform.close();
  });
});
