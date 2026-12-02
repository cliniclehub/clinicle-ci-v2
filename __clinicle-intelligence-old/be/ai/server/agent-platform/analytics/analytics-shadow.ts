// The `analytics` shadow (Slice 5 step b of devops/docs/system_docs/python-backend-migration-analysis.md): the planner
// (planWithSimilarity and the planQuestion calls under it), the compiler (compilePlan) and the answer's wording (render)
// shown to the Python port, which replays them and says only whether it agrees. Nothing here changes an answer: the
// pipeline's own result, or its own error, is what the caller gets, whatever the shadow does or throws.
//
// - The planner is shown its context, every call it made in order with what it returned (each local-model call with
//   its prompts, the JSON Schema `format`, every attempt ollama.ts sent and the reply's content, and the parsed value;
//   each catalog search with its phrases and result; each word kept as a suggested alias), and its outcome. A planning
//   in which a call failed is counted skipped (`planning-failed`), but for a model whose two replies never parsed
//   (ModelError invalid_output), which the port reproduces from the replies; the planner then shows that error.
// - The compiler is shown the plan, the catalog, the instant and the row cap, and the compiled statement, or the
//   PlatformError it refused the plan with. Any other error is counted skipped (`compile-failed`).
// - render is shown its input (the question, the plan, the catalog, the compiled plan but for its parameters, which
//   render never reads, and the rows SQL Server returned) and the answer, as it returned it (before the graph adds
//   caveats and provenance).
//
// What is shown is clinic data (questions, catalog values, rows): this is for the demo workspace and synthetic data
// only (DECISIONS 13). A held secret never leaves Node: python-app/shadow.ts scrubs every string and number shown and
// sends nothing when that changes one. An input from which the port could build a held secret Node never shows is
// not shown at all, only counted skipped (DECISIONS 26): a question, a plan, a catalog phrase, a call or what a
// model's reply parses to, once lower-cased, normalized step by step, stemmed, read with its clitic, read as an object
// key or with dots or underscores as spaces; and an answer's row entry, in either language, past the ten it prints.
// Rows and Node's own answers, which the port never folds, are checked only as they are. That check runs last, once
// the comparison would otherwise be sent, and not at all while no held secret is; a catalog's verdict is kept until a
// held secret is added. An input that would not read back from JSON as itself (NaN, an infinity, -0, undefined, a
// Date or another class instance) is counted skipped, and one past the shadow's size cap dropped. Nothing is checked
// while the shadow has no room for one more comparison: that one is dropped.
import type { AnalyticsPlan } from "../../../shared/agent-platform.ts";
import { heldSecretsState, scrubHeldSecrets } from "../../../shared/redact.ts";
import { SHADOW_STRUCTURED_MAX, shadowed, shadowRoom, shadowSkipped } from "../../shadow-hook.ts";
import { PlatformError } from "../principal.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import type { CompiledPlan } from "./compiler.ts";
import { watchExchanges, type ModelExchange } from "./model-exchanges.ts";
import { ModelError, type JsonModel, type JsonModelCall } from "./ollama.ts";
import type { PlanHint } from "./planner.ts";
import { clitic, stem, type Catalog } from "./resolver.ts";
import { planWithSimilarity, type PlanContext, type SimilarPlanOutcome } from "./similarity.ts";
import { serverTimeZone } from "./time.ts";
import type { ValueIndex } from "./value-index.ts";

type Index = Pick<ValueIndex, "search" | "suggest">;

/** A call of one planning, with what it returned. */
export type AnalyticsCall =
  | {
    kind: "model"; task: string | null; maxOutputTokens: number | null; system: string; user: string; format: unknown;
    /** ollama.ts's attempts, or null for a model that is not ollama.ts's (the port then reads `result.value`). */
    exchanges: ModelExchange[] | null;
    result?: { value: unknown; model: unknown };
    error?: { status: number; category: string; message: string };
  }
  | { kind: "search"; phrases: string[]; output: unknown }
  | { kind: "suggest"; entry: unknown };

interface Recording { calls: AnalyticsCall[]; failed: boolean; thrown?: unknown }

/** `call()`, kept once it resolves. Not async, so a call that throws throws as the caller's own does, and the same
 * error rejects; a call that fails, or whose answer cannot be kept, marks the recording failed, unless `failed` keeps
 * it. The answer, or the error, is the call's own either way. */
function watch<T>(recording: Recording, call: () => T, kept: (value: Awaited<T>) => AnalyticsCall,
  failed?: (error: unknown) => AnalyticsCall | null): Promise<Awaited<T>> {
  let pending: T;
  try {
    pending = call();
  } catch (error) {
    recording.failed = true;
    throw error;
  }
  return Promise.resolve(pending).then((value) => {
    try {
      recording.calls.push(kept(value));
    } catch {
      recording.failed = true;
    }
    return value;
  }, (error: unknown) => {
    let shown: AnalyticsCall | null = null;
    try {
      shown = failed?.(error) ?? null;
    } catch {
      shown = null;
    }
    if (shown) {
      recording.calls.push(shown);
      recording.thrown = error;
    } else recording.failed = true;
    throw error;
  });
}

function watchedModel(model: JsonModel, recording: Recording): JsonModel {
  return (<T>(call: JsonModelCall<T>) => {
    const exchanges = watchExchanges(call);
    const asked = { task: call.task ?? null, maxOutputTokens: call.maxOutputTokens ?? null, system: call.system, user: call.user, format: call.format };
    return watch(recording, () => model(call), (answer) => ({
      kind: "model", ...asked, exchanges: exchanges.length ? [...exchanges] : null, result: { value: answer.value, model: answer.model },
    }), (error) => error instanceof ModelError && error.category === "invalid_output" && exchanges.length === 2
      ? { kind: "model", ...asked, exchanges: [...exchanges], error: { status: error.status, category: error.category, message: error.message } }
      : null);
  }) as JsonModel;
}

function watchedIndex(index: Index, recording: Recording): Index {
  return {
    search: (phrases, catalogs, signal) => {
      const asked = [...phrases];
      return watch(recording, () => index.search(phrases, catalogs, signal), (output) => ({ kind: "search", phrases: asked, output }));
    },
    suggest: (entry) => {
      let returned: void;
      try {
        returned = index.suggest(entry);
      } catch (error) {
        recording.failed = true;
        throw error;
      }
      recording.calls.push({ kind: "suggest", entry: { ...entry } });
      return returned;
    },
  };
}

/** Whether `value` reads back from JSON as itself: no NaN, infinity, -0, hole, undefined, function or class instance. */
function survivesJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) if (!(index in value) || !survivesJson(value[index])) return false;
    return true;
  }
  if (typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.values(value as object).every(survivesJson);
}

/** normalize()'s text after each of its steps (resolver.ts), the last being normalize's own answer. */
export function normalizeSteps(text: string): string[] {
  const steps: string[] = [];
  let out = text;
  const step = (next: string) => { out = next; steps.push(out); };
  step(out.replace(/([a-z])([A-Z])/gu, "$1 $2"));
  step(out.replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x0660)));
  step(out.replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x06F0)));
  step(out.toLowerCase());
  step(out.normalize("NFKD"));
  step(out.replace(/\p{M}/gu, ""));
  step(out.replace(/ـ/gu, ""));
  step(out.replace(/ٱ/gu, "ا"));
  step(out.replace(/[ىی]/gu, "ي"));
  step(out.replace(/ة/gu, "ه"));
  step(out.replace(/ک/gu, "ك"));
  step(out.replace(/([؀-ۿ])(\d)/gu, "$1 $2"));
  step(out.replace(/(\d)([؀-ۿ])/gu, "$1 $2"));
  step(out.replace(/[^\p{L}\p{N}-]+/gu, " "));
  step(out.replace(/\s+/gu, " "));
  step(out.trim());
  return steps;
}

/** Every form of `text` the port builds as it resolves a question or reads a catalog, each once: as it is, lower-cased,
 * each step of normalize, its words stemmed or read with their clitic, as an object key, and with dots or underscores
 * as spaces. */
export function foldsOf(text: string): string[] {
  const steps = normalizeSteps(text);
  const words = steps.at(-1)!.split(" ").filter(Boolean);
  return [...new Set([text, text.toLowerCase(), ...steps, words.map(stem).join(" "), words.map(clitic).join(" "), sqlObjectKey(text),
    text.replace(/[._]/gu, " "), text.replace(/_/gu, " ")])];
}

const heldIn = (text: string) => scrubHeldSecrets(text) !== text;

/** Whether a text or a fold of it holds a held secret, for one check: a text already looked at is not looked at again. */
type Folded = (text: string) => boolean;

function folding(): Folded {
  const seen = new Set<string>();
  return (text) => {
    if (seen.has(text)) return false;
    seen.add(text);
    return foldsOf(text).some(heldIn);
  };
}

function parsedOrNull(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Whether `held` holds for a string or a finite number's text in `value` (keys too, and what each model reply parses
 * to), but a model call's prompts and retry turns, which the port builds and compares and never folds. */
function anyText(value: unknown, held: Folded): boolean {
  const walk = (item: unknown, inCalls: boolean): boolean => {
    if (typeof item === "string") return held(item);
    if (typeof item === "number") return Number.isFinite(item) && held(String(item));
    if (Array.isArray(item)) return item.some((inner) => walk(inner, inCalls));
    if (!item || typeof item !== "object") return false;
    const call = inCalls && (item as { kind?: unknown }).kind === "model";
    for (const [key, inner] of Object.entries(item)) {
      if (call && (key === "system" || key === "user" || key === "format")) continue;
      if (call && key === "exchanges" && Array.isArray(inner)) {
        for (const exchange of inner as Array<Partial<ModelExchange>>) {
          if (walk(exchange.content, false) || walk(exchange.model, false) || walk(parsedOrNull(exchange.content), false)) return true;
        }
        continue;
      }
      if (held(key) || walk(inner, key === "calls" && !inCalls)) return true;
    }
    return false;
  };
  return walk(value, false);
}

// Security invariant: an approved mapping set's version never changes once approved (a change is a new version), and
// the objects granted pick its metrics and values, so these name a granted catalog's contents. Verdicts are kept only
// while every held-secret scrubber says what it holds, and only until one holds another value.
const catalogVerdicts = new Map<string, { generation: string; held: boolean }>();
const CATALOG_VERDICTS = 64;

function catalogKey(catalog: unknown): string | null {
  const { mappingSetId, version, name, definition } = catalog as Partial<Catalog>;
  if (typeof mappingSetId !== "string" || typeof version !== "number" || typeof name !== "string" || !Array.isArray(definition?.objects)) return null;
  return JSON.stringify([mappingSetId, version, name, definition.objects.map((object) => sqlObjectKey(String(object.name)))]);
}

function catalogHeld(catalog: unknown, generation: string | null, held: Folded): boolean {
  const key = generation === null ? null : catalogKey(catalog);
  const known = key === null ? undefined : catalogVerdicts.get(key);
  if (known && known.generation === generation) return known.held;
  const verdict = anyText(catalog, held);
  if (key !== null && generation !== null) {
    catalogVerdicts.delete(key);
    catalogVerdicts.set(key, { generation, held: verdict });
    if (catalogVerdicts.size > CATALOG_VERDICTS) catalogVerdicts.delete(catalogVerdicts.keys().next().value!);
  }
  return verdict;
}

/** What the port is shown and could fold, the catalogs apart; and the row entries it would build from the rows. */
interface Foldable { catalogs: readonly unknown[]; rest: readonly unknown[]; entries?: () => readonly string[] }

/** The row entries render could build from rows, the ones past the ten it prints too (answers.ts). */
type RowEntries = (rows: unknown[][]) => readonly string[];

/** What an analytics comparison, as it is sent, shows the port to fold: a planning's catalogs and the rest of it; a
 * compiling's catalog and plan; a wording's catalog, question, plan, compiled plan, ignored and interpreted words, and
 * the entries built from its rows. Throws for anything else. */
function foldableOf(sent: unknown, rowEntries?: RowEntries): Foldable {
  const shown = sent as Record<string, unknown>;
  if (shown.kind === "plan" && Array.isArray(shown.catalogs)) return { catalogs: shown.catalogs, rest: [{ ...shown, catalogs: null }] };
  if (shown.kind === "compile") return { catalogs: [shown.catalog], rest: [shown.plan] };
  if (shown.kind === "render" && rowEntries) {
    const { rows } = shown.result as { rows: unknown[][] };
    return { catalogs: [shown.catalog], rest: [shown.question, shown.plan, shown.compiled, shown.ignored, shown.interpreted], entries: () => rowEntries(rows) };
  }
  throw new Error("not an analytics comparison");
}

/** Whether the port could build a held secret from what is shown (see the top of this file). True also if the check
 * fails, so a fault here only ever keeps an input from the shadow. */
function heldInShown(foldable: Foldable): boolean {
  try {
    const state = heldSecretsState();
    if (state && !state.holds) return false;
    const held = folding();
    if (foldable.rest.some((value) => anyText(value, held))) return true;
    if (foldable.catalogs.some((catalog) => catalogHeld(catalog, state?.generation ?? null, held))) return true;
    return (foldable.entries?.() ?? []).some(heldIn);
  } catch {
    return true;
  }
}

/** The UTF-16 units of every string in `value` (keys too), counted until they pass `limit`. */
function tooLarge(value: unknown): boolean {
  let units = 0;
  const walk = (item: unknown): void => {
    if (units > SHADOW_STRUCTURED_MAX) return;
    if (typeof item === "string") { units += item.length; return; }
    if (Array.isArray(item)) { for (const inner of item) walk(inner); return; }
    if (item && typeof item === "object") for (const [key, inner] of Object.entries(item)) { units += key.length; walk(inner); }
  };
  walk(value);
  return units > SHADOW_STRUCTURED_MAX;
}

/** Shows the hook one comparison, unless it has no room for it or it is too large (dropped), or it is skipped (held, not
 * JSON-safe), counted. The held check reads the comparison as it is sent (foldableOf). */
function show(input: Record<string, unknown>, output: unknown, rowEntries?: RowEntries): void {
  try {
    if (!shadowRoom("analytics")) return;
    if (tooLarge(input)) return shadowSkipped("analytics", "large");
    if (!survivesJson(input)) return shadowSkipped("analytics");
    shadowed("analytics", input, output, (sent) => heldInShown(foldableOf(sent, rowEntries)));
  } catch {
    // The answer stands whatever the shadow does.
  }
}

/** planWithSimilarity, watched: what answers.ts plans with while `analytics` is shadowed. */
export async function planShadowed(context: PlanContext & { hint?: PlanHint; feedback?: readonly string[] }, index: Index | null): Promise<SimilarPlanOutcome> {
  const recording: Recording = { calls: [], failed: false };
  const model = context.model ? watchedModel(context.model, recording) : context.model;
  const watched = index ? watchedIndex(index, recording) : null;
  const shown = (output: unknown) => {
    try {
      if (recording.failed) return shadowSkipped("analytics", "planning-failed");
      const input = {
        kind: "plan", question: context.question, catalogs: context.catalogs, previous: context.previous, now: context.now, mode: context.mode,
        timezone: context.timezone ?? serverTimeZone(), hint: context.hint ?? null, feedback: context.feedback ?? null,
        model: Boolean(context.model), index: Boolean(index), calls: recording.calls,
      };
      show(input, output);
    } catch {
      // The answer stands whatever the shadow does.
    }
  };
  let outcome: SimilarPlanOutcome;
  try {
    outcome = await planWithSimilarity({ ...context, model, index: watched });
  } catch (error) {
    if (recording.thrown !== undefined && error === recording.thrown && error instanceof ModelError) {
      shown({ error: { status: error.status, category: error.category, message: error.message } });
    } else shadowSkipped("analytics", "planning-failed");
    throw error;
  }
  shown(outcome);
  return outcome;
}

/** compilePlan, shown: the compiled statement, or the PlatformError the plan was refused with. */
export function compileShadowed(compile: (plan: AnalyticsPlan, catalog: Catalog, now: number, maxRows: number) => CompiledPlan,
  plan: AnalyticsPlan, catalog: Catalog, now: number, maxRows: number): CompiledPlan {
  const input = { kind: "compile", plan, catalog, now, maxRows };
  let compiled: CompiledPlan;
  try {
    compiled = compile(plan, catalog, now, maxRows);
  } catch (error) {
    if (error instanceof PlatformError) show(input, { error: { status: error.status, message: error.message } });
    else shadowSkipped("analytics", "compile-failed");
    throw error;
  }
  show(input, compiled);
  return compiled;
}

/** render's input and answer, shown. */
export function showRender(input: {
  question: string; plan: unknown; catalog: Catalog; compiled: CompiledPlan;
  result: { columns: string[]; rows: unknown[][]; truncated: boolean; sql: string }; ignored?: string[]; interpreted?: unknown[];
}, answer: unknown, rowEntries: RowEntries): void {
  try {
    const { result } = input;
    const { parameters: _parameters, ...compiled } = input.compiled;
    const ignored = input.ignored ?? null;
    const interpreted = input.interpreted ?? null;
    show({
      kind: "render", question: input.question, plan: input.plan, catalog: input.catalog, compiled,
      result: { columns: result.columns, rows: result.rows, truncated: result.truncated, sql: result.sql }, ignored, interpreted,
    }, answer, rowEntries);
  } catch {
    // The answer stands whatever the shadow does.
  }
}
