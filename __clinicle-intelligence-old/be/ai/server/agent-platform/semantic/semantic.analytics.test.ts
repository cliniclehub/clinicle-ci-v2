// Workflow B's guarantees on synthetic messages: numbers that are right at the edges (an empty day, empty amounts,
// repeated rows, the second before midnight), SQL that cannot be anything but one guarded SELECT, a planner whose
// failure is reported as a failure, and a catalog written by hand that still answers as it always did.
import { describe, expect, it } from "vitest";

import type { AnalyticsAnswer, SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import type { QueryPlanView } from "../../../shared/semantic.ts";
import { ModelError, type JsonModel } from "../analytics/ollama.ts";
import { callTool, unscoped } from "../platform.testkit.ts";
import { guardSqlQuery } from "../sql-guard.ts";
import { MAX_REPAIRS } from "./analytics-graph.ts";
import { duckDriver, semanticFixture } from "./semantic.testkit.ts";
import { MESSAGES_VIEW, messagesTable } from "./semantic.testkit.data.ts";

// Saturday 3 January 2026, 09:00 UTC.
const NOW = Date.UTC(2026, 0, 3, 9, 0, 0);
const EVERYONE = { everyone: true, teams: [], people: [] };

const definition = (timezone = "UTC"): SqlMappingDefinition => ({
  domain: "Messaging", entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  objects: [{ name: MESSAGES_VIEW, description: "One row per send attempt", time: { column: "CreatedAt", storedAs: "utc", timezone },
    columns: [{ name: "MessageID", description: "", role: "identifier" }, { name: "Status", description: "", role: "dimension" }, { name: "CreatedAt", description: "", role: "time" },
      { name: "DeliveredAt", description: "", role: "time" }, { name: "Channel", description: "", role: "dimension", synonyms: ["channel"] }, { name: "CostJod", description: "", role: "measure" }] }],
  metrics: [
    { id: "send_attempts", name: "Send attempts", description: "Rows", object: MESSAGES_VIEW, aggregation: "count", synonyms: ["attempts"] },
    { id: "messages", name: "Messages", description: "Distinct messages", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID" },
    { id: "delivered", name: "Delivered attempts", description: "", object: MESSAGES_VIEW, aggregation: "count", filters: [{ column: "DeliveredAt", op: "not_null", values: [] }] },
    { id: "delivered_messages", name: "Delivered messages", description: "", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID", filters: [{ column: "Status", op: "eq", values: ["3"] }] },
    { id: "delivery_rate", name: "Delivery rate", description: "", object: MESSAGES_VIEW, aggregation: "ratio", numerator: "delivered_messages", denominator: "messages" },
    { id: "cost", name: "Cost", description: "", object: MESSAGES_VIEW, aggregation: "sum", column: "CostJod", unit: "JOD", synonyms: ["spend"] },
    { id: "average_cost", name: "Average cost", description: "Over messages that have a cost", object: MESSAGES_VIEW, aggregation: "avg", column: "CostJod" },
    { id: "average_cost_all", name: "Mean cost per attempt", description: "A missing cost counts as zero", object: MESSAGES_VIEW, aggregation: "avg", column: "CostJod", nullHandling: "zero" },
    { id: "costly", name: "Costly attempts", description: "", object: MESSAGES_VIEW, aggregation: "count", filters: [{ column: "CostJod", op: "gte", values: ["2"] }] },
    { id: "cost_share", name: "Costly spend share", description: "", object: MESSAGES_VIEW, aggregation: "ratio", numerator: "costly_spend", denominator: "cost" },
    { id: "costly_spend", name: "Costly spend", description: "", object: MESSAGES_VIEW, aggregation: "sum", column: "CostJod", filters: [{ column: "CostJod", op: "gte", values: ["2"] }] },
  ],
  values: [{ id: "channel_sms", object: MESSAGES_VIEW, column: "Channel", canonical: "SMS", aliases: ["sms", "text"] }, { id: "channel_email", object: MESSAGES_VIEW, column: "Channel", canonical: "Email", aliases: ["email"] }],
});

/** A catalog written and approved by hand, the way catalogs were before the semantic registry, and a bot over it. */
async function handmade(options: { timezone?: string; jsonModel?: JsonModel; planner?: "deterministic" | "auto" | "ollama" } = {}) {
  const driver = await duckDriver([messagesTable()]);
  const fx = semanticFixture({ driver, now: () => NOW, ...(options.jsonModel ? { jsonModel: options.jsonModel } : {}) });
  if (options.jsonModel) fx.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: options.planner ?? "auto", timeoutMs: 30_000 }, fx.people.admin);
  const connector = fx.connect("Messaging");
  const draft = fx.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Messaging", audience: EVERYONE, definition: definition(options.timezone) }, fx.people.admin);
  const catalog = fx.platform.sql.approveMappingSet(draft.id, fx.people.admin);
  fx.bot("messages", connector.id, [catalog.id], [MESSAGES_VIEW]);
  let turn = 0;
  const ask = (question: string) => fx.ask("messages", fx.people.alice, question, `t${++turn}`);
  return { fx, driver, connector, catalog, ask };
}

describe("numbers at the edges", () => {
  it("gives no rate, not zero, for a period with nothing in it", async () => {
    const { ask } = await handmade();
    expect(await ask("delivery rate on 2026-01-05")).toMatchObject({ status: "answered", value: null, numerator: 0, denominator: 0, text: "Delivery rate: no messages in this period, so there is no rate, on 2026-01-05 (UTC)." });
    // A total of nothing is said to be no data, a count of nothing is zero.
    expect(await ask("cost on 2026-01-05")).toMatchObject({ value: null, text: "Cost: no data, on 2026-01-05 (UTC)." });
    expect(await ask("attempts on 2026-01-05")).toMatchObject({ value: 0 });
  });

  it("leaves empty amounts out of sums and averages unless the approved rule says they are zero", async () => {
    const { ask } = await handmade();
    // 1 January: costs 1.5, none, 2, none.
    expect(await ask("cost on 2026-01-01")).toMatchObject({ value: 3.5 });
    expect(await ask("average cost on 2026-01-01")).toMatchObject({ value: 1.75 });
    expect(await ask("mean cost per attempt on 2026-01-01")).toMatchObject({ value: 0.875 });
    // A comparison is numeric (2.5 and 2 qualify, "10" would not sort before "2"); an empty cost is not >= 2.
    expect(await ask("costly attempts on 2026-01-01")).toMatchObject({ value: 1 });
    // A rate of two sums: 2 of 3.5.
    expect(await ask("costly spend share on 2026-01-01")).toMatchObject({ numerator: 2, denominator: 3.5 });
  });

  it("counts rows and distinct things separately where a row repeats", async () => {
    const { ask } = await handmade();
    // 2 January: message 8 is on two rows.
    expect(await ask("attempts on 2026-01-02")).toMatchObject({ value: 5 });
    expect(await ask("messages on 2026-01-02")).toMatchObject({ value: 4 });
    expect(await ask("delivered attempts on 2026-01-02")).toMatchObject({ value: 4 });
    // Three of four distinct messages were delivered, not four of five rows.
    expect(await ask("delivery rate on 2026-01-02")).toMatchObject({ numerator: 3, denominator: 4, value: 0.75 });
  });

  it("puts the second before midnight and midnight itself on the right days, in the catalog's own time zone", async () => {
    const utc = await handmade();
    // Message 4 at 23:59:59 belongs to 1 January, message 5 at 00:00:00 to 2 January.
    expect(await utc.ask("messages on 2026-01-01")).toMatchObject({ value: 4 });
    expect(await utc.ask("messages yesterday")).toMatchObject({ value: 4 });
    expect(await utc.ask("messages between 2026-01-01 and 2026-01-02")).toMatchObject({ value: 8 });
    // In Amman (UTC+3), 2 January starts at 21:00 UTC on 1 January: messages 4 to 8 are created on 2 January there.
    const amman = await handmade({ timezone: "Asia/Amman" });
    expect(await amman.ask("messages on 2026-01-01")).toMatchObject({ value: 3 });
    const second = await amman.ask("messages on 2026-01-02");
    expect(second).toMatchObject({ value: 5, text: "Messages: 5, on 2026-01-02 (Asia/Amman)." });
    expect(amman.driver.calls.at(-1)!.parameters).toEqual({ p0: "2026-01-01T21:00:00", p1: "2026-01-02T21:00:00" });
  });

  it("says what the answer was planned from, in words a reviewer can check", async () => {
    const { ask, catalog } = await handmade();
    const answer = await ask("delivery rate by channel on 2026-01-02") as AnalyticsAnswer & { queryPlan: QueryPlanView };
    // Email: messages 5 and 8, both delivered. SMS: messages 6 and 7, one delivered.
    expect([...answer.rows!].sort()).toEqual([["Email", "2", "2"], ["SMS", "1", "2"]]);
    expect(answer.queryPlan).toEqual({
      metricId: "delivery_rate", metricName: "Delivery rate", definitionId: null, definitionVersion: null, catalog: { mappingSetId: catalog.id, version: 1 }, source: MESSAGES_VIEW,
      columns: ["Channel", "CreatedAt"], aggregation: "ratio", filters: [], time: { from: "2026-01-02", to: "2026-01-02", timezone: "UTC", column: "CreatedAt", storedAs: "utc" },
      groupBy: "Channel", series: null, distinct: null, shape: "breakdown", unit: null, limits: { maxRows: 200, timeoutMs: 15_000 },
    });
    expect(answer).toMatchObject({ outcome: "completed", provenance: { planner: "deterministic", semanticVersion: 1 } });
  });
});

describe("only one guarded SELECT ever reaches the database", () => {
  it("refuses anything a model or a person writes that is not a read of approved columns", async () => {
    const { fx, driver } = await handmade();
    const before = driver.calls.length;
    for (const [sql, reason] of [
      ["DELETE FROM dbo.vw_Messages", /DELETE is not allowed/],
      ["SELECT MessageID FROM dbo.vw_Messages; DROP TABLE dbo.vw_Messages", /Send exactly one statement|DROP is not allowed/],
      ["SELECT Recipient FROM dbo.vw_Messages", /Recipient is not an approved column/],
      ["SELECT * FROM dbo.vw_Messages", /\* is not allowed/],
      ["SELECT name FROM sys.objects", /sys\.objects is not an approved view/],
      ["EXEC sp_who", /Only a SELECT statement can run|EXEC is not allowed/],
      ["SELECT MessageID FROM dbo.vw_Messages WHERE Status = 3 -- AND 1 = 1", /Comments are not allowed/],
      ["SELECT MessageID FROM OtherDb.dbo.vw_Messages", /database and server names are not allowed/],
      ["SELECT MessageID INTO #t FROM dbo.vw_Messages", /INTO is not allowed|Temporary tables/],
    ] as const) {
      const result = await callTool(fx, "messages", fx.people.alice, "sql_query", { sql });
      expect(result.error, sql).toBe(true);
      expect(result.text, sql).toMatch(reason);
    }
    expect(driver.calls.length).toBe(before);
    expect(fx.platform.audit.list({ action: "sql.query" }).every(({ outcome }) => outcome === "denied")).toBe(true);
    // What the compiler writes passes the same guard, which adds the row cap.
    const ok = await callTool(fx, "messages", fx.people.alice, "data_ask", { question: "messages on 2026-01-01" });
    expect(ok.data).toMatchObject({ status: "answered", value: 4 });
    expect(guardSqlQuery(driver.calls.at(-1)!.sql, { maxRows: 200, parameters: ["p0", "p1"], objects: [{ name: MESSAGES_VIEW, columns: ["MessageID", "CreatedAt"] }] })).toMatchObject({ ok: true });
  });

  it("sends a refused plan back to the planner a bounded number of times, with the same catalog and the same rules", async () => {
    // A planner whose plans name a column nobody approved, which the real planner never lets through. It mends its plan
    // only when told to, so both endings can be seen.
    const calls: Array<string[] | undefined> = [];
    let mendOn = Infinity;
    const driver = await duckDriver([messagesTable()]);
    const fx = semanticFixture({ driver, now: () => NOW, jsonModel: (async () => { throw new Error("unused"); }) as JsonModel, plan: async (context) => {
      calls.push(context.feedback ? [...context.feedback] : undefined);
      const mapping = context.catalogs[0]!.mappingSetId;
      return { status: "planned", planner: "ollama", model: "fake-7b", plan: { mappingSetId: mapping, metric: "send_attempts", filters: [], time: { preset: "all_time" }, ...(calls.length >= mendOn ? {} : { groupBy: "Recipient" }) } };
    } });
    fx.platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: "ollama", timeoutMs: 30_000 }, fx.people.admin);
    const connector = fx.connect("Messaging");
    const catalog = fx.platform.sql.approveMappingSet(fx.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Messaging", audience: EVERYONE, definition: definition() }, fx.people.admin).id, fx.people.admin);
    fx.bot("messages", connector.id, [catalog.id], [MESSAGES_VIEW]);

    const failed = await fx.ask("messages", fx.people.alice, "attempts by recipient");
    expect(failed).toMatchObject({ status: "refused", outcome: "failed", text: "The query could not be run: Recipient is not an approved column of dbo.vw_Messages." });
    // The first plan and MAX_REPAIRS more, each told why the one before was refused; then it stops.
    expect(MAX_REPAIRS).toBe(2);
    expect(calls).toEqual([undefined, ["Recipient is not an approved column of dbo.vw_Messages."], ["Recipient is not an approved column of dbo.vw_Messages."]]);
    expect(driver.calls).toEqual([]);
    expect(fx.platform.audit.list({ action: "analytics.repair" }).map(({ detail }) => detail.attempt)).toEqual([2, 1]);
    expect(fx.semantic.runs.get(failed.runId!)).toMatchObject({ status: "failed", error: { category: "sql_validation" } });

    // A planner that mends its plan on the second try is answered, through the same gate and the same guard.
    calls.length = 0;
    mendOn = 2;
    expect(await fx.ask("messages", fx.people.alice, "attempts by recipient", "c2")).toMatchObject({ status: "answered", outcome: "completed", value: 9 });
    expect(calls).toHaveLength(2);
    expect(driver.calls).toHaveLength(1);
  });

  it("reports a planner that failed as a failure, not as a question the data cannot answer", async () => {
    const down: JsonModel = async () => { throw new ModelError(503, "unavailable", "The local model is unavailable: connect ECONNREFUSED."); };
    const { fx, ask } = await handmade({ jsonModel: down, planner: "auto" });
    // Deterministic planning needs no model, so an approved metric is still answered.
    expect(await ask("messages on 2026-01-01")).toMatchObject({ status: "answered", value: 4 });
    const failed = await ask("how are we doing overall?");
    expect(failed).toMatchObject({ status: "refused", outcome: "failed", text: "The question could not be planned: The local model is unavailable: connect ECONNREFUSED." });
    expect(fx.semantic.runs.get(failed.runId!)).toMatchObject({ status: "failed", error: { category: "unavailable" } });
    expect(fx.platform.analytics.history().find(({ runId }) => runId === failed.runId)).toMatchObject({ status: "failed", outcome: "failed" });
    // No question was put to the data team because of an outage.
    expect(fx.semantic.clarifications.list()).toEqual([]);
  });
});

describe("the order memory is consulted in", () => {
  it("answers from approved knowledge and verified examples before it asks the model anything", async () => {
    let calls = 0;
    const model: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => {
      calls++;
      return { value: call.parse({ metric: "0/send_attempts", valueIds: [], timePreset: "all_time", from: "", to: "", groupBy: "", series: "none", rank: "none", clarification: "" }) as T, model: "fake-7b", attempts: 1 };
    };
    const { fx, ask } = await handmade({ jsonModel: model, planner: "auto" });
    // The catalog's own words: no model.
    expect(await ask("attempts on 2026-01-01")).toMatchObject({ value: 4, provenance: { planner: "deterministic" } });
    expect(calls).toBe(0);
    // Words nothing approved explains: only now is the model asked, and it may only choose an approved metric.
    const inferred = await ask("how busy were we?");
    expect(inferred).toMatchObject({ status: "answered", value: 9, provenance: { planner: "ollama", model: "fake-7b" } });
    expect(calls).toBe(1);
    // Someone who may explain the data says the answer was right: the question becomes a verified example.
    await expect(async () => fx.semantic.feedback({ queryId: inferred.provenance!.queryId, question: "something else entirely", verdict: "correct" }, fx.people.admin)).rejects.toThrow(/not the question this answer was given to/);
    expect(fx.semantic.feedback({ queryId: inferred.provenance!.queryId, question: "how busy were we?", verdict: "correct" }, fx.people.admin)).toMatchObject({ status: "verified", metricId: "send_attempts" });
    // The same words again, from someone else, for another period: the example names the metric and the model is not asked.
    expect(await fx.ask("messages", fx.people.bob, "How busy were we on 2026-01-01?", "bob")).toMatchObject({ value: 4, provenance: { planner: "example" } });
    expect(calls).toBe(1);
    // An analyst's own verdict is counted, and verifies nothing.
    fx.semantic.roles.save({ stewards: { everyone: false, teams: [], people: [] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: false }, fx.people.admin);
    const again = await fx.ask("messages", fx.people.alice, "what about the workload?", "alice");
    expect(calls).toBe(2);
    expect(fx.semantic.feedback({ queryId: again.provenance!.queryId, question: "what about the workload?", verdict: "correct" }, fx.people.alice)).toMatchObject({ status: "candidate", feedback: { correct: 1 } });
    expect(await fx.ask("messages", fx.people.carol, "what about the workload?", "carol")).toMatchObject({ provenance: { planner: "ollama" } });
    expect(calls).toBe(3);
  });
});

describe("a catalog written by hand keeps working", () => {
  it("answers, follows up, asks which metric and refuses changes as before, with the outcome added", async () => {
    const { fx, driver, connector, catalog } = await handmade();
    const first = await fx.ask("messages", fx.people.alice, "How many attempts by sms yesterday?", "chat");
    expect(first).toMatchObject({ status: "answered", outcome: "completed", value: 2, plan: { metric: "send_attempts", filters: [{ valueId: "channel_sms" }], time: { preset: "yesterday" } } });
    // A follow-up keeps the metric and the filter and changes only the period: the conversation's memory is its last plan.
    expect(await fx.ask("messages", fx.people.alice, "and on 2026-01-01?", "chat")).toMatchObject({ value: 3, plan: { metric: "send_attempts", filters: [{ valueId: "channel_sms" }], time: { from: "2026-01-01", to: "2026-01-01" } } });
    // Another conversation starts from nothing: there is no metric to carry over, and none is guessed.
    expect(await fx.ask("messages", fx.people.alice, "and on 2026-01-01?", "other")).toMatchObject({ status: "unsupported", outcome: "blocked" });
    expect(await fx.ask("messages", fx.people.alice, "Delete yesterday's messages", "chat")).toMatchObject({ status: "unsupported", outcome: "blocked", text: "This agent only reads approved metrics. It cannot change, add or delete data." });
    expect(await fx.ask("messages", fx.people.alice, "How many messages until 2026-01-02?", "chat")).toMatchObject({ status: "clarify", outcome: "needs_clarification", clarify: { question: "From when? Give the start of the period too, for example between 2026-01-01 and 2026-01-02." } });
    // The planner's own question (from when?) is the asker's to answer in their next message: nothing waits, so no
    // checkpoint is kept and no question was put to the data team.
    expect(unscoped(fx.platform.db).all("SELECT 1 FROM graph_checkpoints")).toEqual([]);
    expect(fx.semantic.clarifications.list()).toEqual([]);
    expect(fx.semantic.runs.list({ kind: "analytics" }).map(({ status }) => status).sort()).toEqual(["blocked", "blocked", "completed", "completed", "needs_clarification"]);

    // The hand-written catalog is checked against the structure too: a column that disappears blocks its metric.
    await driver.setTable({ ...messagesTable(), columns: messagesTable().columns.filter(({ name }) => name !== "CostJod"), rows: messagesTable().rows.map((row) => row.filter((_, index) => index !== 5)) });
    const taken = await fx.platform.discovery.snapshot(connector.id, fx.people.admin);
    expect(taken.impact).toEqual([{ mappingSetId: catalog.id, name: "Messaging", version: 1, missing: ["dbo.vw_Messages.CostJod"] }]);
    const before = driver.calls.length;
    expect(await fx.ask("messages", fx.people.alice, "cost on 2026-01-01", "c2")).toMatchObject({ status: "unsupported", outcome: "blocked", text: "dbo.vw_Messages.CostJod no longer exists, so Cost cannot be calculated. A data owner must review it." });
    expect(driver.calls.length).toBe(before);
    expect(await fx.ask("messages", fx.people.alice, "messages on 2026-01-01", "c3")).toMatchObject({ status: "answered", value: 4 });
  });
});
