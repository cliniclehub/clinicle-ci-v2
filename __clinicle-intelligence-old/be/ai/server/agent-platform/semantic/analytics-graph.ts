// Workflow B: a question, as a LangGraph state machine.
//
//   resolve_intent → retrieve_semantic_memory → check_metric_readiness → route
//     ready:      build_typed_query_plan → generate_sql → validate_sql → execute_read_only → validate_result → respond
//     ambiguous:  generate_clarification → await_clarification (interrupt) → validate_response → resolve_intent
//     no source:  block_with_explanation
//     bad plan:   repair (bounded) → resolve_intent
//
// The graph orchestrates; it decides nothing a rule does not decide. Planning, compiling, guarding and wording are the
// existing engine's functions; the readiness gate and the registry say what may run. The workflow's state holds ids,
// statuses and the question only: query rows never enter it, so they are never checkpointed. A question that ends is
// forgotten by the checkpointer at once; one that waits for a person keeps its last checkpoint until it is resumed or
// expires.
import { Annotation, Command, END, START, StateGraph, interrupt, isGraphInterrupt } from "@langchain/langgraph";

import type { AnalyticsAnswer, AnalyticsPlan } from "../../../shared/agent-platform.ts";
import { HELD_SECRET_MASK, scrubHeldSecrets } from "../../../shared/redact.ts";
import { heldWords, scrubTyped } from "../held-spellings.ts";
import type { BusinessConcept, ColumnMapping, MetricDefinition, QueryPlanView, RunOutcome } from "../../../shared/semantic.ts";
import type { Analytics } from "../analytics/answers.ts";
import { metricOf, objectOf } from "../analytics/catalog.ts";
import { compilePlan, type CompiledPlan } from "../analytics/compiler.ts";
import { languageOf, messages } from "../analytics/language.ts";
import { ModelError, type JsonModel, type ModelUsage } from "../analytics/ollama.ts";
import { isChangeRequest, planQuestion, validatePlan, type PlanHint, type PlanOutcome } from "../analytics/planner.ts";
import { contentStems, normalize, resolve, type Catalog } from "../analytics/resolver.ts";
import { serverTimeZone } from "../analytics/time.ts";
import type { Audit } from "../audit.ts";
import type { Grants } from "../authorization.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import type { SqlConnectors } from "../sql-connectors.ts";
import { createHash } from "node:crypto";
import type { PlatformCheckpointSaver } from "./checkpointer.ts";
import type { Clarifications } from "./clarifications.ts";
import type { ReadinessGate } from "./readiness.ts";
import type { SemanticRegistry } from "./registry.ts";
import type { KnowledgeIndex } from "./retrieval.ts";
import { ANALYTICS_WAIT_DAYS, type RunStore } from "./runs.ts";

/** A plan may be sent back to the planner this many times after the server refuses it. */
export const MAX_REPAIRS = 2;

/** What a planner may add to its outcome: words it read as approved values (the catalog search index does). */
type Read = { said: string; as: string; column: string; score: number };
type Planner = (context: Parameters<typeof planQuestion>[0]) => Promise<PlanOutcome & { interpreted?: Read[] }>;

interface PlanState {
  status: "planned" | "clarify" | "unsupported" | "failed";
  plan?: AnalyticsPlan;
  planner?: string;
  ignored?: string[];
  model?: string;
  promptVersion?: string;
  question?: string;
  options?: string[];
  reason?: string;
  category?: string;
  interpreted?: Read[];
}
interface MemoryState {
  hint?: PlanHint;
  suggestions?: string[];
  understood?: { name: string; description: string; missing?: string };
  /** Something the question is also about that the planned metric does not cover. */
  concern?: string;
  unknown?: string[];
  clarificationId?: string;
  reused?: boolean;
}
interface GateState { ready: boolean; outcome?: "blocked" | "pending_approval"; reason?: string; definitionId?: string | null; definitionVersion?: number | null }
interface FinalState { outcome: RunOutcome; status: AnalyticsAnswer["status"]; text: string; question?: string; options?: string[]; clarificationId?: string }

const last = <T>(initial: () => T) => Annotation<T>({ reducer: (_previous, next) => next, default: initial });
const State = Annotation.Root({
  runId: last(() => ""), question: last(() => ""), botId: last(() => ""), conversationKey: last(() => ""),
  plan: last<PlanState | null>(() => null), memory: last<MemoryState>(() => ({})), gate: last<GateState | null>(() => null),
  route: last(() => ""), repairs: last(() => 0), feedback: last<string[]>(() => []), hinted: last(() => false), inferring: last(() => false),
  clarificationId: last<string | null>(() => null), waits: last(() => 0), final: last<FinalState | null>(() => null),
});
type GraphState = typeof State.State;

/** What a run needs that must not be checkpointed: the person, their grants, and the rows on their way to an answer. */
interface Scratch {
  principal: Principal;
  grants: Grants;
  catalogs: Catalog[];
  started: number;
  usage: ModelUsage;
  compiled?: CompiledPlan;
  result?: Awaited<ReturnType<SqlConnectors["run"]>>;
  queryPlan?: QueryPlanView;
  caveats: string[];
  answer?: AnalyticsAnswer;
}

export type AnalyticsGraph = ReturnType<typeof createAnalyticsGraph>;

/** A name the organization's knowledge holds, as an answer says it: the answer reaches a bot's model, and a data-team
 * question, or a concept named from one, may write lower-cased a value held since. */
const named = (text: string) => heldWords()(text) ? HELD_SECRET_MASK : text;

export function createAnalyticsGraph(deps: {
  audit: Audit; sql: SqlConnectors; analytics: Analytics; registry: SemanticRegistry; readiness: ReadinessGate; clarifications: Clarifications; index: KnowledgeIndex;
  runs: RunStore; checkpointer: PlatformCheckpointSaver; plan?: Planner; now?: () => number;
  /** Whether this person may also explain data: such a person's confirmation makes an example verified. */
  mayExplain: (principal: Principal) => boolean;
}) {
  const { audit, sql, analytics, registry, readiness, clarifications, index, runs } = deps;
  const now = deps.now ?? Date.now;
  // The engine's own planning entry point, so a question planned here goes through everything the engine plans with
  // (the catalog search index included); `hint` and `feedback` ride along to the planner underneath.
  const planner: Planner = deps.plan ?? ((context) => (analytics.plan as unknown as Planner | undefined)?.(context) ?? planQuestion(context));
  const scratch = new Map<string, Scratch>();
  const held = (state: GraphState) => {
    const found = scratch.get(state.runId);
    if (!found) throw new PlatformError(409, "This question's run is no longer in memory. Resume it to continue.");
    return found;
  };
  const say = (state: GraphState) => messages(languageOf(state.question));
  const timed = <Update>(name: string, fn: (state: GraphState) => Promise<Update> | Update) => async (state: GraphState): Promise<Update> => {
    const started = performance.now();
    const before = scratch.get(state.runId)?.usage;
    const calls = before?.calls ?? 0; const prompt = before?.promptTokens ?? 0; const output = before?.outputTokens ?? 0;
    try {
      return await fn(state);
    } finally {
      const after = scratch.get(state.runId)?.usage;
      runs.measure(state.runId, name, performance.now() - started, after && after.calls > calls
        ? { calls: after.calls - calls, promptTokens: after.promptTokens - prompt, outputTokens: after.outputTokens - output } : undefined);
    }
  };
  /** The run's model, with what it costs added to the run. */
  const metered = (run: Scratch): JsonModel | null => {
    const model = analytics.model();
    if (!model) return null;
    return async (call) => {
      const answer = await model(call);
      run.usage.calls += answer.usage?.calls ?? answer.attempts;
      run.usage.promptTokens += answer.usage?.promptTokens ?? 0;
      run.usage.outputTokens += answer.usage?.outputTokens ?? 0;
      return answer;
    };
  };
  const granted = (catalogs: readonly Catalog[]) => catalogs.map(({ mappingSetId, definition }) => ({ mappingSetId, metricIds: (definition.metrics ?? []).map(({ id }) => id) }));

  async function resolveIntent(state: GraphState): Promise<Partial<GraphState>> {
    const run = held(state);
    const settings = analytics.settings();
    // "auto" plans without the model first. The model is asked only after approved knowledge and verified examples had
    // their turn and settled nothing (the `infer` route), so what the organization already knows is never re-inferred.
    const mode = settings.planner === "auto" && !state.inferring && !state.feedback.length ? "deterministic" : settings.planner;
    try {
      const outcome = await planner({
        question: state.question, catalogs: run.catalogs, previous: analytics.previousPlan(state.botId, state.conversationKey, run.principal), now: run.started,
        mode, model: mode === "deterministic" ? null : metered(run), timezone: settings.timezone ?? serverTimeZone(),
        ...(state.memory.hint ? { hint: state.memory.hint } : {}), ...(state.feedback.length ? { feedback: state.feedback } : {}),
      });
      if (outcome.status === "planned") {
        return { plan: { status: "planned", plan: outcome.plan, planner: outcome.planner, ...(outcome.ignored ? { ignored: outcome.ignored } : {}), ...(outcome.model ? { model: outcome.model } : {}),
          ...(outcome.promptVersion ? { promptVersion: outcome.promptVersion } : {}), ...(outcome.interpreted?.length ? { interpreted: outcome.interpreted } : {}) }, feedback: [] };
      }
      return { plan: outcome.status === "clarify" ? { status: "clarify", question: outcome.question, options: outcome.options } : { status: "unsupported", reason: outcome.reason }, feedback: [] };
    } catch (error) {
      // A planner that failed is a failure, not a question the approved data cannot answer.
      const category = error instanceof ModelError ? error.category : "error";
      return { plan: { status: "failed", reason: error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The planner failed.", category }, feedback: [] };
    }
  }

  /** What the organization already knows about the question's words, in the order of authority: approved knowledge first,
   * verified examples next, then open questions, which only say that a word was already asked about. */
  async function retrieveSemanticMemory(state: GraphState): Promise<Partial<GraphState>> {
    const run = held(state);
    const plan = state.plan;
    if (!plan || plan.status === "failed") return {};
    const inCatalogs = (mappingSetId: string | undefined, metricId: string | undefined) => Boolean(mappingSetId && metricId && run.catalogs.some((catalog) => catalog.mappingSetId === mappingSetId && metricOf(catalog.definition, metricId)));
    /** The approved metric of a concept that this person's catalogs carry, if any. */
    const metricOfConcept = (conceptKey: string): PlanHint | null => {
      for (const definition of registry.approvedList({ kind: "metric", conceptKey })) {
        const metricId = (definition.body as MetricDefinition).metric.id;
        if (inCatalogs(definition.mappingSetId ?? undefined, metricId)) return { mappingSetId: definition.mappingSetId!, metricId, source: "retrieval" };
      }
      return null;
    };
    const describe = (definitionId: string | undefined) => {
      const definition = definitionId ? registry.approved(definitionId) ?? registry.get(definitionId) : null;
      if (!definition) return null;
      if (definition.kind === "concept") return { key: (definition.body as BusinessConcept).key, name: (definition.body as BusinessConcept).name, description: (definition.body as BusinessConcept).description };
      if (definition.kind === "mapping" && (definition.body as ColumnMapping).missing) {
        const key = (definition.body as ColumnMapping).conceptKey;
        const concept = registry.conceptFor(key.replace(/_/gu, " "));
        return { key, name: concept ? (concept.body as BusinessConcept).name : key.replace(/_/gu, " "), description: concept ? (concept.body as BusinessConcept).description : "", missing: (definition.body as ColumnMapping).missing! };
      }
      return null;
    };
    const missingFor = (key: string) => registry.list({ kind: "mapping", conceptKey: key, status: "blocked" }).map((definition) => (definition.body as ColumnMapping).missing).find(Boolean);

    if (plan.status === "planned") {
      // The plan left words unused. If one of them is something the organization has defined and this metric is not it,
      // answering with this metric would put one number in another's place.
      if (!plan.ignored?.length) return { memory: { ...state.memory, reused: true } };
      // A word match is enough here: being wrong only withholds an answer, where missing it would give the wrong number.
      // Words of the question as masked now: one held since the plan was made is respelled, which masking would not find.
      const said = new Set(normalize(scrubHeldSecrets(state.question)).split(" "));
      const ignored = plan.ignored.filter((word) => said.has(word));
      const hits = ignored.length ? await index.search(ignored.join(" "), { kinds: ["concept"], limit: 5 }) : [];
      for (const hit of hits.filter(({ how, score }) => how === "exact" || (how === "keyword" && score >= 15))) {
        const concept = describe(hit.ref.definitionId);
        if (!concept) continue;
        const own = metricOfConcept(concept.key);
        if (own && own.metricId === plan.plan!.metric) continue;
        return { memory: { ...state.memory, concern: concept.name, understood: { name: concept.name, description: concept.description, ...(concept.missing ?? missingFor(concept.key) ? { missing: concept.missing ?? missingFor(concept.key)! } : {}) } } };
      }
      return { memory: { ...state.memory, reused: true } };
    }
    if (state.hinted) return {};
    const hits = await index.search(state.question, { limit: 8 });
    const memory: MemoryState = {};
    const suggestions: string[] = [];
    for (const hit of hits) {
      if (hit.kind === "metric" && hit.authoritative && inCatalogs(hit.ref.mappingSetId, hit.ref.metricId)) {
        if (hit.how === "exact" && !memory.hint) memory.hint = { mappingSetId: hit.ref.mappingSetId!, metricId: hit.ref.metricId!, source: "retrieval" };
        else suggestions.push(hit.title);
      } else if (hit.kind === "concept" && hit.how === "exact" && !memory.understood) {
        const concept = describe(hit.ref.definitionId);
        if (!concept) continue;
        const own = metricOfConcept(concept.key);
        if (own && !memory.hint) memory.hint = own;
        else if (!own) memory.understood = { name: concept.name, description: concept.description, ...(concept.missing ?? missingFor(concept.key) ? { missing: concept.missing ?? missingFor(concept.key)! } : {}) };
      } else if (hit.kind === "clarification" && hit.how === "exact" && hit.ref.clarificationId && !memory.clarificationId) {
        memory.clarificationId = hit.ref.clarificationId;
      } else if (hit.kind === "example" && hit.authoritative && hit.how !== "exact") {
        const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === hit.ref.mappingSetId);
        const metric = catalog && hit.ref.metricId ? metricOf(catalog.definition, hit.ref.metricId) : undefined;
        if (metric) suggestions.push(metric.name);
      }
    }
    if (memory.hint) return { memory: { hint: memory.hint } };
    // Next in authority: a verified example with this question's content words names its metric outright. A concept the
    // organization defined as having no source comes first, so an example never answers in its place.
    const example = memory.understood ? null : index.exampleFor(state.question, granted(run.catalogs));
    if (example) return { memory: { hint: { mappingSetId: example.mappingSetId, metricId: example.metricId, source: "example" } } };
    const unknown = resolve(scrubHeldSecrets(state.question), run.catalogs).unexplained;
    return { memory: { ...memory, ...(suggestions.length ? { suggestions: [...new Set(suggestions)].slice(0, 6) } : {}), unknown } };
  }

  function checkMetricReadiness(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const plan = state.plan;
    if (!plan || plan.status === "failed") return { route: "fail" };
    if (plan.status === "planned") {
      const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === plan.plan!.mappingSetId);
      if (!catalog) return { route: "block", gate: { ready: false, outcome: "blocked", reason: "The plan names a catalog this person and bot are not granted." } };
      if (state.memory.concern) {
        const understood = state.memory.understood;
        return { route: "block", gate: { ready: false, outcome: "blocked", reason: understood?.missing
          ? say(state).understoodNoSource(named(understood.name), understood.description, understood.missing) : say(state).alsoAbout(named(state.memory.concern)) } };
      }
      const windowed = !("preset" in plan.plan!.time) || plan.plan!.time.preset !== "all_time" || Boolean(plan.plan!.series);
      const checked = readiness.check(catalog, plan.plan!.metric, windowed);
      if (!checked.ready) return { route: "block", gate: { ready: false, outcome: checked.outcome, reason: checked.reason, definitionId: checked.definitionId } };
      return { route: "ready", gate: { ready: true, definitionId: checked.definitionId, definitionVersion: checked.definitionVersion } };
    }
    // A request to change data was refused by the planner; it is not a word waiting to be defined.
    if (isChangeRequest(state.question)) return { route: "unsupported" };
    if (state.memory.hint && !state.hinted) return { route: "replan", hinted: true };
    // The planner's own question (which of two metrics, which period) is the asker's to answer, not the data team's.
    if (plan.status === "clarify") return { route: "ask_person" };
    if (state.memory.understood) {
      const { name, description, missing } = state.memory.understood;
      return { route: "block", gate: { ready: false, outcome: "blocked", reason: missing ? say(state).understoodNoSource(named(name), description, missing) : say(state).understoodNoRule(named(name)) } };
    }
    // A word nobody has defined is a question for the people who can define it, when there is anything to define it on.
    const definable = (run.catalogs.length > 0 || Boolean(run.grants.sql)) && run.principal.kind !== "system";
    // The word was already asked about: that question is joined, and no model is consulted about it.
    if (definable && state.memory.clarificationId) return { route: "clarify" };
    // Nothing the organization knows settles it: only now is the model asked, and only among approved metrics.
    if (analytics.settings().planner === "auto" && analytics.model() && !state.inferring && run.catalogs.length) return { route: "infer", inferring: true, plan: null };
    if (state.memory.suggestions?.length) return { route: "ask_person", plan: { status: "clarify", question: say(state).didYouMean, options: state.memory.suggestions } };
    if (definable && state.memory.unknown?.length) return { route: "clarify" };
    return { route: "unsupported" };
  }

  function buildTypedQueryPlan(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const plan = state.plan!.plan!;
    const errors = validatePlan(plan, run.catalogs, languageOf(state.question));
    if (errors.length) return { route: "repair", feedback: errors.slice(0, 5) };
    const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === plan.mappingSetId)!;
    const metric = metricOf(catalog.definition, plan.metric)!;
    const object = objectOf(catalog.definition, metric.object)!;
    run.queryPlan = {
      metricId: metric.id, metricName: metric.name, definitionId: state.gate?.definitionId ?? null, definitionVersion: state.gate?.definitionVersion ?? null,
      catalog: { mappingSetId: catalog.mappingSetId, version: catalog.version }, source: object.name,
      columns: [...new Set([...(metric.column ? [metric.column] : []), ...(metric.filters ?? []).map(({ column }) => column),
        ...(metric.transition ? [metric.transition.entity, metric.transition.state, metric.transition.orderBy, ...(metric.transition.tieBreakers ?? [])] : []),
        ...(plan.groupBy ? [plan.groupBy] : []), ...(object.time ? [object.time.column] : [])])],
      aggregation: metric.aggregation, filters: [], time: null, groupBy: plan.groupBy ?? null, series: plan.series ?? null,
      distinct: metric.aggregation === "count_distinct" ? metric.column ?? null : metric.transition?.count === "entities" ? metric.transition.entity : null,
      shape: "value", unit: metric.unit ?? null, limits: { maxRows: run.grants.sql!.maxRows, timeoutMs: run.grants.sql!.timeoutMs },
    };
    return { route: "ok" };
  }

  function generateSql(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const plan = state.plan!.plan!;
    const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === plan.mappingSetId)!;
    try {
      const compiled = compilePlan(plan, catalog, run.started, run.grants.sql!.maxRows);
      run.compiled = compiled;
      const object = objectOf(catalog.definition, compiled.metric.object)!;
      Object.assign(run.queryPlan!, {
        filters: compiled.labels, shape: compiled.shape,
        time: compiled.window && object.time ? { ...compiled.window.label, column: object.time.column, storedAs: object.time.storedAs } : null,
      });
      return { route: "ok" };
    } catch (error) {
      return { route: "repair", feedback: [error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The plan could not be compiled."] };
    }
  }

  function validateSql(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const checked = sql.checkCompiled(run.grants.sql!, { sql: run.compiled!.sql, parameters: run.compiled!.parameters });
    if (checked.ok) return { route: "ok" };
    audit.record({ actor: run.principal, action: "analytics.sql_refused", targetKind: "bot", targetId: state.botId, outcome: "denied", detail: { run: state.runId, reason: scrubHeldSecrets(checked.reason).slice(0, 200) } });
    return { route: "repair", feedback: [scrubHeldSecrets(checked.reason).slice(0, 300)] };
  }

  /** A refused plan goes back to the planner with the reason, at most MAX_REPAIRS times, and only when a model wrote it:
   * a deterministic plan would come back the same. The catalogs, the gate and the guard are the same on every attempt. */
  function repair(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const byModel = state.plan?.planner === "ollama" && Boolean(analytics.model());
    if (!byModel || state.repairs >= MAX_REPAIRS) {
      return { route: "fail", plan: { status: "failed", reason: state.feedback.join(" ") || "The query could not be prepared.", category: "sql_validation" } };
    }
    audit.record({ actor: run.principal, action: "analytics.repair", targetKind: "bot", targetId: state.botId, outcome: "allowed", detail: { run: state.runId, attempt: state.repairs + 1 } });
    return { route: "replan", repairs: state.repairs + 1 };
  }

  async function executeReadOnly(state: GraphState): Promise<Partial<GraphState>> {
    const run = held(state);
    // The last moment before anything reaches the database: the definition may have been withdrawn, corrected or made
    // stale since the plan was checked. What is run is always what is approved now.
    const planned = state.plan!.plan!;
    const used = run.catalogs.find(({ mappingSetId }) => mappingSetId === planned.mappingSetId);
    const current = sql.approvedMappingSet(planned.mappingSetId);
    const metricOf = (definition: Catalog["definition"] | undefined) => JSON.stringify(definition?.metrics?.find(({ id }) => id === planned.metric) ?? null);
    if (!used || !current || metricOf(current.definition) !== metricOf(used.definition)) return { route: "block", gate: { ready: false, outcome: "blocked", reason: say(state).changedMeanwhile } };
    const windowed = !("preset" in planned.time) || planned.time.preset !== "all_time" || Boolean(planned.series);
    const still = readiness.check(used, planned.metric, windowed);
    if (!still.ready) return { route: "block", gate: { ready: false, outcome: still.outcome, reason: still.reason, definitionId: still.definitionId } };
    try {
      run.result = await sql.run(run.principal, state.botId, run.grants.sql!, { compiled: { sql: run.compiled!.sql, parameters: run.compiled!.parameters }, trace: state.runId });
      return { route: "ok" };
    } catch (error) {
      const reason = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The query failed.";
      return { route: "fail", plan: { ...state.plan!, status: "failed", reason, category: error instanceof PlatformError && error.status < 500 ? "refused" : "execution" } };
    }
  }

  /** The numbers, checked before anyone reads them: the shape the plan promised, real numbers, and nothing impossible. */
  function validateResult(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const { compiled, result } = run;
    const fail = (reason: string): Partial<GraphState> => ({ route: "fail", plan: { ...state.plan!, status: "failed", reason, category: "result_validation" } });
    const numeric = (value: unknown) => value === null || value === undefined || Number.isFinite(Number(value));
    if (!compiled || !result) return fail("The query returned no result.");
    const at = (name: string) => result.columns.indexOf(name);
    if (compiled.shape === "value" || compiled.shape === "ratio") {
      if (result.rows.length !== 1) return fail(`A total must be one row, and ${result.rows.length} came back.`);
      if (!result.rows[0]!.every(numeric)) return fail("The query returned something that is not a number.");
    }
    if (compiled.shape === "value") {
      const value = result.rows[0]![at("value")];
      const counts = ["count", "count_distinct", "transition_count"].includes(compiled.metric.aggregation);
      if (counts && value !== null && (Number(value) < 0 || !Number.isInteger(Number(value)))) return fail("A count came back that is not a whole, non-negative number.");
    } else if (compiled.shape === "ratio") {
      const numerator = Number(result.rows[0]![at("numerator")] ?? 0);
      const denominator = Number(result.rows[0]![at("denominator")] ?? 0);
      if (numerator < 0 || denominator < 0) return fail("A rate's parts cannot be negative.");
      const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === state.plan!.plan!.mappingSetId)!;
      const whole = metricOf(catalog.definition, compiled.metric.denominator!);
      const part = metricOf(catalog.definition, compiled.metric.numerator!);
      // A part of the same rows cannot outnumber all of them.
      if (whole?.aggregation === "count" && !whole.filters?.length && part?.aggregation === "count" && numerator > denominator) return fail("The numerator is larger than the denominator it is a part of.");
    } else {
      if (result.rows.some((row) => !row.slice(1).every(numeric))) return fail("The query returned something that is not a number.");
      if (result.truncated) run.caveats.push("The result was cut at the row limit.");
    }
    return { route: "ok" };
  }

  function respond(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const plan = state.plan as PlanState & { plan: AnalyticsPlan };
    const catalog = run.catalogs.find(({ mappingSetId }) => mappingSetId === plan.plan.mappingSetId)!;
    const result = run.result!;
    const answer = analytics.render({ question: state.question, plan: plan.plan, catalog, compiled: run.compiled!, result, ...(plan.ignored ? { ignored: plan.ignored } : {}),
      ...(plan.interpreted?.length ? { interpreted: plan.interpreted } : {}) });
    if (run.caveats.length) answer.caveats = [...(answer.caveats ?? []), ...run.caveats];
    const durationMs = now() - run.started;
    const rows = answer.rows?.length ?? 0;
    const authored = { ...(plan.model ? { model: plan.model } : {}), ...(plan.promptVersion ? { promptVersion: plan.promptVersion } : {}) };
    const queryId = analytics.record({
      botId: state.botId, conversationKey: state.conversationKey, principal: run.principal, question: state.question, status: "answered", planner: plan.planner ?? "deterministic", plan: plan.plan, catalog,
      botVersion: run.grants.version, sqlHash: createHash("sha256").update(result.sql).digest("hex").slice(0, 16), rows, durationMs, ...authored,
      outcome: "completed", runId: state.runId, definitionId: state.gate?.definitionId ?? null, definitionVersion: state.gate?.definitionVersion ?? null,
    });
    answer.provenance = {
      queryId, mappingSetId: catalog.mappingSetId, semanticVersion: catalog.version, botVersion: run.grants.version, planner: plan.planner ?? "deterministic",
      timeRange: run.compiled!.window ? { ...run.compiled!.window.label } : null, executedAt: result.executedAt, rows, durationMs,
      ...(plan.model ? { model: plan.model, promptVersion: plan.promptVersion ?? null } : {}),
    };
    answer.runId = state.runId;
    (answer as AnalyticsAnswer & { queryPlan?: QueryPlanView }).queryPlan = run.queryPlan!;
    audit.record({ actor: run.principal, action: "analytics.ask", targetKind: "bot", targetId: state.botId, outcome: "allowed", detail: {
      query: queryId, run: state.runId, mappingSet: catalog.mappingSetId, version: catalog.version, planner: plan.planner, metric: plan.plan.metric, rows,
      definition: state.gate?.definitionId ?? null, reused: Boolean(state.memory.reused), ...authored,
    } });
    // A question answered through its own words teaches nothing new; one answered through a hint or a person's choice is
    // kept as an example, verified only when the asker is someone who may explain the data.
    if (plan.planner === "example" || plan.planner === "retrieval" || state.clarificationId) {
      index.recordExample({ question: state.question, plan: plan.plan, definitionId: state.gate?.definitionId ?? null, queryId, clarificationId: state.clarificationId,
        status: deps.mayExplain(run.principal) ? "verified" : "candidate" }, run.principal);
    }
    run.answer = answer;
    return { final: { outcome: "completed", status: "answered", text: answer.text } };
  }

  /** Asks the data team, once: the word, how it was used, and which views it could be about. */
  function generateClarification(state: GraphState): Partial<GraphState> {
    const run = held(state);
    const known = state.memory.clarificationId ? clarifications.get(state.memory.clarificationId) : null;
    // Words of the question as masked now: one held since they were read is respelled in them, which masking would not find.
    const said = new Set(normalize(scrubHeldSecrets(state.question)).split(" "));
    const terms = (state.memory.unknown ?? []).filter((word) => said.has(word));
    if (known && ["open", "answered", "pending_approval", "conflict"].includes(known.status)) {
      clarifications.open({ subject: known.subject, ambiguityType: known.ambiguityType, question: known.question, why: known.why, context: known.context, askedQuestion: state.question }, run.principal);
      return { clarificationId: known.id };
    }
    const subject = terms.join(" ").slice(0, 120) || scrubHeldSecrets(state.question).slice(0, 120);
    const connectorId = run.grants.sql?.connectorId;
    // The same word asked about in other words ("lifts", "completed lifts") is the question already open, not a new one.
    const mine = new Set(contentStems(subject));
    const same = clarifications.list({ status: ["open", "answered", "pending_approval", "conflict"] }).find((request) => {
      if (request.ambiguityType !== "unknown_term" || (request.context.connectorId ?? connectorId) !== connectorId) return false;
      const theirs = new Set(contentStems(request.subject));
      const shared = [...mine].filter((word) => theirs.has(word)).length;
      return shared > 0 && shared / Math.min(mine.size, theirs.size) > 0.5;
    });
    if (same) {
      clarifications.open({ subject: same.subject, ambiguityType: same.ambiguityType, question: same.question, why: same.why, context: same.context, askedQuestion: state.question }, run.principal);
      return { clarificationId: same.id };
    }
    const { request } = clarifications.open({
      subject, ambiguityType: "unknown_term", question: `What does "${subject}" mean in your data, and how is it counted?`,
      why: `Someone asked about "${subject}" and no approved definition covers it. Until it is defined, questions about it cannot be answered.`,
      context: { ...(connectorId ? { connectorId } : {}), candidates: [...(run.grants.sql?.allowedObjects ?? [])].slice(0, 20) }, runId: state.runId, askedQuestion: state.question,
    }, run.principal);
    return { clarificationId: request.id };
  }

  function awaitClarification(state: GraphState): Partial<GraphState> {
    interrupt({ waiting: "clarification", clarificationId: state.clarificationId });
    return { waits: state.waits + 1 };
  }

  function validateResponse(state: GraphState): Partial<GraphState> {
    const request = state.clarificationId ? clarifications.get(state.clarificationId) : null;
    if (!request) return { route: "block", gate: { ready: false, outcome: "blocked", reason: "The question that was asked of the data team no longer exists." } };
    if (request.status === "resolved") return { route: "replan", plan: null, memory: {}, hinted: false, inferring: false, gate: null };
    if (["skipped", "cancelled", "expired"].includes(request.status)) {
      return { route: "block", gate: { ready: false, outcome: "blocked", reason: `"${request.subject}" is still not defined: the data team's question was ${request.status === "skipped" ? "set aside" : request.status}.` } };
    }
    return { route: "wait" };
  }

  function blockWithExplanation(state: GraphState): Partial<GraphState> {
    const gate = state.gate;
    return { final: { outcome: gate?.outcome ?? "blocked", status: gate?.outcome === "pending_approval" ? "clarify" : "unsupported", text: gate?.reason ?? say(state).noAnswer } };
  }
  const askPerson = (state: GraphState): Partial<GraphState> => ({ final: { outcome: "needs_clarification", status: "clarify", text: state.plan?.question ?? say(state).didYouMean, question: state.plan?.question ?? say(state).didYouMean, options: state.plan?.options ?? [] } });
  const unsupported = (state: GraphState): Partial<GraphState> => ({ final: { outcome: "blocked", status: "unsupported", text: state.plan?.reason ?? say(state).noAnswer } });
  const failSafely = (state: GraphState): Partial<GraphState> => {
    const plan = state.plan;
    const text = plan?.category === "refused" ? plan.reason ?? "" : plan?.category === "execution" || plan?.category === "result_validation" || plan?.category === "sql_validation"
      ? say(state).notRunnable(plan.reason ?? "") : say(state).modelFailed(plan?.reason ?? "");
    return { final: { outcome: "failed", status: "refused", text } };
  };

  const routed = (state: GraphState) => state.route;
  const graph = new StateGraph(State)
    .addNode("resolve_intent", timed("resolve_intent", resolveIntent))
    .addNode("retrieve_semantic_memory", timed("retrieve_semantic_memory", retrieveSemanticMemory))
    .addNode("check_metric_readiness", timed("check_metric_readiness", checkMetricReadiness))
    .addNode("build_typed_query_plan", timed("build_typed_query_plan", buildTypedQueryPlan))
    .addNode("generate_sql", timed("generate_sql", generateSql))
    .addNode("validate_sql", timed("validate_sql", validateSql))
    .addNode("repair", timed("repair", repair))
    .addNode("execute_read_only", timed("execute_read_only", executeReadOnly))
    .addNode("validate_result", timed("validate_result", validateResult))
    .addNode("respond", timed("respond", respond))
    .addNode("generate_clarification", timed("generate_clarification", generateClarification))
    .addNode("await_clarification", awaitClarification)
    .addNode("validate_response", timed("validate_response", validateResponse))
    .addNode("block_with_explanation", timed("block_with_explanation", blockWithExplanation))
    .addNode("ask_person", askPerson)
    .addNode("unsupported", unsupported)
    .addNode("fail_safely", timed("fail_safely", failSafely))
    .addEdge(START, "resolve_intent")
    .addEdge("resolve_intent", "retrieve_semantic_memory")
    .addEdge("retrieve_semantic_memory", "check_metric_readiness")
    .addConditionalEdges("check_metric_readiness", routed, { ready: "build_typed_query_plan", replan: "resolve_intent", infer: "resolve_intent", block: "block_with_explanation", ask_person: "ask_person",
      clarify: "generate_clarification", unsupported: "unsupported", fail: "fail_safely" })
    .addConditionalEdges("build_typed_query_plan", routed, { ok: "generate_sql", repair: "repair" })
    .addConditionalEdges("generate_sql", routed, { ok: "validate_sql", repair: "repair" })
    .addConditionalEdges("validate_sql", routed, { ok: "execute_read_only", repair: "repair" })
    .addConditionalEdges("repair", routed, { replan: "resolve_intent", fail: "fail_safely" })
    .addConditionalEdges("execute_read_only", routed, { ok: "validate_result", fail: "fail_safely", block: "block_with_explanation" })
    .addConditionalEdges("validate_result", routed, { ok: "respond", fail: "fail_safely" })
    .addEdge("generate_clarification", "await_clarification")
    .addEdge("await_clarification", "validate_response")
    .addConditionalEdges("validate_response", routed, { replan: "resolve_intent", wait: "await_clarification", block: "block_with_explanation" })
    .addEdge("respond", END).addEdge("block_with_explanation", END).addEdge("ask_person", END).addEdge("unsupported", END).addEdge("fail_safely", END)
    .compile({ checkpointer: deps.checkpointer });

  /** Runs the graph to its end or to the point where it waits for a person, and says which in the answer. */
  async function drive(runId: string, input: Partial<GraphState> | Command, run: Scratch, context: { question: string; botId: string; conversationKey: string }): Promise<AnalyticsAnswer> {
    scratch.set(runId, run);
    try {
      // Checkpoints are written when the run stops, not after every node: a question that ends leaves none behind.
      const state = await graph.invoke(input as Parameters<typeof graph.invoke>[0], { configurable: { thread_id: runId }, durability: "exit", recursionLimit: 60 }) as GraphState & { __interrupt__?: unknown[] };
      const wording = messages(languageOf(context.question));
      if (state.__interrupt__?.length) {
        const request = state.clarificationId ? clarifications.get(state.clarificationId) : null;
        const pending = request?.status === "pending_approval";
        const outcome: RunOutcome = pending ? "pending_approval" : "needs_clarification";
        const text = pending ? wording.awaitingApproval(named(request!.subject)) : wording.notDefined([request ? named(request.subject) : context.question]);
        deps.checkpointer.compact(runId);
        runs.update(runId, { status: outcome, step: "await_clarification", summary: { clarifications: request ? [request.id] : [] }, expiresAt: now() + ANALYTICS_WAIT_DAYS * 86_400_000 });
        analytics.record({ ...context, principal: run.principal, status: "clarify", planner: analytics.settings().planner, detail: text, outcome, runId, ...(request ? { clarificationId: request.id } : {}) });
        audit.record({ actor: run.principal, action: "analytics.ask", targetKind: "bot", targetId: context.botId, outcome: "denied", detail: { status: outcome, run: runId, clarification: request?.id ?? null } });
        return { status: "clarify", outcome, text, runId, ...(request ? { clarificationId: request.id } : {}), clarify: { question: request ? named(request.question) : text, options: [] } };
      }
      const final = state.final ?? { outcome: "failed" as const, status: "refused" as const, text: wording.noAnswer };
      await deps.checkpointer.deleteThread(runId);
      runs.update(runId, { status: final.outcome, step: "done", expiresAt: null, ...(final.outcome === "failed" ? { error: { category: state.plan?.category ?? "error", message: scrubHeldSecrets(final.text).slice(0, 300) } } : {}) });
      if (run.answer) return run.answer;
      const failed = final.outcome === "failed";
      analytics.record({ ...context, principal: run.principal, status: failed ? (state.plan?.category === "refused" ? "refused" : "failed") : final.status === "clarify" ? "clarify" : "unsupported",
        planner: state.plan?.planner ?? analytics.settings().planner, detail: final.text, outcome: final.outcome, runId, ...(state.plan?.plan ? { plan: state.plan.plan } : {}),
        ...(state.gate?.definitionId ? { definitionId: state.gate.definitionId } : {}) });
      audit.record({ actor: run.principal, action: "analytics.ask", targetKind: "bot", targetId: context.botId, outcome: failed ? "error" : "denied",
        detail: { status: final.outcome, run: runId, ...(state.plan?.category ? { category: state.plan.category } : {}) } });
      return {
        status: final.status, outcome: final.outcome, text: final.text, runId, ...(state.plan?.plan ? { plan: state.plan.plan } : {}),
        ...(final.status === "clarify" && final.outcome === "needs_clarification" ? { clarify: { question: final.question ?? final.text, options: final.options ?? [] } } : {}),
      };
    } catch (error) {
      if (isGraphInterrupt(error)) throw error;
      runs.update(runId, { status: "failed", error: { category: error instanceof ModelError ? error.category : "error", message: error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "The run failed." } });
      await deps.checkpointer.deleteThread(runId).catch(() => undefined);
      throw error;
    } finally {
      scratch.delete(runId);
    }
  }

  const fresh = (principal: Principal, grants: Grants): Scratch => ({ principal, grants, catalogs: analytics.catalogsFor(grants), started: now(), usage: { promptTokens: 0, outputTokens: 0, ms: 0, calls: 0 }, caveats: [] });

  return {
    /** A question, from the person's granted and approved knowledge only. The answer says what it came to: completed,
     * waiting for a person, blocked with the reason, or failed. */
    async ask(input: { principal: Principal; botId: string; grants: Grants; question: string; conversationKey: string }): Promise<AnalyticsAnswer> {
      // Masked before it is cut: every word, prompt and phrase made from it then holds no part of a held value.
      const question = scrubTyped(input.question).trim().slice(0, 1000);
      if (!question) throw new PlatformError(400, "Ask a question.");
      const { run } = runs.create({ kind: "analytics", actor: input.principal, connectorId: input.grants.sql?.connectorId ?? null });
      return drive(run.id, { runId: run.id, question, botId: input.botId, conversationKey: input.conversationKey }, fresh(input.principal, input.grants), { question, botId: input.botId, conversationKey: input.conversationKey });
    },
    /**
     * Continues a question that waited for the data team. Only its asker may, with the grants they hold now: what the
     * person could read when they asked gives them nothing if it was since taken away.
     */
    async resume(runId: string, principal: Principal, grantsFor: (botId: string) => Grants | null): Promise<AnalyticsAnswer> {
      const run = runs.get(runId);
      const owner = runs.actorOf(runId);
      if (!run || run.kind !== "analytics" || !owner || owner.id !== principal.id || principal.workspaceId !== owner.workspaceId) throw new PlatformError(404, "No waiting question of yours has that id.");
      if (run.status !== "needs_clarification" && run.status !== "pending_approval") throw new PlatformError(409, run.status === "running" ? "This question is already being continued." : `This question is ${run.status}. Ask it again.`);
      // The run is taken before anything is awaited, so a second resume of the same question (a double click, two tabs)
      // finds it running and is told so, instead of running the query a second time.
      const waitingAs = run.status;
      runs.update(runId, { status: "running" });
      let values: GraphState;
      let grants: Grants | null;
      try {
        values = (await graph.getState({ configurable: { thread_id: runId } })).values as GraphState;
        if (!values?.botId) throw new PlatformError(409, "This question can no longer be resumed. Ask it again.");
        grants = grantsFor(values.botId);
        if (!grants?.sql) {
          audit.record({ actor: principal, action: "analytics.resume", targetKind: "semantic_run", targetId: runId, outcome: "denied", detail: { reason: "no sql grant" } });
          throw new PlatformError(403, "This bot may no longer answer data questions for you.");
        }
      } catch (error) {
        runs.update(runId, { status: waitingAs });
        throw error;
      }
      audit.record({ actor: principal, action: "analytics.resume", targetKind: "semantic_run", targetId: runId, outcome: "allowed" });
      return drive(runId, new Command({ resume: { by: principalLabel(principal) } }), fresh(principal, grants), { question: values.question, botId: values.botId, conversationKey: values.conversationKey });
    },
  };
}
