// A seeded fuzz of the semantic layer, with scripted scenarios for the paths chance seldom lines up, run only under
// semantic.vitest.config.ts for test_semantic_replay.py to record:
// questions, answers in many wordings, approvals, corrections, structure changes, failing SQL, discovery, profiling and
// model calls, resumes by the wrong person or twice, cancels and sweeps, on the real modules over synthetic tables. It
// asserts nothing of its own: Node's behaviour is the answer the Python port is held to.
import { it } from "vitest";

import { ModelError, type JsonModel } from "../../../ai/server/agent-platform/analytics/ollama.ts";
import { PlatformError } from "../../../ai/server/agent-platform/principal.ts";
import { INVOICES_VIEW, invoicesTable, MESSAGES_VIEW, messagesTable } from "../../../ai/server/agent-platform/semantic/semantic.testkit.data.ts";
import { duckDriver, LATCH_VIEW, latchTable, semanticFixture } from "../../../ai/server/agent-platform/semantic/semantic.testkit.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";

/* eslint-disable @typescript-eslint/no-explicit-any -- random inputs, some of them deliberately wrong */
type Any = any;
// A value the server holds in these runs: questions, answers and documents carry it, and the recording says how it is
// masked so that the port masks it alike.
const HELD = "hunter2-held";
const MASK = "held-mask";
addHeldSecretScrubber((text) => text.split(HELD).join(MASK));
(globalThis as Any).ombSemanticHeld = [HELD, MASK];
const SEEDS = 24;
const STEPS = 150;
const START = Date.UTC(2026, 0, 3, 9, 0, 0);
const DAY = 86_400_000;

function random(seed: number) {
  let state = seed * 2654435761 % 4294967296;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}
type Random = ReturnType<typeof random>;

const WORDS = ["lift", "lifts", "completed lift", "delivery", "delivered messages", "delivery rate", "churn", "backlog", "invoice tax", "tax paid", "attempts", "cost", "مدفوعات",
  "الرفعات", "hunter2-held", "site", "status", "yesterday", "on 2026-01-01", "on 2026-01-02", "last week", "by channel", "by site", "per day", "highest", "delete", "ﬁle", "İstanbul", "straße", "𝔘nit"];
const question = (rng: Random) => rng.pick(["How many ", "show ", "", "what is the ", "كم عدد "]) + Array.from({ length: 1 + rng.int(4) }, () => rng.pick(WORDS)).join(" ") + rng.pick(["?", "", " please"]);

const EXPLANATIONS = [
  "One completed lift corresponds to a 0 → 1 transition for a particular LatchID.", "a lift is when State goes from zero to one for each latch id", "State changes 0 -> 1 per LatchID, ordered by EventID",
  "a change from 1 to 0 of State for each Site within 2 hours, distinct latches", "from closed to open for each LatchID", "no tie-breaker", "tie-breaker EventID", "ordered by State",
  "1 = Queued, 2 = Sent; 3 means Delivered", "1 → Queued\n2: Sent\n3 stands for \"Delivered\"\n9 = Lost", "status 3 is Delivered, 2 = unknown", "1 يعني قيد الانتظار، 3 تعني وصلت",
  "rows where Status = 3", "count of rows where Channel is SMS", "sum of CostJod", "total CostJod where Status = 3", "average CostJod", "distinct MessageID where Status equals 3",
  "number of messages", "each row is one attempt", "unique MessageID", "the same MessageID repeats on several rows", "one row", "stored in UTC", "CreatedAt is local time in Asia/Amman",
  "InvoiceDate stored in utc", "we do not record tax paid to the government", "that is not available in this data", "لا يوجد مصدر لهذا", "sum of TaxAmount", "average of Body",
  "sum of Channel", "rows where Status = 7", "rows where status is delivered", "a message is delivered", "per latch id, from 0 to 1", "an event is a row", "nothing to add", "   ", "LatchID", "EventTime",
  "one completed delivery is a row where DeliveredAt = x", "count Recipient", "A churned customer is a row where Channel = Email", "each 0 => 1 of State per LatchID, within 30 minutes",
  "a lift ⟶ State 0 ⟶ 1", "hunter2-held = Queued; 2 = hunter2-held", "a hunter2-held lift is one row where Site = hunter2-held", "straße = ΟΔΟΣ", "1=A;2=B;__proto__=C;constructor=D", "from constructor to prototype of State for each LatchID",
];
const COLUMNS = ["LatchID", "State", "EventTime", "Site", "EventID", "MessageID", "Status", "CreatedAt", "DeliveredAt", "Channel", "CostJod", "Recipient", "TaxAmount", "InvoiceDate", "Missing"];
const VIEWS = [LATCH_VIEW, MESSAGES_VIEW, INVOICES_VIEW, "vw_messages", "dbo.vw_Nothing"];

function metric(rng: Random): Any {
  const aggregation = rng.pick(["count", "count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count"]);
  return {
    ...(rng.chance(0.5) ? { id: rng.pick(["completed_lift", "delivered", "tax", "attempts", "messages", "rate"]) } : {}),
    ...(rng.chance(0.5) ? { name: rng.pick(["Completed lifts", "Delivered", "Delivery rate", "Tax", "𝔘nits"]) } : {}),
    ...(rng.chance(0.4) ? { object: rng.pick(VIEWS) } : {}),
    ...(rng.chance(0.9) ? { aggregation } : {}),
    ...(rng.chance(0.6) ? { column: rng.pick(COLUMNS) } : {}),
    ...(rng.chance(0.4) ? { filters: [{ column: rng.pick(["Status", "State", "Channel", "Site", "Missing"]), op: rng.pick(["eq", "neq", "in", "gte", "not_null"]), values: rng.chance(0.8) ? [rng.pick(["0", "1", "3", "sms", "SMS", "9", "x"])] : [] }] } : {}),
    ...(aggregation === "ratio" ? { numerator: rng.pick(["delivered", "messages", "attempts"]), denominator: rng.pick(["messages", "attempts", "nothing"]) } : {}),
    ...(aggregation === "transition_count" && rng.chance(0.8) ? { transition: { entity: rng.pick(["LatchID", "latchid", "Site"]), state: rng.pick(["State", "state"]), from: [rng.pick(["0", "1"])], to: [rng.pick(["1", "0", "2"])], orderBy: rng.pick(["EventTime", "EventID"]),
      ...(rng.chance(0.3) ? { tieBreakers: [rng.pick(["EventID", "Site"])] } : {}), ...(rng.chance(0.3) ? { count: "entities" } : {}), ...(rng.chance(0.3) ? { withinSeconds: 60 } : {}), ...(rng.chance(0.3) ? { missingPrevious: "count" } : {}) } } : {}),
    ...(rng.chance(0.2) ? { synonyms: ["lifts", "lifts", " Lift "] } : {}), ...(rng.chance(0.2) ? { unit: "things" } : {}), ...(rng.chance(0.2) ? { nullHandling: "zero" } : {}),
  };
}
function answer(rng: Random): Any {
  const kind = rng.pick(["definition", "definition", "definition", "definition", "option", "option", "unknown", "ask_owner", "skip"]);
  return {
    kind,
    ...(rng.chance(0.75) ? { text: rng.pick(EXPLANATIONS) } : {}),
    ...(rng.chance(kind === "option" ? 0.9 : 0.1) ? { optionId: rng.pick(["EventTime", "CreatedAt", "DeliveredAt", "InvoiceDate", "row", "distinct", "nothing"]) } : {}),
    ...(rng.chance(0.15) ? { values: { [rng.pick(["1", "2", "3", "0", "10"])]: rng.pick(["Queued", "Delivered", "unknown", "n/a", "  ", "??", "SENT"]), "2": "Sent" } } : {}),
    ...(rng.chance(0.2) ? { metric: metric(rng) } : {}),
    ...(rng.chance(0.15) ? { object: rng.pick(VIEWS) } : {}),
    ...(rng.chance(0.1) ? { concept: { ...(rng.chance(0.7) ? { name: rng.pick(["Completed lift", "lift", "ıstanbul lift"]) } : {}), ...(rng.chance(0.4) ? { description: "Said  by\nhand" } : {}), ...(rng.chance(0.3) ? { synonyms: ["hoists"] } : {}) } } : {}),
    ...(rng.chance(0.08) ? { missingSource: "Nobody records it" } : {}),
    ...(rng.chance(kind === "option" ? 0.6 : 0.15) ? { time: { column: rng.pick(["EventTime", "CreatedAt", "DeliveredAt", "InvoiceDate", "Missing"]), storedAs: rng.pick(["utc", "local"]), timezone: rng.pick(["UTC", "Asia/Amman"]) } } : {}),
  };
}
// Definitions that are right for the views, so that approving, publishing and correcting them happen often.
const SOUND: Array<[string, Any]> = [
  ["concept", { key: "completed_lift", name: "Completed lift", synonyms: ["lifts", "lift"] }],
  ["concept", { key: "churn", name: "Churn", description: "Customers who left", synonyms: ["backlog"] }],
  ["metric", { conceptKey: "completed_lift", metric: { id: "completed_lift", name: "Completed lifts", object: LATCH_VIEW, aggregation: "transition_count", transition: { entity: "LatchID", state: "State", from: ["0"], to: ["1"], orderBy: "EventTime" }, synonyms: ["lifts", "lift"] }, time: { column: "EventTime", storedAs: "utc", timezone: "UTC" } }],
  ["metric", { conceptKey: "attempts", metric: { id: "attempts", name: "Attempts", object: MESSAGES_VIEW, aggregation: "count", synonyms: ["show attempts"] }, time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } }],
  ["metric", { conceptKey: "messages", metric: { id: "messages", name: "Messages", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID" }, time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } }],
  ["metric", { conceptKey: "delivered", metric: { id: "delivered", name: "Delivered messages", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID", filters: [{ column: "Status", op: "eq", values: ["3"] }] } }],
  ["metric", { conceptKey: "rate", metric: { id: "rate", name: "Delivery rate", object: MESSAGES_VIEW, aggregation: "ratio", numerator: "delivered", denominator: "messages" } }],
  ["metric", { conceptKey: "cost", metric: { id: "cost", name: "Total cost", object: MESSAGES_VIEW, aggregation: "sum", column: "CostJod", unit: "JOD" } }],
  ["metric", { conceptKey: "tax", metric: { id: "tax", name: "Tax", object: INVOICES_VIEW, aggregation: "sum", column: "TaxAmount" }, time: { column: "InvoiceDate", storedAs: "utc", timezone: "UTC" } }],
  ["mapping", { conceptKey: "delivered", object: MESSAGES_VIEW, column: "Status", role: "code_value", value: { stored: "3", label: "Delivered", aliases: ["arrived"] } }],
  ["mapping", { conceptKey: "vw_messages_time", object: MESSAGES_VIEW, column: "CreatedAt", role: "time", time: { storedAs: "utc", timezone: "UTC" } }],
  ["mapping", { conceptKey: "churn", object: MESSAGES_VIEW, role: "measure", missing: "Nobody records who left" }],
  ["mapping", { conceptKey: "tax_paid", object: INVOICES_VIEW, role: "measure", missing: "Nothing says what was paid" }],
  ["relationship", { from: { object: LATCH_VIEW, columns: ["EventID"] }, to: { object: MESSAGES_VIEW, columns: ["MessageID"] }, cardinality: "one_to_many" }],
];

function definition(rng: Random, connectorId: string): [string, Any] {
  if (rng.chance(0.55)) {
    const [kind, body] = rng.pick(SOUND);
    return [kind, kind === "concept" ? body : { ...body, connectorId, ...(kind === "metric" && rng.chance(0.3) ? { notes: rng.pick(["a", "b"]) } : {}) }];
  }
  const kind = rng.pick(["concept", "mapping", "mapping", "metric", "metric", "metric", "relationship", "nonsense"]);
  const key = rng.pick(["completed_lift", "delivered", "messages", "tax", "attempts", "churn", "Bad Key"]);
  if (kind === "concept") return [kind, { key, name: rng.pick(["Completed lift", "Delivered", " Tax "]), ...(rng.chance(0.5) ? { description: "d" } : {}), ...(rng.chance(0.5) ? { synonyms: ["lifts", "lifts", "tax paid"] } : {}), ...(rng.chance(0.2) ? { extra: 1 } : {}) }];
  if (kind === "mapping") {
    const role = rng.pick(["measure", "dimension", "time", "entity_key", "state", "code_value"]);
    return [kind, { conceptKey: key, connectorId: rng.chance(0.95) ? connectorId : "nowhere", object: rng.pick(VIEWS), role,
      ...(rng.chance(0.8) ? { column: rng.pick(COLUMNS) } : {}), ...(rng.chance(0.15) ? { missing: "No source" } : {}),
      ...((role === "code_value" ? rng.chance(0.9) : rng.chance(0.05)) ? { value: { stored: rng.pick(["1", "3", "SMS"]), label: rng.pick(["Delivered", " Sent ", "10"]), aliases: ["a", "a"] } } : {}),
      ...((role === "time" ? rng.chance(0.8) : rng.chance(0.05)) ? { time: { storedAs: "utc", timezone: rng.pick(["UTC", "Asia/Amman"]) } } : {}) }];
  }
  if (kind === "metric") {
    const given = metric(rng);
    return [kind, { conceptKey: key, connectorId, metric: { id: "completed_lift", name: "Completed lifts", object: rng.pick([LATCH_VIEW, MESSAGES_VIEW, INVOICES_VIEW]), aggregation: "count", ...given },
      ...(rng.chance(0.3) ? { time: { column: rng.pick(["EventTime", "CreatedAt", "InvoiceDate"]), storedAs: "utc", timezone: rng.pick(["UTC", "Asia/Amman"]) } } : {}), ...(rng.chance(0.1) ? { currency: "JOD", grain: "g", notes: "n" } : {}) }];
  }
  return [kind, { connectorId, from: { object: rng.pick(VIEWS), columns: [rng.pick(COLUMNS)] }, to: { object: rng.pick(VIEWS), columns: rng.chance(0.8) ? [rng.pick(COLUMNS)] : ["State", "Site"] }, cardinality: "many_to_one" }];
}

async function fuzz(seed: number) {
  const rng = random(seed);
  let clock = START;
  const failing = { rate: 0 };
  const failure = () => rng.pick<() => Error>([
    () => new PlatformError(403, "This SQL connection is not available."), () => new PlatformError(409, "The view needs a row filter."), () => new PlatformError(422, "Not readable within one tenant."),
    () => new PlatformError(502, "The server did not answer."), () => new PlatformError(503, "Try later."), () => new PlatformError(500, "Broken."),
    () => new ModelError(502, "unavailable", "The model did not answer."), () => new ModelError(504, "timeout", "The model timed out."), () => new ModelError(422, "invalid_output", "The model answered nonsense."),
    () => new Error("socket hang up " + "x".repeat(rng.pick([0, 500]))),
  ])();
  // A model that plans, describes and reads explanations, sometimes badly.
  const model: JsonModel = async (call) => {
    if (rng.chance(0.15)) throw rng.pick([new ModelError(502, "unavailable", "down"), new ModelError(504, "timeout", "slow"), new ModelError(422, "invalid_output", "nonsense")]);
    let reply: Any = {};
    if (call.task === "clarification") reply = { calculation: rng.pick(["count", "count_distinct", "sum", "avg", "transition", "none"]), column: rng.pick(["", "CostJod", "MessageID", "Nope"]), filterColumn: rng.pick(["", "Status"]), filterValues: rng.pick([[], ["3"], ["1", "3"]]), entity: rng.pick(["", "LatchID"]), state: rng.pick(["", "State"]), from: rng.pick([[], ["0"]]), to: rng.pick([[], ["1"]]), name: rng.pick(["", "Model name"]) };
    else if (call.task === "planning" || call.task === "repair") {
      const format = call.format as Any;
      const some = (key: string) => rng.pick<string>((format.properties?.[key]?.enum as string[] | undefined) ?? [""]);
      reply = { metric: some("metric"), valueIds: [], timePreset: some("timePreset"), from: rng.pick(["", "2026-01-01", "x"]), to: rng.pick(["", "2026-01-02"]), groupBy: rng.chance(0.3) ? some("groupBy") : "", series: rng.chance(0.2) ? some("series") : "none", clarification: rng.chance(0.15) ? "Which one?" : "" };
    } else reply = { description: "A view", columns: [{ name: "Status", description: "Delivery status", codes: [] }], candidateMetrics: rng.chance(0.5) ? [{ name: "Delivered", description: "d", aggregation: "count", column: "", filterColumn: "Status", filterValues: ["3"], needsClarification: rng.pick(["", "which code?"]) }] : [] };
    let value: unknown;
    try { value = call.parse(reply); } catch (error) { throw new ModelError(422, "invalid_output", String((error as Error).message).slice(0, 200)); }
    return { value: value as never, model: "fuzz-model", attempts: 1, ...(rng.chance(0.5) ? { usage: { calls: 1 + rng.int(2), promptTokens: rng.int(900), outputTokens: rng.int(90), ms: 1 } } : {}) };
  };

  const driver = await duckDriver([latchTable(), messagesTable(), invoicesTable()]);
  const fx = semanticFixture({ driver, now: () => clock, workspaceId: `ws_fuzz${seed}`, ...(seed % 3 === 0 ? {} : { jsonModel: model }) });
  const { semantic, platform, people } = fx;
  if (seed % 3 !== 0) platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: seed % 3 === 1 ? "auto" : "ollama", timeoutMs: 30_000, ...(seed % 2 ? { timezone: "Asia/Amman" } : {}) }, people.admin);
  const connector = fx.connect();
  const principals = [people.admin, people.alice, people.bob, people.carol, people.routine, people.stranger, people.owner];

  // What is not ported fails now and then, and sometimes acts on the registry in the middle of the call: a definition
  // withdrawn between a question's check and its query, an approval while discovery reads.
  const meddle = () => {
    if (!rng.chance(0.08)) return;
    const approved = semantic.registry.approvedList({ kind: "metric" });
    if (!approved.length) return;
    const chosen = rng.pick(approved);
    try { semantic.registry.deprecate(chosen.id, people.admin, "meanwhile"); } catch { /* a metric another depends on */ }
  };
  const flaky = <T extends object>(object: T, name: keyof T, rate: number, before?: () => void, shape?: (result: Any) => Any) => {
    const real = (object[name] as (...args: Any[]) => Any).bind(object);
    const wrapped = (...args: Any[]) => {
      before?.();
      if (rng.chance(rate * failing.rate)) throw failure();
      return real(...args);
    };
    object[name] = (shape ? async (...args: Any[]) => shape(await wrapped(...args)) : real.constructor.name === "AsyncFunction" ? async (...args: Any[]) => wrapped(...args) : wrapped) as T[keyof T];
  };
  flaky(platform.sql, "run", 1.5, undefined, (result) => {
    if (!rng.chance(0.25 * failing.rate)) return result;
    const rows = rng.pick<unknown[][]>([[], [[null, null]], [[-1, 5]], [[7, 3]], [["x", "y"]], [[1.5, 2]], [[1, 2], [3, 4]], [[null]], [[0]], [["12", "13"]], [["a", "NaN"]], result.rows]);
    return { ...result, rows, truncated: rng.chance(0.3), columns: rng.chance(0.2) ? ["a", "b"] : result.columns };
  });
  const checked = platform.sql.checkCompiled.bind(platform.sql);
  platform.sql.checkCompiled = (policy, compiled) => {
    meddle();
    return rng.chance(0.3 * failing.rate) ? { ok: false, reason: rng.pick(["A column is not approved.", "x".repeat(400)]) } : checked(policy, compiled);
  };
  flaky(platform.discovery, "snapshot", 0.7);
  flaky(platform.profiler, "profile", 0.5);
  flaky(platform.profiler, "transitionEvidence", 0.5);
  flaky(platform.metadataAgent, "propose", 1);

  if (rng.chance(0.7)) semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test", "alice@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test", "carol@clinic.test"] }, fourEyes: rng.chance(0.5) }, people.admin);
  const objects = [LATCH_VIEW, MESSAGES_VIEW, INVOICES_VIEW];
  await semantic.onboarding.start({ connectorId: connector.id, objects, useModel: rng.chance(0.7), audience: { everyone: true, teams: [], people: [] } }, people.admin);

  const attempt = async (work: () => unknown) => { try { await work(); } catch { /* a refusal is an answer, recorded like any other */ } };
  const some = <T>(list: T[]): T | undefined => list.length ? rng.pick(list) : undefined;
  let bots = 0;
  const publishBot = () => {
    const sets = platform.sql.listMappingSets().filter(({ status }) => status === "approved");
    if (!sets.length) return;
    try {
      fx.bot(`b${bots}`, connector.id, sets.map(({ id }) => id), [...new Set(sets.flatMap(({ definition }) => definition.objects.map(({ name }) => name)))]);
      bots++;
    } catch { /* a catalog that cannot be published as it stands */ }
  };
  const asked: string[] = [];
  const queries: Array<{ id: string; question: string }> = [];
  const requests = () => semantic.clarifications.list();
  const definitions = () => semantic.registry.list();
  const approver = () => rng.pick([people.bob, people.bob, people.carol, people.admin, people.alice]);
  const explainer = () => rng.pick([people.carol, people.carol, people.alice, people.admin, people.bob, people.routine]);
  const ask = async () => {
    if (!bots) publishBot();
    if (!bots) return;
    const botId = `b${rng.chance(0.7) ? bots - 1 : rng.int(bots)}`;
    const principal = rng.pick([people.alice, people.bob, people.carol, people.admin, people.routine]);
    const text = rng.chance(0.6) ? rng.pick(["How many lifts on 2026-01-01?", "how many lifts yesterday", "lifts by site", "delivery rate on 2026-01-02", "delivered messages", "how many messages by channel", "total cost yesterday", "tax", "churn", "backlog per day", "completed lifts", "show attempts", "sms messages", "rate", "delete lifts", question(rng)]) : question(rng);
    await attempt(async () => {
      const grants = platform.authorizer.grantsFor(principal, botId);
      if (!grants) return;
      const given = await semantic.ask({ principal, botId, grants, question: rng.chance(0.03) ? rng.pick(["", "  "]) : text, conversationKey: rng.pick(["c1", "c2"]) });
      if (given.runId) asked.push(given.runId);
      if (given.provenance?.queryId) queries.push({ id: given.provenance.queryId, question: text });
    });
  };

  for (let step = 0; step < STEPS; step++) {
    clock += rng.chance(0.03) ? rng.pick([8, 31, 91, 200]) * DAY : rng.int(60_000);
    failing.rate = rng.chance(0.4) ? rng.pick([0.2, 0.6]) : 0;
    await attempt(async () => {
      switch (rng.int(38)) {
        case 0: case 1: case 2: case 3: case 4: case 30: case 31: case 32: await ask(); break;
        case 5: case 6: case 7: case 8: case 33: case 34: {
          const request = some(semantic.clarifications.list({ status: rng.chance(0.85) ? ["open", "answered", "pending_approval", "conflict"] : ["resolved", "skipped", "cancelled", "expired"] }));
          if (request) await semantic.answer(request.id, rng.chance(0.03) ? { kind: "nope" } : answer(rng), rng.chance(0.6) ? people.carol : explainer());
          break;
        }
        case 35: {
          // A time column or a code's meaning, answered as asked and approved at once: what catalogs are made of.
          const request = some(semantic.clarifications.list({ status: "open" }).filter(({ ambiguityType }) => ambiguityType !== "unknown_term"));
          if (!request) break;
          const given: Any = request.ambiguityType === "time_basis" ? { kind: "option", optionId: request.options[0]?.id, time: { column: request.options[0]?.id, storedAs: "utc", timezone: "UTC" } }
            : request.ambiguityType === "coded_values" ? { kind: "definition", values: Object.fromEntries((request.context.values ?? []).map(({ value }) => [value, rng.pick(["Queued", "Sent", "Delivered"])])) }
              : { kind: "option", optionId: request.options[0]?.id ?? "row", text: rng.pick(EXPLANATIONS) };
          await semantic.answer(request.id, given, rng.pick([people.carol, people.admin]));
          if (rng.chance(0.8)) await semantic.decideClarification(request.id, true, rng.pick([people.bob, people.admin]));
          break;
        }
        case 36: case 37: {
          const pending = some(semantic.registry.list({ status: ["pending_approval", "proposed"] }));
          if (pending) await semantic.decideDefinition(pending.id, pending.version, rng.chance(0.85), rng.pick([people.bob, people.bob, people.admin]));
          break;
        }
        case 9: case 10: {
          const request = some(semantic.clarifications.list({ status: "pending_approval" })) ?? some(requests());
          if (request) await semantic.decideClarification(request.id, rng.chance(0.8), approver(), rng.pick(["", "ok", "c".repeat(1200)]));
          break;
        }
        case 11: {
          const request = some(semantic.clarifications.list({ status: "conflict" })) ?? some(requests());
          if (request) await semantic.resolveConflict(request.id, some(request.answers)?.id ?? "ans_nothing", approver());
          break;
        }
        case 12: { const request = some(requests()); if (request) await semantic.cancelClarification(request.id, explainer()); break; }
        case 13: case 14: {
          const [kind, body] = definition(rng, connector.id);
          semantic.propose(kind as never, body, explainer(), { ...(rng.chance(0.6) ? { submit: true } : {}), ...(rng.chance(0.1) ? { mappingSetId: some(platform.sql.listMappingSets())?.id ?? "ms_nothing" } : {}) });
          break;
        }
        case 15: {
          const found = some(definitions());
          if (!found) break;
          if (rng.chance(0.5)) await semantic.decideDefinition(found.id, rng.chance(0.9) ? found.version : found.version - 1, rng.chance(0.8), approver(), "c");
          else semantic.registry.submit(rng.chance(0.95) ? found.id : "def_nothing", explainer());
          break;
        }
        case 16: {
          const found = some(definitions());
          if (!found) break;
          if (rng.chance(0.4)) semantic.registry.deprecate(found.id, approver(), "no longer");
          else if (rng.chance(0.5)) { const stale = some(semantic.registry.list({ status: "stale", latest: false })); semantic.registry.revalidate((stale ?? found).id, approver()); }
          else { semantic.registry.get(found.id); semantic.registry.get(found.id, 1); semantic.registry.get(found.id, 9); semantic.registry.approved(found.id); semantic.registry.versions(found.id); semantic.registry.history(found.id); semantic.definition(found.id, rng.pick(principals)); }
          break;
        }
        case 17: {
          // The structure changes: a column is retyped, dropped or added, or a view goes, and the schema is read again.
          const change = rng.int(4);
          const latch = latchTable();
          if (change === 0) await driver.setTable({ ...latch, columns: latch.columns.map((column) => column.name === "State" ? { ...column, type: "smallint" } : column) });
          else if (change === 1) await driver.setTable({ ...latch, columns: latch.columns.filter(({ name }) => name !== "Site"), rows: latch.rows.map((row) => row.slice(0, 4)) });
          else if (change === 2) await driver.dropTable(INVOICES_VIEW);
          else { await driver.setTable(latch); await driver.setTable(invoicesTable()); }
          await platform.discovery.snapshot(connector.id, people.admin);
          break;
        }
        case 18: {
          const chosen = objects.filter(() => rng.chance(0.5)).concat(rng.chance(0.15) ? ["dbo.vw_Nothing"] : []);
          const set = rng.chance(0.15) ? some(platform.sql.listMappingSets())?.id : undefined;
          await semantic.onboarding.start({ connectorId: rng.chance(0.95) ? connector.id : "nowhere", objects: chosen.length ? chosen : [LATCH_VIEW, " dbo.vw_Messages ", LATCH_VIEW], useModel: rng.chance(0.6),
            ...(rng.chance(0.3) ? { idempotencyKey: rng.pick(["k1", "k2"]) } : {}), ...(set ? { mappingSetId: set } : {}), ...(rng.chance(0.3) ? { audience: { everyone: rng.chance(0.5), teams: [], people: [] }, catalogName: "Named" } : {}) }, rng.pick([people.admin, people.admin, people.alice]));
          break;
        }
        case 19: {
          const run = some(semantic.runs.list({ kind: "onboarding" }));
          const choice = rng.int(5);
          const id = run && rng.chance(0.95) ? run.id : "onb_nothing";
          if (choice === 0) await semantic.onboarding.cancel(id, people.admin);
          else if (choice === 1) await semantic.onboarding.advance(id);
          else if (choice === 2) await Promise.allSettled([semantic.onboarding.advance(id), semantic.onboarding.advance(id)]);
          else await semantic.onboarding.retry(some(semantic.runs.list({ kind: "onboarding" }).filter(({ status }) => status === "failed"))?.id ?? id, people.admin);
          break;
        }
        case 20: case 21: {
          const run = some(semantic.runs.list({ kind: "analytics" }).filter(({ status }) => rng.chance(0.2) || status === "needs_clarification" || status === "pending_approval"));
          if (!run) break;
          const owner = semantic.runs.actorOf(run.id)!;
          const principal = rng.chance(0.85) ? owner : rng.pick(principals);
          const grants = (botId: string) => rng.chance(0.1) ? null : platform.authorizer.grantsFor(owner, botId);
          if (rng.chance(0.2)) await Promise.allSettled([semantic.resumeAsk(run.id, principal, grants), semantic.resumeAsk(run.id, principal, grants)]);
          else await semantic.resumeAsk(run.id, principal, grants);
          break;
        }
        case 22: { await semantic.resolve(question(rng), rng.pick(principals)); break; }
        case 23: {
          const given = some(queries);
          if (given) semantic.feedback({ queryId: given.id, question: given.question, verdict: rng.pick(["correct", "incorrect"]) }, rng.pick(principals));
          const examples = semantic.index.examples();
          const example = some(examples);
          semantic.index.exampleFor(example && rng.chance(0.7) ? example.question : question(rng), platform.sql.listMappingSets().map((set) => ({ mappingSetId: set.id, metricIds: (set.definition.metrics ?? []).map(({ id }) => id) })));
          if (example && rng.chance(0.3)) semantic.index.reviewExample(rng.chance(0.9) ? example.id : "ex_nothing", rng.pick(["correct", "incorrect"]), people.carol, rng.chance(0.6));
          break;
        }
        case 24: {
          const text = Array.from({ length: 1 + rng.int(5) }, () => rng.pick(EXPLANATIONS) + " " + "word ".repeat(rng.pick([0, 3, 200, 500]))).join(rng.pick(["\n\n", "\n \n", "\n", " "]));
          semantic.addDocument({ title: rng.pick(["Dictionary", "𝔘".repeat(70)]), text, source: rng.pick(["a.docx", "b"]), version: rng.pick(["1", "2", "v".repeat(60)]) }, explainer());
          break;
        }
        case 25: {
          await semantic.index.search(rng.chance(0.5) ? question(rng) : rng.pick(EXPLANATIONS), { ...(rng.chance(0.4) ? { kinds: [rng.pick(["metric", "concept", "value", "example", "clarification", "document"] as const)] } : {}), ...(rng.chance(0.4) ? { limit: rng.pick([1, 3, 20]) } : {}) });
          break;
        }
        case 26: {
          const choice = rng.int(5);
          if (choice === 0) semantic.index.rebuild();
          else if (choice === 1) await semantic.indexAction(rng.pick(["sync", "retry", "repair"]), people.admin);
          else if (choice === 2) await semantic.indexAction("reindex", people.admin);
          else if (choice === 3) { semantic.index.jobs(); semantic.index.status(); semantic.index.retryFailed(); await semantic.index.repair(); }
          else semantic.overview(rng.pick(principals));
          break;
        }
        case 27: await semantic.sweep(); break;
        case 28: {
          const sets = platform.sql.listMappingSets();
          const draft = some(sets.filter(({ status }) => status === "draft"));
          if (draft && rng.chance(0.6)) platform.sql.approveMappingSet(draft.id, people.admin);
          else if (sets.length && rng.chance(0.5)) { const set = rng.pick(sets); platform.sql.saveMappingSet({ connectorId: set.connectorId, name: set.name, audience: set.audience, definition: set.definition }, people.admin, set.id); }
          publishBot();
          break;
        }
        default: {
          semantic.registry.counts();
          semantic.registry.conceptFor(rng.pick(["lift", "Lifts", " Completed lift ", "tax paid", "delivered", "İstanbul", ""]));
          semantic.registry.approvedList(rng.chance(0.5) ? { kind: "metric" } : {});
          semantic.registry.list({ ...(rng.chance(0.5) ? { object: rng.pick(VIEWS) } : {}), ...(rng.chance(0.5) ? { status: rng.pick(["proposed", "approved", "blocked"] as const) } : {}), ...(rng.chance(0.3) ? { connectorId: connector.id } : {}) });
          semantic.registry.targetFor(connector.id, rng.pick(VIEWS));
          semantic.onboarding.proposals(rng.chance(0.5) ? { connectorId: connector.id, ...(rng.chance(0.5) ? { object: rng.pick(VIEWS) } : {}) } : {});
          semantic.runs.get(some(asked) ?? "ask_nothing");
          const grants = bots ? platform.authorizer.grantsFor(people.alice, `b${bots - 1}`) : null;
          const catalog = grants ? some(platform.analytics.catalogsFor(grants)) : undefined;
          if (catalog) semantic.readiness.check(catalog, rng.pick([...(catalog.definition.metrics ?? []).map(({ id }) => id), "nothing"]), rng.chance(0.5));
        }
      }
    });
  }
}

it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))("fuzz %i", async (seed) => { await fuzz(seed); }, 120_000);

const ADMIN_ONLY = { everyone: false, teams: [], people: [] };
const EVERYONE = { everyone: true, teams: [], people: [] };
const TENANT_VIEW = "dbo.vw_Tenants";
const tenantTable = () => ({ name: TENANT_VIEW, columns: [{ name: "TenantId", type: "int" }, { name: "Amount", type: "int" }], rows: [[1, 2]] });

/** A plant with a data owner, over the synthetic views, whose model plans nothing. `plan` stands in for the planner. */
async function plant(name: string, plan?: NonNullable<Parameters<typeof semanticFixture>[0]["plan"]>) {
  const driver = await duckDriver([latchTable(), messagesTable(), invoicesTable(), tenantTable()]);
  let clock = START;
  const model: JsonModel = async (call) => { throw new ModelError(502, "unavailable", `no model for ${call.task}`); };
  const fx = semanticFixture({ driver, now: () => (clock += 1000), workspaceId: `ws_fuzz_${name}`, jsonModel: model, ...(plan ? { plan } : {}) });
  const { semantic, platform, people } = fx;
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: "auto", timeoutMs: 30_000 }, people.admin);
  const connector = fx.connect();
  semantic.roles.save({ stewards: { everyone: false, teams: [], people: ["carol@clinic.test"] }, approvers: { everyone: false, teams: [], people: ["bob@clinic.test"] }, fourEyes: false }, people.admin);
  await platform.discovery.snapshot(connector.id, people.admin);
  const attempt = async (work: () => unknown) => { try { await work(); } catch { /* recorded */ } };
  const propose = (kind: string, body: Any) => semantic.propose(kind as never, kind === "concept" ? body : { connectorId: connector.id, ...body }, people.carol, { submit: true });
  const approve = async (kind: string, body: Any) => { const made = propose(kind, body); await semantic.decideDefinition(made.id, made.version, true, people.bob); return made.id; };
  const messages = (metric: Any) => ({ conceptKey: metric.id, metric: { object: MESSAGES_VIEW, ...metric }, time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } });
  const catalog = (title: string, metrics: Any[], approved = true) => {
    const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: title, audience: EVERYONE, definition: {
      domain: "Messaging", entities: [], relationships: [], definitions: [], statusMappings: [], templates: [], metrics,
      objects: [{ name: MESSAGES_VIEW, description: "", time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" },
        columns: ["MessageID", "Status", "CreatedAt", "Channel", "CostJod"].map((column) => ({ name: column, description: "" })) }],
    } }, people.admin);
    return approved ? platform.sql.approveMappingSet(draft.id, people.admin) : draft;
  };
  return { fx, driver, semantic, platform, people, connector, attempt, propose, approve, messages, catalog };
}

it("scripted: publishing into catalogs", async () => {
  const { semantic, platform, people, connector, attempt, propose, approve, messages, fx } = await plant("catalogs");
  // A new catalog with nobody named to read it, then a rate over its parts, and a part withdrawn under the rate.
  await approve("metric", messages({ id: "messages", name: "Messages", aggregation: "count_distinct", column: "MessageID" }));
  const delivered = await approve("metric", messages({ id: "delivered", name: "Delivered", aggregation: "count", filters: [{ column: "Status", op: "eq", values: ["3"] }] }));
  await approve("metric", messages({ id: "rate", name: "Delivery rate", aggregation: "ratio", numerator: "delivered", denominator: "messages" }));
  await attempt(() => semantic.registry.deprecate(delivered, people.bob, "under a rate"));
  // A catalog still being drafted takes the change into its draft.
  const draft = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Invoices", audience: ADMIN_ONLY, definition: { domain: "", entities: [], relationships: [], definitions: [], statusMappings: [], templates: [],
    objects: [{ name: INVOICES_VIEW, description: "", columns: [{ name: "InvoiceID", description: "" }] }] } }, people.admin);
  await attempt(() => approve("metric", { conceptKey: "tax", metric: { id: "tax", name: "Tax", object: INVOICES_VIEW, aggregation: "sum", column: "TaxAmount" } }));
  semantic.registry.list();
  void draft;
  // Two catalogs holding one view: neither is taken without being named.
  platform.sql.saveMappingSet({ connectorId: connector.id, name: "Invoices again", audience: EVERYONE, definition: platform.sql.mappingSet(draft.id)!.definition }, people.admin);
  await attempt(() => approve("metric", { conceptKey: "tax2", metric: { id: "tax_two", name: "Tax two", object: INVOICES_VIEW, aggregation: "sum", column: "TotalAmount" } }));
  // A view with a tenant column and no catalog; a catalog that cannot be saved.
  await attempt(() => approve("metric", { conceptKey: "amount", metric: { id: "amount", name: "Amount", object: TENANT_VIEW, aggregation: "sum", column: "Amount" } }));
  const waiting = propose("metric", messages({ id: "attempts", name: "Attempts", aggregation: "count" }));
  const save = platform.sql.saveMappingSet.bind(platform.sql);
  platform.sql.saveMappingSet = () => { throw new PlatformError(500, "The catalog could not be saved."); };
  await attempt(() => semantic.decideDefinition(waiting.id, waiting.version, true, people.bob));
  platform.sql.saveMappingSet = save;
  semantic.registry.history(waiting.id);
  await attempt(() => semantic.decideDefinition(waiting.id, waiting.version, true, people.bob));
  // An older version left waiting beside a newer one, which only a hand at the database can make.
  const cost = await approve("metric", messages({ id: "cost", name: "Cost", aggregation: "sum", column: "CostJod" }));
  propose("metric", messages({ id: "cost", name: "Total cost", aggregation: "sum", column: "CostJod" }));
  fx.platform.db.run("UPDATE semantic_definitions SET status = 'pending_approval' WHERE workspace_id = :ws AND id = ? AND version = 1", cost);
  await attempt(() => semantic.registry.decide(cost, 1, true, people.bob, ""));
  fx.platform.db.run("UPDATE semantic_definitions SET status = 'approved' WHERE workspace_id = :ws AND id = ? AND version = 1", cost);
  // Stale, then replaced by a newer approved version: the old one cannot be confirmed beside it.
  const snapshot = platform.discovery.latest(connector.id)!;
  semantic.schemaChanged(connector.id, { ...snapshot, objects: snapshot.objects.map((object) => ({ ...object, columns: object.columns.map((column) => column.name === "CostJod" ? { ...column, type: "money" } : column) })) }, people.admin);
  await attempt(() => approve("metric", messages({ id: "cost", name: "Cost again", aggregation: "sum", column: "CostJod" })));
  await attempt(() => semantic.registry.revalidate(cost, people.bob, "again"));
  semantic.registry.versions(cost);
  semantic.registry.counts();
});

it("scripted: what a search finds and an example settles", async () => {
  const { semantic, people, attempt, approve, messages, fx } = await plant("index");
  const messagesId = await approve("metric", messages({ id: "messages", name: "Messages", aggregation: "count_distinct", column: "MessageID" }));
  await approve("metric", messages({ id: "attempts", name: "Attempts", aggregation: "count" }));
  await approve("concept", { key: "gross_margin", name: "Gross margin", description: "what is left" });
  const catalogs = fx.platform.sql.listMappingSets().map((set) => ({ mappingSetId: set.id, metricIds: (set.definition.metrics ?? []).map(({ id }) => id) }));
  const set = catalogs[0]!.mappingSetId;
  const plan = (metric: string) => ({ mappingSetId: set, metric, filters: [], time: { preset: "all_time" as const } });
  semantic.index.recordExample({ question: "usual volume", plan: plan("messages"), status: "verified" }, people.carol);
  semantic.index.exampleFor("volume usual", catalogs);
  semantic.index.recordExample({ question: "usual volume", plan: plan("attempts"), status: "verified" }, people.carol);
  semantic.index.exampleFor("volume usual", catalogs);
  await semantic.index.search("usual volumes today");
  semantic.index.staleExamples(set, "attempts");
  await semantic.index.search("volume");
  // An entry pointing at an older version, and one at a record that is gone.
  const row = fx.platform.db.get<{ ref_json: string }>("SELECT ref_json FROM semantic_index WHERE workspace_id = :ws AND doc_id = ?", `def:${messagesId}`)!;
  fx.platform.db.run("UPDATE semantic_index SET ref_json = ? WHERE workspace_id = :ws AND doc_id = ?", JSON.stringify({ ...JSON.parse(row.ref_json), version: 7 }), `def:${messagesId}`);
  await semantic.index.search("messages");
  fx.platform.db.run("UPDATE semantic_index SET ref_json = ? WHERE workspace_id = :ws AND doc_id = ?", JSON.stringify({ definitionId: "met_gone", version: 1 }), `def:${messagesId}`);
  await semantic.index.search("messages");
  await semantic.index.search("messages");
  await attempt(() => semantic.addDocument({ title: `Notes ${HELD}`, text: `The code is ${HELD}.\n\n${"w".repeat(795)} ${HELD} end`, source: "n", version: "1" }, people.carol));
  await semantic.index.search(`${HELD} code`);
});

it("scripted: questions that stop, fail and change under way", async () => {
  const { semantic, platform, people, connector, attempt, propose, approve, catalog, fx } = await plant("asks");
  const metrics: Any[] = [
    { id: "messages", name: "Messages", description: "", object: MESSAGES_VIEW, aggregation: "count" },
    { id: "delivered", name: "Delivered", description: "", object: MESSAGES_VIEW, aggregation: "count", filters: [{ column: "Status", op: "eq", values: ["3"] }] },
    { id: "delivery_rate", name: "Delivery rate", description: "", object: MESSAGES_VIEW, aggregation: "ratio", numerator: "delivered", denominator: "messages" },
    ...Array.from({ length: 9 }, (_, n) => ({ id: `traffic_${n}`, name: `Traffic number ${n} volume`, description: "volume of traffic", object: MESSAGES_VIEW, aggregation: "count" })),
  ];
  const made = catalog("Messaging", metrics);
  await approve("concept", { key: "gross_margin", name: "Gross margin", description: "what is left" });
  await approve("concept", { key: "churn", name: "Churn", description: "who left" });
  propose("mapping", { conceptKey: "churn", object: MESSAGES_VIEW, role: "measure", missing: "Nobody records who left" });
  fx.bot("messages", connector.id, [made.id], [MESSAGES_VIEW]);
  const grants = () => platform.authorizer.grantsFor(people.alice, "messages")!;
  let turn = 0;
  const ask = (question: string, change: (given: Any) => Any = (given) => given) => attempt(() => semantic.ask({ principal: people.alice, botId: "messages", grants: change(grants()), question, conversationKey: `t${++turn}` }));
  const run = platform.sql.run.bind(platform.sql);
  const answering = async (question: string, answered: (result: Any) => Any) => {
    platform.sql.run = async (...args: Parameters<typeof run>) => answered(await run(...args));
    await ask(question);
    platform.sql.run = run;
  };
  await ask("delivery rate");
  await answering("delivery rate", (result) => ({ ...result, rows: [[10, 9]] }));
  await answering("messages", (result) => ({ ...result, rows: [[-1]] }));
  await answering("messages", (result) => ({ ...result, rows: [[1.5]] }));
  await answering("messages by channel", (result) => ({ ...result, truncated: true }));
  await answering("messages", () => { throw new PlatformError(500, "The server broke."); });
  await answering("messages", () => { throw new PlatformError(403, "Not yours."); });
  const checked = platform.sql.checkCompiled.bind(platform.sql);
  const during = async (question: string, act: () => unknown) => {
    platform.sql.checkCompiled = (policy, compiled) => { const result = act() as Any; return result ?? checked(policy, compiled); };
    await ask(question);
    platform.sql.checkCompiled = checked;
  };
  await during("messages", () => ({ ok: false, reason: `A column is not approved: ${HELD}.` }));
  await during("messages", () => { throw new Error("the guard broke"); });
  await during("delivered", () => {
    const set = platform.sql.mappingSet(made.id)!;
    platform.sql.saveMappingSet({ connectorId: set.connectorId, name: set.name, audience: set.audience, definition: { ...set.definition, metrics: set.definition.metrics!.map((metric) => metric.id === "delivered" ? { ...metric, name: "Delivered now" } : metric) } }, people.admin, set.id);
    platform.sql.approveMappingSet(set.id, people.admin);
    return null;
  });
  // A defined word left unused beside several unknown ones matches it only weakly.
  await ask("messages margin zebra quartz nimbus walrus");
  await ask("messages margin");
  await ask("messages churn");
  await ask("volume");
  await ask("how much traffic volume");
  semantic.index.recordExample({ question: "churn", plan: { mappingSetId: made.id, metric: "messages", filters: [], time: { preset: "all_time" } }, status: "verified" }, people.carol);
  await ask("churn");
  await ask("churn zebra");
  await ask("flux capacitor", (given) => ({ ...given, sql: { ...given.sql, allowedObjects: Array.from({ length: 25 }, (_, n) => `dbo.vw_${n}`) } }));
  await ask(`${"messages ".repeat(110)}${HELD} yesterday`);
  await ask(`${"m".repeat(990)} ${HELD}`);
  await ask(`what is a ${HELD}${HELD}`);
  // A governed metric made stale between the check and the query, the catalog still carrying it as it was.
  await approve("metric", { conceptKey: "attempts", metric: { id: "attempts", name: "Attempts", object: MESSAGES_VIEW, aggregation: "count_distinct", column: "MessageID" } });
  fx.bot("messages", connector.id, platform.sql.listMappingSets().filter(({ status }) => status === "approved").map(({ id }) => id), [MESSAGES_VIEW]);
  await during("attempts", () => {
    const snapshot = platform.discovery.latest(connector.id)!;
    semantic.registry.markStale(connector.id, { ...snapshot, objects: snapshot.objects.map((object) => ({ ...object, columns: object.columns.map((column) => column.name === "MessageID" ? { ...column, type: "uniqueidentifier" } : column) })) }, people.admin);
    return null;
  });
});

it("scripted: onboarding that is refused, blocked and moved twice", async () => {
  const { semantic, platform, people, connector, attempt } = await plant("onboarding");
  const snapshot = platform.discovery.snapshot.bind(platform.discovery);
  platform.discovery.snapshot = async () => { throw new PlatformError(403, "Not allowed to read the schema."); };
  await attempt(() => semantic.onboarding.start({ connectorId: connector.id, objects: [MESSAGES_VIEW], useModel: false }, people.admin));
  platform.discovery.snapshot = snapshot;
  const profile = platform.profiler.profile.bind(platform.profiler);
  platform.profiler.profile = async (...args: Parameters<typeof profile>) => { if (args[1] === INVOICES_VIEW) throw new PlatformError(422, "Not readable within one tenant."); return profile(...args); };
  const run = await semantic.onboarding.start({ connectorId: connector.id, objects: [INVOICES_VIEW, MESSAGES_VIEW], useModel: false }, people.admin);
  platform.profiler.profile = profile;
  // Every question answered and approved without moving the run, then moved twice at once.
  for (const request of semantic.clarifications.list({ status: "open" })) await attempt(() => semantic.clarifications.cancel(request.id, people.carol));
  await Promise.allSettled([semantic.onboarding.advance(run.id), semantic.onboarding.advance(run.id)]);
  await attempt(() => semantic.onboarding.retry(run.id, people.admin));
  semantic.runs.get(run.id);
});

it("scripted: what is offered when nothing is planned", async () => {
  const { semantic, platform, people, connector, attempt, approve, fx } = await plant("offers", async () => ({ status: "unsupported", reason: "Nothing here is planned." }));
  platform.analyticsSettings.save({ ollamaUrl: "http://127.0.0.1:11434", model: "fake-7b", planner: "deterministic", timeoutMs: 30_000 }, people.admin);
  semantic.registry.setCatalogDefaults(connector.id, { audience: EVERYONE }, people.admin);
  // More metrics sharing a word than are offered, and two examples of one wording that disagree.
  for (let n = 0; n < 8; n++) await approve("metric", { conceptKey: `widget_${n}`, metric: { id: `widget_${n}`, name: `Widget ${n}`, description: "gizmo throughput", object: MESSAGES_VIEW, aggregation: "count" }, time: { column: "CreatedAt", storedAs: "utc", timezone: "UTC" } });
  const sets = platform.sql.listMappingSets();
  fx.bot("messages", connector.id, sets.map(({ id }) => id), [MESSAGES_VIEW]);
  let turn = 0;
  const ask = (question: string) => attempt(() => semantic.ask({ principal: people.alice, botId: "messages", grants: platform.authorizer.grantsFor(people.alice, "messages")!, question, conversationKey: `t${++turn}` }));
  await ask("gizmo throughput");
  const set = sets[0]!.id;
  for (const metric of ["widget_0", "widget_1"]) semantic.index.recordExample({ question: "peculiar doohickey", plan: { mappingSetId: set, metric, filters: [], time: { preset: "all_time" } }, status: "verified" }, people.carol);
  await ask("peculiar doohickey");
  await ask("a doohickey");
});

it("scripted: a held value in what the model planned and callers hand in", async () => {
  const plan = { mappingSetId: "ms_unlisted", metric: "messages", filters: [], time: { preset: "all_time" as const } };
  const { semantic, platform, people, connector, attempt, catalog, fx } = await plant("held", async () => ({ status: "planned", plan, planner: "ollama" }));
  const metric: Any = { id: "messages", name: "Messages", description: "", object: MESSAGES_VIEW, aggregation: "count" };
  const made = catalog("Messaging", [metric]);
  fx.bot("messages", connector.id, [made.id], [MESSAGES_VIEW]);
  // A catalog under a connection nothing was read from, whose metric reads a column it does not approve: the compiler's
  // refusal repeats the name, and goes back to the planner.
  const listed = platform.analytics.catalogsFor.bind(platform.analytics);
  platform.analytics.catalogsFor = (grants) => listed(grants).map((one) => ({ ...one, mappingSetId: plan.mappingSetId,
    definition: { ...one.definition, metrics: [{ ...metric, aggregation: "count_distinct", column: HELD }] } }));
  await attempt(() => semantic.ask({ principal: people.alice, botId: "messages", grants: platform.authorizer.grantsFor(people.alice, "messages")!, question: "how many messages", conversationKey: "t1" }));
  // What a caller outside the graph hands in as it was typed.
  semantic.index.recordExample({ question: `peculiar ${HELD} volume`, plan, status: "candidate" }, people.carol);
  await attempt(() => semantic.addDocument({ title: "Notes", text: "Plain words.", source: "held", version: `v-${HELD}` }, people.carol));
  semantic.clarifications.open({ subject: "doohickey", ambiguityType: "unknown_term", question: "What is a doohickey?", why: "asked", askedQuestion: `what is a ${HELD} doohickey` }, people.carol);
});
