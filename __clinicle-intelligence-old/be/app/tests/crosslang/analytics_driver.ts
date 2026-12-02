// Runs the Node server's own analytics engine (agent-platform/analytics) over the cases test_analytics_parity.py sends,
// with the `analytics` shadow on, and keeps what analytics-shadow.ts shows (Slice 5 step b): each planning with every
// call it made, each compiled plan, each answer's wording. Node's own pipeline is the oracle the Python port
// (clinicle_app/analytics) is checked against; each case also runs with no shadow, and must come out the same.
//
// A case plans one question through createAnalytics' own `plan` (planWithSimilarity), compiles the plan with
// compilePlan, and words rows through createAnalytics' `render`. The local model is ollama.ts's own JSON model over a
// scripted `fetch` (its replies chosen by the case's policy from the request Node sent: a valid plan, a clarification,
// JSON that does not parse, JSON the schema refuses, so the retry turn and the invalid_output error both occur), or a
// JsonModel that returns values itself. The catalog search index answers with seeded scores over the catalogs' own
// entries (catalogDocs), at the thresholds similarity.ts compares and around them. Rows are seeded for the compiled
// shape: counts, rates, ties at a ranking's limit, strings, nulls, ISO midnights, long labels.
//
// The request may also carry function-level inputs: texts for JSON.parse's error message, numbers for the answer's two
// number formats, and values for the model's reply schema, answered as Node answers them.
import { readFileSync } from "node:fs";

import { createAnalytics } from "../../../ai/server/agent-platform/analytics/answers.ts";
import { compilePlan } from "../../../ai/server/agent-platform/analytics/compiler.ts";
import { ollamaJsonModel, type JsonModel } from "../../../ai/server/agent-platform/analytics/ollama.ts";
import type { Catalog } from "../../../ai/server/agent-platform/analytics/resolver.ts";
import { catalogDocs, type IndexDoc, type IndexHit } from "../../../ai/server/agent-platform/analytics/value-index.ts";
import type { PlatformDb } from "../../../ai/server/agent-platform/db.ts";
import { setShadowHook, type ShadowHook } from "../../../ai/server/shadow-hook.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../../ai/shared/redact.ts";
import { z } from "zod";

interface ModelPolicy { kind: "ollama" | "value"; seed: number; replies: string[]; model?: string; contextTokens?: number }
interface IndexPolicy { seed: number; vectors: "used" | "off" | "unavailable"; model: string | null; shape: string }
interface Case {
  catalogs: number[]; question: string; previous: unknown; now: number; mode: "deterministic" | "auto" | "ollama"; timezone?: string;
  hint?: { mappingSetId: string; metricId: string; source: "example" | "retrieval" }; feedback?: string[];
  model: ModelPolicy | null; index: IndexPolicy | null; maxRows: number; rows: { seed: number; kind: string }; held?: string[];
}
interface Request {
  catalogs: Catalog[]; cases: Case[];
  functions?: { json: string[]; numbers: number[]; replies: Array<{ ids: [string[], string[], string[]]; value: unknown }> };
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;

/** mulberry32, so a case's choices are the same on every run. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const TIME = ["today", "yesterday", "this_week", "last_week", "this_month", "last_month", "last_7_days", "last_30_days", "all_time", "none"];
const DATES = ["2026-01-01", "2025-12-31", "2026-11-17", "0099-02-03", "9999-12-31", "2026-02-29", "2026-13-40", "2024-02-29"];

/** A reply to a planning request, written as the policy's mode says, from what the request offers. */
function reply(mode: string, format: Record<string, unknown>, random: () => number): string {
  const properties = (format.properties ?? {}) as Record<string, { enum?: string[] }>;
  const metrics = (properties.metric?.enum ?? [""]).filter(Boolean);
  const values = ((properties.valueIds as { items?: { enum?: string[] } } | undefined)?.items?.enum ?? []);
  const columns = (properties.groupBy?.enum ?? [""]).filter(Boolean);
  const valid = (): Record<string, unknown> => {
    const preset = pick(random, TIME);
    const plan: Record<string, unknown> = {
      metric: metrics.length ? pick(random, metrics) : "",
      valueIds: values.length ? Array.from({ length: Math.floor(random() * 3) }, () => pick(random, values)) : [],
      timePreset: preset,
      from: preset === "none" && random() < 0.7 ? pick(random, DATES) : "",
      to: preset === "none" && random() < 0.7 ? pick(random, DATES) : "",
      groupBy: columns.length && random() < 0.4 ? pick(random, columns) : "",
      series: pick(random, ["none", "none", "day", "week", "month"]),
      clarification: "",
    };
    if (random() < 0.6) plan.rank = pick(random, ["none", "highest", "lowest"]);
    if (random() < 0.15) plan.metric = pick(random, ["", ...metrics]);
    return plan;
  };
  const text = JSON.stringify(valid());
  switch (mode) {
    case "valid": return text;
    case "padded": return ` \n\t${text}\r\n `;
    case "clarify": return JSON.stringify({ ...valid(), metric: "", clarification: pick(random, ["Which clinic do you mean?", "أيّ عيادة تقصد؟", "Do you mean visits or revenue?"]) });
    case "empty": return JSON.stringify({ ...valid(), metric: "", clarification: "" });
    case "dup": return text.replace(/^\{/u, '{"metric":"nothing",');
    case "escaped": return text.replace(/"metric":"([^"]*)"/u, (_, id: string) => `"metric":"${[...id].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`);
    case "extra": return JSON.stringify({ note: "ok", ...valid(), "__proto__": { x: 1 }, 10: "ten" });
    // JSON.parse refuses these.
    case "fenced": return `\`\`\`json\n${text}\n\`\`\``;
    case "prose": return `Here is the plan: ${text}`;
    case "cut": return text.slice(0, Math.max(1, Math.floor(random() * text.length)));
    case "nothing": return "";
    case "single": return text.replace(/"/gu, "'");
    case "trailing": return text.replace(/\}$/u, ",}");
    case "lines": return text.replace(/,/gu, ",\r\n  ").replace(/:"[^"]*"/u, ": tru");
    case "control": return text.replace(/"metric":"/u, "\"metric\":\"\u0001");
    case "badescape": return text.replace(/"metric":"/u, "\"metric\":\"\\x");
    case "badunicode": return text.replace(/"metric":"/u, "\"metric\":\"\\u12g4");
    case "number": return pick(random, ["-", "01", "1.", "1e+", "-x", "[1e]", "{\"a\":01}"]);
    case "special": return pick(random, ["NaN", "undefined", "Infinity", "[object Object]", "nul", "tru", "falsy"]);
    case "astral": return `${String.fromCodePoint(0x1F600)}${text}`;
    case "colon": return text.replace(/"valueIds":/u, "\"valueIds\" ");
    case "colon2": return text.replace(/"from":/u, "\"from\" ");
    case "deep": return `${"[".repeat(2500)}${"]".repeat(2500)}`;
    // Past the 2,000 units ollama.ts keeps of a refused reply, cut through a surrogate pair.
    case "astral-garbage": return `x${String.fromCodePoint(0x1F600).repeat(1500)}`;
    // The schema refuses these.
    case "wrong-enum": return JSON.stringify({ ...valid(), metric: "9/none", timePreset: "someday", series: "year" });
    case "missing": { const plan = valid(); delete plan.clarification; delete plan.series; return JSON.stringify(plan); }
    case "types": return JSON.stringify({ ...valid(), from: 2026, to: null, valueIds: "0/x", groupBy: false, clarification: ["no"] });
    case "long": return JSON.stringify({ ...valid(), from: "2026-01-01T00:00", clarification: "x".repeat(301), valueIds: Array.from({ length: 11 }, () => values[0] ?? "v") });
    case "lengths": return JSON.stringify({ ...valid(), from: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"], to: { length: 50 }, clarification: { length: "9" } });
    case "astral-long": return JSON.stringify({ ...valid(), clarification: String.fromCodePoint(0x1F600).repeat(160), to: String.fromCodePoint(0x1F600).repeat(6) });
    case "top-array": return JSON.stringify([valid()]);
    case "top-null": return "null";
    case "bad-values": return JSON.stringify({ ...valid(), valueIds: [values[0] ?? "x", "nope", 3] });
    // A held value ("password") the reply holds only once parsed, in a key the schema drops, or in a reply it refuses.
    case "held-note": return `{"note":"pass\\u0077ord",${text.slice(1)}`;
    case "held-refused": return `{"note":"pass\\u0077ord"}`;
    default: return text;
  }
}

function scriptedFetch(policy: ModelPolicy, log: string[]): typeof fetch {
  const random = generator(policy.seed);
  let attempt = 0;
  return (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { format: Record<string, unknown> };
    log.push(String(init?.body));
    const mode = policy.replies[Math.min(attempt, policy.replies.length - 1)] ?? "valid";
    attempt += 1;
    const content = reply(mode, body.format, random);
    const answer: Record<string, unknown> = { message: { content }, done_reason: "stop", prompt_eval_count: 120, eval_count: 40 };
    if (policy.model !== undefined) answer.model = policy.model;
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

/** A JsonModel that is not ollama.ts's: it returns the parsed value itself. */
function valueModel(policy: ModelPolicy, log: string[]): JsonModel {
  const random = generator(policy.seed);
  return (async (call) => {
    log.push(JSON.stringify({ system: call.system, user: call.user, task: call.task, maxOutputTokens: call.maxOutputTokens }));
    const mode = policy.replies[0] ?? "valid";
    const value = JSON.parse(reply(mode === "valid" || mode === "clarify" || mode === "empty" ? mode : "valid", call.format, random)) as unknown;
    return { value: call.parse(value), model: policy.model ?? "custom:1b", attempts: 1 };
  }) as JsonModel;
}

function scriptedIndex(policy: IndexPolicy, log: string[]) {
  const random = generator(policy.seed);
  return {
    async search(phrases: readonly string[], catalogs: readonly Catalog[]) {
      log.push(JSON.stringify({ search: phrases }));
      if (policy.shape === "throw") throw new Error("the vector database did not answer");
      const docs = catalogs.flatMap(catalogDocs);
      const asked = [...new Set(phrases.map((phrase) => phrase.trim().slice(0, 120)).filter(Boolean))].slice(0, 6);
      if (policy.shape === "empty" || !docs.length) return { matches: [], vectors: policy.vectors, model: policy.model };
      const matches = asked.map((phrase) => {
        const related = (doc: IndexDoc) => doc.names.some((name) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((word) => word.length >= 4
          && phrase.length >= 4 && (word.startsWith(phrase.slice(0, 4)) || phrase.startsWith(word.slice(0, 4)))));
        const chosen = new Map<number, IndexDoc>();
        const preferred = docs.findIndex((doc) => doc.kind === "value" && related(doc));
        if (preferred >= 0 && policy.shape !== "keyword") chosen.set(preferred, docs[preferred]!);
        const count = 1 + Math.floor(random() * 8);
        for (let tries = 0; chosen.size < count && tries < 40; tries++) { const at = Math.floor(random() * docs.length); chosen.set(at, docs[at]!); }
        const edges = [0.45, 0.42, 0.5, 0.39, 0.44999999999999996, 0.47, 0.6, 0.41];
        // Hits met each similarity threshold exactly: the closest a hit may sit below the best one, and the profiles'
        // confidence and suggestion levels.
        const top = policy.shape === "ties" ? pick(random, [0.5, 0.48, 0.56, 0.6]) : 0;
        const ties = [top - 0.06, top - 0.06, 0.45, 0.42];
        const hits: IndexHit[] = [...chosen.values()].map((doc, position) => {
          const lead = position === 0 && preferred >= 0;
          const vector = policy.shape === "keyword" || policy.vectors !== "used" ? null
            : policy.shape === "edges" ? pick(random, edges)
              : policy.shape === "ties" ? (lead ? top : pick(random, ties))
              : lead && policy.shape === "close" ? 0.5 + random() * 0.2
                : lead && policy.shape === "clear" ? pick(random, [0.45, 0.46, 0.5, 0.62, 0.7])
                  : policy.shape === "clear" ? pick(random, [0.3, 0.4, 0.41, 0.45, 0.452]) : Number((0.2 + random() * 0.4).toFixed(3));
          const keyword = random() < 0.5 ? 0 : Number((random() * 3).toFixed(2));
          return { doc, vector, keyword, fused: Number((1 / (60 + position + 1) + (keyword ? 1 / 61 : 0)).toFixed(6)) };
        }).sort((a, b) => b.fused - a.fused);
        const ordered = hits.map(({ vector }) => vector).filter((vector): vector is number => vector !== null).sort((a, b) => b - a);
        return { phrase, hits, margin: ordered.length > 1 ? ordered[0]! - ordered[1]! : ordered[0] ?? null };
      });
      return { matches, vectors: policy.vectors, model: policy.model };
    },
    suggest(entry: { doc: IndexDoc; phrase: string; score: number | null; how: string }) {
      log.push(JSON.stringify({ suggest: entry.phrase, ref: entry.doc.ref, how: entry.how }));
      if (policy.shape === "suggest-throw") throw new Error("the alias store is read-only");
    },
  };
}

const LABELS = ["Amman Central Clinic", "Irbid North Clinic", "Cardiology", "عيادة عمان", "", "x".repeat(130), `x${String.fromCodePoint(0x1F600).repeat(60)}`,
  String.fromCodePoint(0x1F600).repeat(55), "2026-11-03T00:00:00.000Z",
  "2026-11-03T00:00:00Z", "2026-11-03T07:00:00Z", "2026-11-03", "Pediatrics", "telehealth", "no_show"];
const FIGURES = [0, 1, 2, 3, 7, 10, 12.5, 1.005, 0.125, 2.675, 1234567.891, -3, 99.995, 1e21, 0.1 + 0.2, 1 / 3, 42];

function cell(random: () => number, kind: string): unknown {
  if (kind === "weird") return pick(random, [null, "12.50", "abc", true, false, "", " 7 ", "0x10", "1e3", 5, "Infinity"]);
  if (kind === "nulls" && random() < 0.4) return null;
  return pick(random, FIGURES);
}

function rows(compiled: ReturnType<typeof compilePlan>, policy: Case["rows"]): { columns: string[]; rows: unknown[][]; truncated: boolean; sql: string } {
  const random = generator(policy.seed);
  const ratio = /AS numerator/u.test(compiled.sql);
  const measures = ratio ? ["numerator", "denominator"] : ["value"];
  const sql = `${compiled.sql} /* row filter */`;
  if (compiled.shape === "value" || compiled.shape === "ratio") {
    const columns = /AS unknown_before/u.test(compiled.sql) ? ["value", "unknown_before"] : measures;
    if (policy.kind === "empty") return { columns, rows: [], truncated: false, sql };
    return { columns, rows: [columns.map(() => cell(random, policy.kind))], truncated: false, sql };
  }
  const columns = [compiled.shape === "series" ? "period" : "group_value", ...measures];
  // Twelve labelled rows: render builds "Clinic 11 11" but prints only the first ten entries; the twelfth may be a rate
  // with no denominator ("Zx11 no rate") or have no label ("(none) 11").
  if (policy.kind === "held") return { columns, rows: Array.from({ length: 12 }, (_, at) => [`Clinic ${at}`, ...measures.map(() => at)]), truncated: false, sql };
  if (policy.kind === "held-norate" || policy.kind === "held-none") {
    const filler = Array.from({ length: 11 }, (_, at) => [`Clinic ${at}`, ...measures.map((_, index) => at + index)]);
    const last = policy.kind === "held-none" ? [null, ...measures.map(() => 11)] : ["Zx11", ...measures.map((_, index) => (index ? 0 : 1))];
    return { columns, rows: [...filler, last], truncated: false, sql };
  }
  const count = policy.kind === "empty" ? 0 : policy.kind === "many" ? 12 + Math.floor(random() * 30) : Math.floor(random() * 14);
  const tie = pick(random, FIGURES);
  const out = Array.from({ length: count }, (_, index) => [
    policy.kind === "nulls" && random() < 0.2 ? null : compiled.shape === "series" ? `2026-${String(1 + (index % 12)).padStart(2, "0")}-01T00:00:00.000Z` : `${pick(random, LABELS)}${index % 3 ? "" : ` ${index}`}`,
    ...measures.map(() => policy.kind === "ties" ? tie : cell(random, policy.kind)),
  ]);
  return { columns, rows: out, truncated: random() < 0.2, sql };
}

const fakePlatform = { workspaceId: "ws_parity", all: () => [{ name: "model" }, { name: "prompt_version" }], run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => undefined } as unknown as PlatformDb;

type Shown = { library: string; input: unknown; output: unknown };

async function run(entry: Case, shadow: boolean) {
  const shows: string[] = [];
  const skips: string[] = [];
  const log: string[] = [];
  const hook: ShadowHook = (library, input, output) => { shows.push(JSON.stringify({ library, input, output } satisfies Shown)); };
  hook.wants = (library) => library === "analytics";
  hook.skipped = (library, reason) => { skips.push(`${library}:${reason ?? "held"}`); };
  setShadowHook(shadow ? hook : null);
  const removers = (entry.held ?? []).map((value) => addHeldSecretScrubber((text) => text.split(value).join(HELD_SECRET_MASK)));
  try {
    const catalogs = entry.catalogs.map((index) => request.catalogs[index]!);
    const model = entry.model === null ? null : entry.model.kind === "value" ? valueModel(entry.model, log)
      : ollamaJsonModel({ ollamaUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b-instruct", timeoutMs: 60_000, contextTokens: entry.model.contextTokens ?? 131_072 },
        scriptedFetch(entry.model, log));
    const index = entry.index ? scriptedIndex(entry.index, log) : null;
    const analytics = createAnalytics({
      platform: fakePlatform, audit: { record: () => undefined } as never, sql: {} as never,
      settings: { get: () => ({ ollamaUrl: "", model: "", planner: entry.mode, timeoutMs: 60_000 }) } as never,
      model: () => model, index,
    });
    let outcome: unknown;
    // The graph passes a hint and repair feedback through `plan` to the planner underneath, as here.
    const passed: Record<string, unknown> = { ...(entry.hint ? { hint: entry.hint } : {}), ...(entry.feedback ? { feedback: entry.feedback } : {}) };
    try {
      outcome = await analytics.plan({
        question: entry.question, catalogs, previous: entry.previous as never, now: entry.now, mode: entry.mode, model,
        ...(entry.timezone ? { timezone: entry.timezone } : {}), ...passed,
      } as Parameters<typeof analytics.plan>[0]);
    } catch (error) {
      return { shows, skips, log, result: JSON.stringify({ planError: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }) };
    }
    const planned = outcome as { status: string; plan?: { mappingSetId: string }; ignored?: string[]; interpreted?: unknown[] };
    if (planned.status !== "planned" || !planned.plan) return { shows, skips, log, result: JSON.stringify({ outcome }) };
    const catalog = catalogs.find(({ mappingSetId }) => mappingSetId === planned.plan!.mappingSetId)!;
    let compiled: ReturnType<typeof compilePlan>;
    try {
      compiled = compilePlan(planned.plan as never, catalog, entry.now, entry.maxRows);
    } catch (error) {
      return { shows, skips, log, result: JSON.stringify({ outcome, compileError: error instanceof Error ? error.message : String(error) }) };
    }
    const result = rows(compiled, entry.rows);
    const answer = analytics.render({ question: entry.question, plan: planned.plan as never, catalog, compiled, result: { ...result, executedAt: 0 } as never,
      ...(planned.ignored ? { ignored: planned.ignored } : {}), ...(planned.interpreted ? { interpreted: planned.interpreted as never } : {}) });
    return { shows, skips, log, result: JSON.stringify({ outcome, compiled, answer }) };
  } finally {
    for (const remove of removers) remove();
    setShadowHook(null);
  }
}

function functions(input: NonNullable<Request["functions"]>) {
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
  const choice = (ids: string[]) => z.enum(["", ...ids] as [string, ...string[]]);
  return {
    json: input.json.map((text) => { try { JSON.parse(text); return null; } catch (error) { return (error as Error).message; } }),
    numbers: input.numbers.map((value) => [number.format(value), percent.format(value)]),
    replies: input.replies.map(({ ids: [metrics, values, columns], value }) => {
      const schema = z.object({
        metric: choice(metrics),
        valueIds: values.length ? z.array(z.enum(values as [string, ...string[]])).max(10) : z.array(z.string()).max(0),
        timePreset: z.enum([...TIME.slice(0, 9), "none"] as [string, ...string[]]), from: z.string().max(10), to: z.string().max(10), groupBy: choice(columns),
        series: z.enum(["none", "day", "week", "month"]), rank: z.enum(["none", "highest", "lowest"]).optional(), clarification: z.string().max(300),
      });
      const parsed = schema.safeParse(value);
      return { schema: JSON.stringify(z.toJSONSchema(schema)), ...(parsed.success ? { value: JSON.stringify(parsed.data) } : { error: parsed.error.message }) };
    }),
  };
}

const cases = [];
for (const entry of request.cases) {
  const on = await run(entry, true);
  const off = await run(entry, false);
  cases.push({ shows: on.shows, skips: on.skips, result: on.result, same: on.result === off.result && JSON.stringify(on.log) === JSON.stringify(off.log), offSkips: off.skips.length });
}
process.stdout.write(JSON.stringify({ cases, ...(request.functions ? { functions: functions(request.functions) } : {}) }));
