import { describe, expect, it } from "vitest";

import type { SqlMappingDefinition } from "../../../shared/agent-platform.ts";
import { platformFixture } from "../platform.testkit.ts";
import { guardSqlQuery } from "../sql-guard.ts";
import { validateSemantics } from "./catalog.ts";
import { compilePlan } from "./compiler.ts";
import { checkProposal, METADATA_PROMPT_VERSION } from "./metadata-agent.ts";
import type { JsonModel } from "./ollama.ts";
import { planQuestion, READ_ONLY_REFUSAL, validatePlan } from "./planner.ts";
import { strategyFor } from "./profiling.ts";
import { editDistance, resolve, type Catalog } from "./resolver.ts";
import { localMidnightUtc, presetDays, timeWindow } from "./time.ts";

// 2026-11-17 09:00 in Amman (UTC+3) is 06:00 UTC, a Tuesday.
const NOW = Date.UTC(2026, 10, 17, 6, 0, 0);

const definition: SqlMappingDefinition = {
  domain: "Messaging",
  objects: [{
    name: "ops.vw_Messages", description: "Outbound messages", grain: "one message",
    time: { column: "SentAt", storedAs: "utc", timezone: "Asia/Amman" },
    columns: [
      { name: "MessageId", description: "", role: "identifier" }, { name: "Status", description: "Delivery state", role: "dimension", synonyms: ["delivery status"] },
      { name: "Channel", description: "", role: "dimension", synonyms: ["channel"] }, { name: "SentAt", description: "", role: "time" },
      { name: "Body", description: "", role: "text" },
    ],
    rowFilter: { column: "TenantId", source: "workspace" },
  }, {
    name: "ops.vw_Users", description: "Users", columns: [{ name: "UserRole", description: "", role: "dimension" }, { name: "IsActive", description: "", role: "dimension" }],
  }],
  entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
  metrics: [
    { id: "messages", name: "Messages", description: "All messages", object: "ops.vw_Messages", aggregation: "count", synonyms: ["message volume", "messages sent"] },
    { id: "delivered_messages", name: "Delivered messages", description: "", object: "ops.vw_Messages", aggregation: "count", filters: [{ column: "Status", op: "eq", values: ["Delivered"] }] },
    { id: "delivery_rate", name: "Delivery rate", description: "", object: "ops.vw_Messages", aggregation: "ratio", numerator: "delivered_messages", denominator: "messages" },
    { id: "users", name: "Users", description: "", object: "ops.vw_Users", aggregation: "count", synonyms: ["accounts"] },
  ],
  values: [
    { id: "status_delivered", object: "ops.vw_Messages", column: "Status", canonical: "Delivered", aliases: ["delivered"] },
    { id: "status_failed", object: "ops.vw_Messages", column: "Status", canonical: "Failed", aliases: ["failed", "undelivered"] },
    { id: "role_admin", object: "ops.vw_Users", column: "UserRole", canonical: "Admin", aliases: ["administrators", "admins"] },
    { id: "active_yes", object: "ops.vw_Users", column: "IsActive", canonical: "1", aliases: ["active"] },
  ],
};
const catalog: Catalog = { mappingSetId: "ms_ops", version: 3, name: "Operations", definition };
const plan = (question: string, previous = null as Parameters<typeof planQuestion>[0]["previous"], catalogs: Catalog[] = [catalog]) =>
  planQuestion({ question, catalogs, previous, now: NOW, mode: "deterministic", model: null });

describe("time windows", () => {
  it("turns yesterday in Amman into UTC instants for a UTC column, and wall-clock times for a local one", () => {
    const days = presetDays("yesterday", NOW, "Asia/Amman")!;
    expect(timeWindow(days, { storedAs: "utc", timezone: "Asia/Amman" })).toMatchObject({ from: "2026-11-15T21:00:00", to: "2026-11-16T21:00:00", label: { from: "2026-11-16", to: "2026-11-16" } });
    expect(timeWindow(days, { storedAs: "local", timezone: "Asia/Amman" })).toMatchObject({ from: "2026-11-16T00:00:00", to: "2026-11-17T00:00:00" });
  });

  it("starts weeks on Monday and handles a daylight-saving change", () => {
    expect(presetDays("last_week", NOW, "Asia/Amman")).toEqual({ start: { y: 2026, m: 11, d: 9 }, end: { y: 2026, m: 11, d: 16 } });
    expect(new Date(localMidnightUtc({ y: 2026, m: 3, d: 30 }, "Europe/Berlin")).toISOString()).toBe("2026-03-29T22:00:00.000Z");
    expect(new Date(localMidnightUtc({ y: 2026, m: 3, d: 28 }, "Europe/Berlin")).toISOString()).toBe("2026-03-27T23:00:00.000Z");
  });
});

describe("resolution", () => {
  it("maps an approved alias, a typo and a metric phrase, and finds nothing outside the granted catalogs", () => {
    const resolved = resolve("How many adminsitrators are active?", [catalog]);
    expect(resolved.values.map(({ value, how }) => [value.id, how])).toEqual(expect.arrayContaining([["role_admin", "typo"], ["active_yes", "exact"]]));
    expect(editDistance("adminsitrator", "administrator")).toBe(1);
    expect(resolve("How many administrators are active?", []).values).toEqual([]);
  });

  it("never treats a mere similar word as a value", () => {
    expect(resolve("How many admissions were there?", [catalog]).values).toEqual([]);
  });
});

describe("planning", () => {
  it("plans a filtered count with the catalog's time zone", async () => {
    const outcome = await plan("How many messages failed yesterday?");
    expect(outcome).toEqual({ status: "planned", planner: "deterministic", plan: { mappingSetId: "ms_ops", metric: "messages", filters: [{ valueId: "status_failed" }], time: { preset: "yesterday" } } });
  });

  it("keeps a metric's own filter instead of adding it twice, and asks when the question contradicts it", async () => {
    expect(await plan("How many delivered messages were there last week?")).toMatchObject({ status: "planned", plan: { metric: "delivered_messages", filters: [] } });
    expect(await plan("How many delivered messages failed?")).toMatchObject({ status: "clarify" });
  });

  it("carries the metric and filters of a follow-up and replaces only the period", async () => {
    const first = await plan("How many messages failed yesterday?");
    if (first.status !== "planned") throw new Error("expected a plan");
    expect(await plan("What about last week?", first.plan)).toEqual({ status: "planned", planner: "follow-up", plan: { ...first.plan, time: { preset: "last_week" } } });
  });

  it("never carries a previous plan, or guesses a count, past a word the catalog does not define", async () => {
    const first = await plan("How many messages were sent yesterday by channel?");
    if (first.status !== "planned") throw new Error("expected a plan");
    expect(await plan("What is our revenue this month?", first.plan)).toMatchObject({ status: "unsupported" });
    expect(await plan("Revenue from administrators?")).toMatchObject({ status: "unsupported" });
    expect(await plan("How many failed messages went to Germany yesterday?")).toMatchObject({
      status: "planned", ignored: ["went", "germany"], plan: { metric: "messages", filters: [{ valueId: "status_failed" }] },
    });
    expect(resolve("How many failed messages were sent per channel last week?", [catalog]).unexplained).toEqual([]);
  });

  it("asks which metric when two match equally, and refuses what no approved metric covers", async () => {
    const twin: Catalog = { ...catalog, mappingSetId: "ms_other", name: "Other", definition: { ...definition, metrics: [{ ...definition.metrics![0]!, id: "messages_copy" }] } };
    expect(await plan("How many messages?", null, [catalog, twin])).toMatchObject({ status: "clarify", options: ["Messages (Operations)", "Messages (Other)"] });
    expect(await plan("What is our revenue?")).toMatchObject({ status: "unsupported" });
  });

  it("never lets a metric's own words become a filter: a delivery rate is not filtered to delivered", async () => {
    expect(await plan("What was the delivery rate yesterday?")).toMatchObject({ status: "planned", plan: { metric: "delivery_rate", filters: [] } });
  });

  it("counts an object's rows when the question names only its values", async () => {
    expect(await plan("How many administrators are active?")).toMatchObject({ status: "planned", plan: { metric: "users", filters: [{ valueId: "role_admin" }, { valueId: "active_yes" }] } });
  });

  it("refuses a period for an object without an approved time column", async () => {
    expect(await plan("How many users yesterday?")).toMatchObject({ status: "clarify", question: expect.stringMatching(/no approved time column/) });
  });

  it("refuses a request to change data instead of answering it with a count", async () => {
    for (const question of ["Delete yesterday's delivery messages.", "please remove failed messages", "Can you update the failed messages to delivered?"]) {
      expect(await plan(question)).toEqual({ status: "unsupported", reason: READ_ONLY_REFUSAL });
    }
    expect(await plan("How many messages failed yesterday?")).toMatchObject({ status: "planned" });
  });

  it("validates every id a plan names, whoever wrote it", () => {
    expect(validatePlan({ mappingSetId: "ms_ops", metric: "messages", filters: [{ valueId: "role_admin" }], time: { preset: "all_time" } }, [catalog])).toEqual(["Admin belongs to ops.vw_Users, not ops.vw_Messages."]);
    expect(validatePlan({ mappingSetId: "ms_hr", metric: "messages", filters: [], time: { preset: "all_time" } }, [catalog])).toEqual(["The plan names a catalog this person and bot are not granted."]);
    expect(validatePlan({ mappingSetId: "ms_ops", metric: "messages", filters: [], time: { preset: "all_time" }, groupBy: "Body" }, [catalog])).toEqual(["Body is free text and cannot group results."]);
  });

  it("uses the local model only through the catalog's ids and validates what it returns", async () => {
    const model: JsonModel = async <T>(call: Parameters<JsonModel>[0]) => {
      expect(call.user).not.toMatch(/TenantId/);
      return { value: call.parse({ metric: "0/messages", valueIds: ["0/status_failed", "0/role_admin"], timePreset: "yesterday", from: "", to: "", groupBy: "", series: "none", clarification: "" }) as T, model: "fake", attempts: 1 };
    };
    const outcome = await planQuestion({ question: "how did failures go yesterday", catalogs: [catalog], previous: null, now: NOW, mode: "ollama", model });
    expect(outcome).toMatchObject({ status: "clarify", question: "Admin belongs to ops.vw_Users, not ops.vw_Messages." });
  });
});

describe("compilation", () => {
  it("compiles a count into parameterized T-SQL that the guard accepts and fences by tenant", async () => {
    const outcome = await plan("How many messages failed yesterday?");
    if (outcome.status !== "planned") throw new Error("expected a plan");
    const compiled = compilePlan(outcome.plan, catalog, NOW);
    expect(compiled.sql).toBe("SELECT COUNT_BIG(*) AS value FROM [ops].[vw_Messages] AS t WHERE t.[Status] = @p0 AND t.[SentAt] >= @p1 AND t.[SentAt] < @p2");
    expect(compiled.parameters).toEqual({ p0: "Failed", p1: "2026-11-15T21:00:00", p2: "2026-11-16T21:00:00" });
    const guarded = guardSqlQuery(compiled.sql, {
      maxRows: 200, parameters: Object.keys(compiled.parameters),
      objects: [{ name: "ops.vw_Messages", columns: definition.objects[0]!.columns.map(({ name }) => name), rowFilter: { column: "TenantId", parameter: "rf" } }],
    });
    expect(guarded).toMatchObject({ ok: true, parameters: expect.arrayContaining(["rf", "p0"]) });
  });

  it("compiles a rate from approved numerator and denominator counts, and grouped and series shapes", () => {
    const rate = compilePlan({ mappingSetId: "ms_ops", metric: "delivery_rate", filters: [], time: { preset: "all_time" } }, catalog, NOW);
    expect(rate.sql).toBe("SELECT SUM(CASE WHEN t.[Status] = @p0 THEN 1 ELSE 0 END) AS numerator, COUNT_BIG(*) AS denominator FROM [ops].[vw_Messages] AS t");
    const objects = [{ name: "ops.vw_Messages", columns: definition.objects[0]!.columns.map(({ name }) => name) }];
    for (const shape of [{ groupBy: "Channel" }, { series: "day" as const }, { series: "week" as const }]) {
      const compiled = compilePlan({ mappingSetId: "ms_ops", metric: "delivery_rate", filters: [], time: { preset: "last_30_days" }, ...shape }, catalog, NOW, 100);
      expect(guardSqlQuery(compiled.sql, { maxRows: 100, objects, parameters: Object.keys(compiled.parameters) }), compiled.sql).toMatchObject({ ok: true });
    }
  });
});

describe("catalog rules", () => {
  it("refuses a rate without an approved denominator and metrics over unapproved columns", () => {
    const broken: SqlMappingDefinition = { ...definition, metrics: [
      ...definition.metrics!.slice(0, 2),
      { id: "bad_rate", name: "Bad rate", description: "", object: "ops.vw_Messages", aggregation: "ratio", numerator: "delivered_messages" },
      { id: "secret_sum", name: "Secret", description: "", object: "ops.vw_Messages", aggregation: "sum", column: "Cost" },
    ] };
    expect(validateSemantics(broken).map(({ message }) => message)).toEqual([
      "Bad rate: a rate needs approved numerator and denominator metrics.", "Secret: Cost is not an approved column of ops.vw_Messages.",
    ]);
    expect(validateSemantics(definition)).toEqual([]);
  });
});

describe("metadata proposals", () => {
  const object = { columns: [{ name: "Status", type: "nvarchar" }, { name: "Recipient", type: "nvarchar" }, { name: "Cost", type: "decimal" }] };
  const profiles = [
    { column: "Status", type: "nvarchar", strategy: "categorical" as const, reason: "", sampled: 10, topValues: [{ value: "Delivered", count: 7 }, { value: "Failed", count: 3 }] },
    { column: "Recipient", type: "nvarchar", strategy: "schema_only" as const, reason: "", sampled: 0 },
  ];

  it("drops values the profile never saw, unknown columns and invalid metrics", () => {
    const checked = checkProposal({
      objectDescription: "Messages", grain: "one message", warnings: [],
      columns: [
        { name: "status", description: "state", role: "dimension", synonyms: ["state"], observedValues: ["Delivered", "Bounced"], unresolvedQuestions: [] },
        { name: "Recipient", description: "", role: "dimension", synonyms: [], observedValues: ["alice@example.com"], unresolvedQuestions: [] },
        { name: "Ghost", description: "", role: "dimension", synonyms: [], observedValues: [], unresolvedQuestions: [] },
      ],
      candidateMetrics: [
        { name: "Failed messages", description: "", aggregation: "count", column: null, filterColumn: "Status", filterValues: ["Failed"] },
        { name: "Total status", description: "", aggregation: "sum", column: "Status", filterColumn: null, filterValues: [] },
        { name: "Bounced", description: "", aggregation: "count", column: null, filterColumn: "Status", filterValues: ["Bounced"] },
      ],
    }, object, profiles);
    expect(checked.columns.map(({ name, observedValues }) => [name, observedValues])).toEqual([["Status", ["Delivered"]], ["Recipient", []]]);
    expect(checked.candidateMetrics.map(({ name }) => name)).toEqual(["Failed messages"]);
    expect(checked.rejected).toHaveLength(5);
  });

  it("profiles personal and free-text columns for structure only", () => {
    expect(strategyFor({ name: "CustomerEmail", type: "nvarchar", maxLength: 100 }).strategy).toBe("schema_only");
    expect(strategyFor({ name: "Body", type: "nvarchar", maxLength: -1 }).strategy).toBe("free_text");
    expect(strategyFor({ name: "MessageId", type: "int" }).strategy).toBe("identifier");
    expect(strategyFor({ name: "Status", type: "nvarchar", maxLength: 20 }).strategy).toBe("categorical");
    expect(strategyFor({ name: "Status", type: "nvarchar", maxLength: 20 }, "confidential").strategy).toBe("schema_only");
  });

  it("accepts a proposal into a draft only: personal columns stay out, synonyms only when asked, and nothing is published", async () => {
    const fixture = platformFixture({ jsonModel: async <T>(call: Parameters<JsonModel>[0]) => ({ value: call.parse({
      objectDescription: "Messages", grain: "one message", warnings: [],
      columns: [{ name: "Status", description: "Delivery state", role: "dimension", synonyms: ["delivery state"], observedValues: ["Day"], unresolvedQuestions: [] }],
      candidateMetrics: [{ name: "Messages", description: "", aggregation: "count", column: null, filterColumn: null, filterValues: [] }],
    }) as T, model: "fake-model", attempts: 1 }) });
    const connector = fixture.platform.sql.saveConnector({ name: "R", host: "sql.test", database: "R", username: "reader", password: "x" }, fixture.people.admin);
    const { snapshot } = await fixture.platform.discovery.snapshot(connector.id, fixture.people.admin);
    expect(snapshot.objects.map(({ name }) => name)).toEqual(["dbo.vw_DeliveryDaily"]);
    expect((await fixture.platform.discovery.snapshot(connector.id, fixture.people.admin)).unchanged).toBe(true);
    const proposal = await fixture.platform.metadataAgent.propose(snapshot.id, "dbo.vw_DeliveryDaily", fixture.people.admin);
    expect(proposal.provenance).toMatchObject({ model: "fake-model", promptVersion: METADATA_PROMPT_VERSION });
    expect(proposal.proposal.rejected).toEqual(["Column Status is not in the view."]);
    const saved = fixture.platform.metadataAgent.accept(proposal.id, fixture.people.admin, { rowFilter: { column: "TenantId", source: "workspace" } });
    expect(saved.status).toBe("draft");
    expect(fixture.platform.sql.approvedMappingSet(saved.id)).toBeNull();
    expect(saved.definition.objects[0]!.columns.map(({ name }) => name)).toEqual(["Day", "Delivered"]);
    expect(saved.definition.metrics!.map(({ id }) => id)).toEqual(["messages"]);
    expect(() => fixture.platform.metadataAgent.accept(proposal.id, fixture.people.admin, {})).toThrow(/pending/);
  });
});

describe("asking", () => {
  it("answers through the governed path with provenance, and only from granted catalogs", async () => {
    const fixture = platformFixture({ now: () => NOW, answer: () => ({ columns: ["value"], rows: [[97]], truncated: false }) });
    const { connector, mapping } = fixture.sqlSetup();
    const definitionWithMetrics = { ...mapping.definition, objects: [{ ...mapping.definition.objects[0]!, time: { column: "Day", storedAs: "local" as const, timezone: "Asia/Amman" } }, mapping.definition.objects[1]!],
      metrics: [{ id: "delivered", name: "Delivered", description: "", object: "dbo.vw_DeliveryDaily", aggregation: "sum" as const, column: "Delivered" }] };
    fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery", definition: definitionWithMetrics, audience: { everyone: true, teams: [], people: [] } }, fixture.people.admin, mapping.id);
    fixture.platform.sql.approveMappingSet(mapping.id, fixture.people.admin);
    fixture.publish("sql-bot", (config) => {
      config.access.everyone = true;
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
      config.capabilities.sqlKnowledge.enabled = false;
    }, "analytics");
    const grants = fixture.platform.authorizer.grantsFor(fixture.people.alice, "sql-bot")!;
    const answer = await fixture.platform.analytics.ask({ principal: fixture.people.alice, botId: "sql-bot", grants, question: "How many were delivered yesterday?", conversationKey: "t1" });
    expect(answer).toMatchObject({ status: "answered", value: 97, text: "Delivered: 97, on 2026-11-16 (Asia/Amman).", provenance: { mappingSetId: mapping.id, semanticVersion: 2, planner: "deterministic", timeRange: { from: "2026-11-16", to: "2026-11-16" } } });
    const call = fixture.driver.calls[0]!;
    expect(call.sql).toContain("WHERE [TenantId] = @rf_dbo_vw_deliverydaily");
    expect(answer.sql).toBe(call.sql);
    expect(call.parameters).toMatchObject({ rf_dbo_vw_deliverydaily: fixture.workspaceId });
    expect(fixture.platform.analytics.history("sql-bot")[0]).toMatchObject({ status: "answered", semanticVersion: 2, botVersion: 1 });
    expect(await fixture.platform.runtime.handle({ botId: "sql-bot", threadId: "t", generation: "g" }, fixture.people.alice, "tools/list", {})).toMatchObject({ tools: expect.arrayContaining([expect.objectContaining({ name: "data_ask" })]) });
  });
});
