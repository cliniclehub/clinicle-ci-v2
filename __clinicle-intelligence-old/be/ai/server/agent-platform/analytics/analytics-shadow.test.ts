// The `analytics` shadow (analytics-shadow.ts, Slice 5 step b): the engine answers exactly as without it, and the hook is
// shown each planning with its calls, each compiled plan and each answer's wording, or nothing.
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../../shared/redact.ts";
import { setShadowHook, type HeldCheck, type ShadowHook } from "../../shadow-hook.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError } from "../principal.ts";
import { foldsOf, normalizeSteps } from "./analytics-shadow.ts";
import { createAnalytics } from "./answers.ts";
import { clinicCatalog, clinicDefinition } from "./clinic.testkit.ts";
import { compilePlan } from "./compiler.ts";
import { exchangesOf } from "./model-exchanges.ts";
import { ModelError, ollamaJsonModel, type JsonModel } from "./ollama.ts";
import { clitic, normalize, type Catalog } from "./resolver.ts";
import { catalogDocs } from "./value-index.ts";

const NOW = Date.UTC(2026, 10, 18, 6, 0, 0);
const platform = { workspaceId: "ws", all: () => [{ name: "model" }, { name: "prompt_version" }], run: () => ({ changes: 0, lastInsertRowid: 0 }), get: () => undefined } as unknown as PlatformDb;

interface Shown { library: string; input: Record<string, unknown> & { kind: string; calls?: Array<Record<string, unknown>> }; output: Record<string, unknown> }

function watching(options: { throws?: boolean } = {}) {
  const shown: Shown[] = [];
  const skipped: string[] = [];
  const hook: ShadowHook = (library, input, output) => {
    if (options.throws) throw new Error("the hook failed");
    shown.push(JSON.parse(JSON.stringify({ library, input, output })) as Shown);
  };
  hook.wants = (library) => library === "analytics";
  hook.skipped = (_library, reason) => { skipped.push(reason ?? "held"); };
  setShadowHook(hook);
  return { shown, skipped };
}

/** ollama.ts's own model over replies given in order. */
function replying(contents: string[], sent: unknown[] = []): JsonModel {
  let at = 0;
  return ollamaJsonModel({ ollamaUrl: "http://127.0.0.1:11434", model: "qwen2.5:7b-instruct", timeoutMs: 5_000, contextTokens: 131_072 }, (async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)));
    const content = contents[Math.min(at++, contents.length - 1)]!;
    return new Response(JSON.stringify({ message: { content }, model: "qwen2.5:7b-instruct", done_reason: "stop", prompt_eval_count: 10, eval_count: 5 }));
  }) as unknown as typeof fetch);
}

const engine = (model: JsonModel | null, index: Parameters<typeof createAnalytics>[0]["index"] = null) => createAnalytics({
  platform, audit: { record: () => undefined } as never, sql: {} as never,
  settings: { get: () => ({ ollamaUrl: "", model: "", planner: "auto", timeoutMs: 5_000 }) } as never, model: () => model, index,
});

const VALID = JSON.stringify({ metric: "0/visits", valueIds: [], timePreset: "last_month", from: "", to: "", groupBy: "", series: "none", clarification: "" });

afterEach(() => setShadowHook(null));

describe("the analytics shadow", () => {
  it("shows a planning with every model attempt, the retry turn included, and answers as without it", async () => {
    const ask = (model: JsonModel) => engine(model).plan({ question: "frobnicate the gizmos", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "auto", model, timezone: "Asia/Amman" });
    const quiet: unknown[] = [];
    const off = await ask(replying(["not json", VALID], quiet));
    const { shown, skipped } = watching();
    const loud: unknown[] = [];
    const on = await ask(replying(["not json", VALID], loud));
    expect(on).toEqual(off);
    expect(loud).toEqual(quiet);
    expect(skipped).toEqual([]);
    expect(shown).toHaveLength(1);
    const [plan] = shown;
    expect(plan!.input).toMatchObject({ kind: "plan", question: "frobnicate the gizmos", mode: "auto", timezone: "Asia/Amman", model: true, index: false });
    const call = plan!.input.calls![0]!;
    expect(call).toMatchObject({ kind: "model", task: "planning", maxOutputTokens: 500, result: { model: "qwen2.5:7b-instruct" } });
    const exchanges = call.exchanges as Array<{ sent: Array<{ role: string; content: string }>; content: string }>;
    expect(exchanges.map(({ content }) => content)).toEqual(["not json", VALID]);
    expect(exchanges[0]!.sent).toEqual([]);
    expect(exchanges[1]!.sent).toEqual([{ role: "assistant", content: "not json" },
      { role: "user", content: "Your previous reply was rejected: Unexpected token 'o', \"not json\" is not valid JSON. Reply again with JSON that matches the schema." }]);
    expect(plan!.output).toEqual(JSON.parse(JSON.stringify(on)));
  });

  it("shows the model's two refused replies as the planner's error, which is still thrown", async () => {
    const model = replying(["nope", "[]"]);
    const { shown } = watching();
    const failed = await engine(model).plan({ question: "frobnicate", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ModelError);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.output).toEqual({ error: { status: 502, category: "invalid_output", message: (failed as Error).message } });
    expect((shown[0]!.input.calls![0]!.exchanges as unknown[])).toHaveLength(2);
  });

  it("shows nothing for a model that failed, counts it skipped, and the planner rejects with its own error", async () => {
    const boom = new ModelError(503, "unavailable", "The local model is unavailable: down.");
    const model: JsonModel = async () => { throw boom; };
    const { shown, skipped } = watching();
    await expect(engine(model).plan({ question: "frobnicate", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model })).rejects.toBe(boom);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["planning-failed"]);
  });

  it("keeps a model's synchronous throw synchronous, and a model that answers with no promise works alike", async () => {
    const boom = new Error("not configured");
    const throwing = (() => { throw boom; }) as unknown as JsonModel;
    const plain = ((call: { parse: (value: unknown) => unknown }) => ({ value: call.parse(JSON.parse(VALID)), model: "plain", attempts: 1 })) as unknown as JsonModel;
    const ask = (model: JsonModel) => engine(model).plan({ question: "frobnicate", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model });
    const off = await ask(plain);
    const offError = await ask(throwing).catch((error: unknown) => error);
    const { shown } = watching();
    expect(await ask(plain)).toEqual(off);
    expect(await ask(throwing).catch((error: unknown) => error)).toBe(offError);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.input.calls![0]).toMatchObject({ kind: "model", exchanges: null, result: { model: "plain" } });
  });

  it("shows the catalog search and the words it kept, and nothing when keeping one failed", async () => {
    const docs = catalogDocs(clinicCatalog);
    const cardiology = docs.find(({ ref }) => ref === "department_cardiology")!;
    const kept: string[] = [];
    const index = (fail: boolean) => ({
      search: async (phrases: readonly string[]) => ({ matches: phrases.map((phrase) => ({ phrase, hits: [{ doc: cardiology, vector: 0.6, keyword: 0, fused: 0.02 }], margin: 0.6 })), vectors: "used" as const, model: "qwen3-embedding:0.6b" }),
      suggest: (entry: { phrase: string }) => { if (fail) throw new Error("read-only"); kept.push(entry.phrase); },
    });
    const ask = (fail: boolean) => engine(null, index(fail)).plan({ question: "How many visits in cardio", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "deterministic", model: null, timezone: "Asia/Amman" });
    const off = await ask(false);
    const { shown, skipped } = watching();
    const on = await ask(false);
    expect(on).toEqual(off);
    expect(on).toMatchObject({ status: "planned", interpreted: [{ said: "cardio", as: "Cardiology" }] });
    expect(shown[0]!.input.calls!.map(({ kind }) => kind)).toEqual(["search", "suggest"]);
    await expect(ask(true)).rejects.toThrow("read-only");
    expect(shown).toHaveLength(1);
    expect(skipped).toEqual(["planning-failed"]);
    expect(kept).toEqual(["cardio", "cardio"]);
  });

  it("shows a compiled plan and a refusal, and the compiler answers or throws as without it", () => {
    const plan = { mappingSetId: "ms_clinic", metric: "no_show_rate", filters: [], time: { preset: "last_month" as const }, groupBy: "clinic", order: "asc" as const, limit: 1 };
    const off = compilePlan(plan, clinicCatalog, NOW, 100);
    const { shown } = watching();
    expect(compilePlan(plan, clinicCatalog, NOW, 100)).toEqual(off);
    expect(shown[0]).toMatchObject({ input: { kind: "compile", plan, now: NOW, maxRows: 100 }, output: { sql: off.sql, parameters: off.parameters } });
    expect(() => compilePlan({ ...plan, metric: "nothing" }, clinicCatalog, NOW)).toThrow(PlatformError);
    expect(shown[1]!.output).toEqual({ error: { status: 400, message: "nothing is not an approved metric." } });
    expect(shown[1]!.input.maxRows).toBe(200);
  });

  it("shows an answer's wording, skips one a held value could be rebuilt from, and one JSON cannot carry", async () => {
    const analytics = engine(null);
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "all_time" as const }, groupBy: "clinic" };
    const compiled = compilePlan(plan, clinicCatalog, NOW);
    const rows = Array.from({ length: 12 }, (_, at) => [`Clinic ${at}`, at]);
    const input = { question: "visits by clinic", plan, catalog: clinicCatalog, compiled, result: { columns: ["group_value", "value"], rows, truncated: false, sql: compiled.sql, executedAt: 0 } };
    const off = analytics.render(input as never);
    const { shown, skipped } = watching();
    expect(analytics.render(input as never)).toEqual(off);
    expect(shown.map(({ input: { kind } }) => kind)).toEqual(["render"]);
    const remove = addHeldSecretScrubber((text) => text.split("Clinic 11 11").join(HELD_SECRET_MASK));
    try {
      expect(analytics.render(input as never)).toEqual(off);
    } finally {
      remove();
    }
    expect(analytics.render({ ...input, result: { ...input.result, rows: [["a", Number.NaN]] } } as never).text).toContain("NaN");
    expect(analytics.render({ ...input, result: { ...input.result, rows: [["a", -0]] } } as never).text).toContain("-0");
    expect(shown).toHaveLength(1);
    expect(skipped).toEqual(["held", "held", "held"]);
  });

  it("shows a render of a metric whose filter is not a number without the compiled parameters render never reads", () => {
    const catalog = { ...clinicCatalog, mappingSetId: "ms_odd", definition: { ...clinicCatalog.definition, metrics: [
      ...clinicCatalog.definition.metrics!, { id: "long_waits", name: "Long waits", description: "", object: "dbo.ci_visits", aggregation: "count" as const,
        filters: [{ column: "wait_minutes", op: "gt" as const, values: ["abc"] }] }] } };
    const plan = { mappingSetId: "ms_odd", metric: "long_waits", filters: [], time: { preset: "all_time" as const } };
    const analytics = engine(null);
    const compiled = compilePlan(plan, catalog, NOW);
    expect(Object.values(compiled.parameters).some((value) => Number.isNaN(value))).toBe(true);
    const input = { question: "long waits", plan, catalog, compiled, result: { columns: ["value"], rows: [[3]], truncated: false, sql: compiled.sql, executedAt: 0 } };
    const off = analytics.render(input as never);
    const { shown, skipped } = watching();
    expect(analytics.render(input as never)).toEqual(off);
    expect(skipped).toEqual([]);
    expect(shown.map(({ input: { kind } }) => kind)).toEqual(["render"]);
    const { parameters: _parameters, ...rest } = compiled;
    expect(shown[0]!.input.compiled).toEqual(JSON.parse(JSON.stringify(rest)));
  });

  it("answers the same when a row it never lists is malformed, and skips that comparison", () => {
    const analytics = engine(null);
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "all_time" as const } };
    const compiled = compilePlan(plan, clinicCatalog, NOW);
    const input = { question: "visits", plan, catalog: clinicCatalog, compiled, result: { columns: ["value"], rows: [[5], null], truncated: false, sql: compiled.sql, executedAt: 0 } };
    const off = analytics.render(input as never);
    const remove = addHeldSecretScrubber((text) => text.split("zzunrelated").join(HELD_SECRET_MASK));
    const { shown, skipped } = watching();
    try {
      expect(analytics.render(input as never)).toEqual(off);
    } finally {
      remove();
    }
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held"]);
  });

  it("counts a compiler failure other than a refusal as skipped, and throws as without it", () => {
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: null, time: { preset: "today" } } as never;
    expect(() => compilePlan(plan, clinicCatalog, NOW)).toThrow(TypeError);
    const { shown, skipped } = watching();
    expect(() => compilePlan(plan, clinicCatalog, NOW)).toThrow(TypeError);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["compile-failed"]);
  });

  it("skips a planning whose question folds into a held value, and shows no part of it", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("password").join(HELD_SECRET_MASK));
    const { shown, skipped } = watching();
    try {
      await engine(null).plan({ question: "How many visits for PASSWORD today?", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "deterministic", model: null });
    } finally {
      remove();
    }
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held"]);
  });

  it("answers the same when the hook throws, and keeps no attempts while nothing is shadowed", async () => {
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "today" as const } };
    const off = compilePlan(plan, clinicCatalog, NOW);
    const calls: object[] = [];
    const model: JsonModel = (call) => { calls.push(call); return replying([VALID])(call); };
    await engine(model).plan({ question: "x", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model });
    expect(calls).toHaveLength(1);
    expect(exchangesOf(calls[0]!)).toBeUndefined();
    watching({ throws: true });
    expect(compilePlan(plan, clinicCatalog, NOW)).toEqual(off);
    expect(await engine(model).plan({ question: "x", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model })).toMatchObject({ status: "planned" });
  });

  it("plans with a model whose reply cannot be read as without the shadow, its error the same to the byte, and counts it skipped", async () => {
    const models: JsonModel[] = [
      (async () => null) as unknown as JsonModel,
      (async () => ({ get value() { throw new Error("getter"); }, model: "m", attempts: 1 })) as unknown as JsonModel,
    ];
    for (const model of models) {
      const ask = () => engine(model).plan({ question: "zzz qqq", catalogs: [clinicCatalog], previous: null, now: NOW, mode: "ollama", model });
      const outcome = (run: Promise<unknown>) => run.then((value) => ({ value }), (error: unknown) => ({ error: error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error) }));
      const off = await outcome(ask());
      const { shown, skipped } = watching();
      expect(await outcome(ask())).toEqual(off);
      expect(shown).toEqual([]);
      expect(skipped).toEqual(["planning-failed"]);
      setShadowHook(null);
    }
  });

  it("shows a hook with no room nothing, and leaves a hook that has room its held check to ask itself", () => {
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "today" as const } };
    const off = compilePlan(plan, clinicCatalog, NOW);
    const shown: Array<{ kind: unknown; held: ReturnType<HeldCheck> | null }> = [];
    const skipped: string[] = [];
    let room = false;
    let asked = 0;
    const hook: ShadowHook = (_library, input, _output, held) => { shown.push({ kind: (input as { kind: unknown }).kind, held: held ? held(JSON.parse(JSON.stringify(input))) : null }); };
    hook.wants = (library) => library === "analytics";
    hook.room = () => { asked += 1; return room; };
    hook.skipped = (_library, reason) => { skipped.push(reason ?? "held"); };
    setShadowHook(hook);
    expect(compilePlan(plan, clinicCatalog, NOW)).toEqual(off);
    expect(shown).toEqual([]);
    room = true;
    expect(compilePlan(plan, clinicCatalog, NOW)).toEqual(off);
    expect(asked).toBe(2);
    expect(shown).toEqual([{ kind: "compile", held: false }]);
    expect(skipped).toEqual([]);
  });

  it("folds a text as the port does: normalize's last step is normalize itself", () => {
    for (const text of ["How many VISITS by Clinic?", "عدد الزيارات ٢٠٢٥", "ﬁnal Ｃｌｉｎｉｃ café", "camelCaseWord", "dbo.[Odd]Name", "visits — 2026-11-01!", "", "ـالأطفال", "x\u{1F600}y"]) {
      expect(normalizeSteps(text).at(-1)).toBe(normalize(text));
      expect(foldsOf(text)).toContain(normalize(text));
    }
  });
});

describe("the analytics shadow's held-secret check", () => {
  const holding = (...values: string[]) => addHeldSecretScrubber((text) => values.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text));
  const removals: Array<() => void> = [];
  afterEach(() => { for (const remove of removals.splice(0)) remove(); });
  const ask = (question: string, more: Record<string, unknown> = {}, model: JsonModel | null = null, index: Parameters<typeof engine>[1] = null) =>
    engine(model, index).plan({ question, catalogs: [clinicCatalog], previous: null, now: NOW, mode: model ? "ollama" : "deterministic", model, timezone: "Asia/Amman", ...more } as never);

  // A question holding a held value only once folded as named, the way the port folds it.
  const FOLDED: Array<[string, string, string]> = [
    ["lower-cased", "visits for ZXQPASS", "zxqpass"],
    ["with camelCase split", "visits for zxqSecret", "zxq Secret"],
    ["with Arabic-Indic digits read", "visits for Zx٤٣٢١", "Zx4321"],
    ["with Persian digits read", "visits for Zx۴۳۲۱", "Zx4321"],
    ["decomposed (NFKD)", "visits for ｚｘ９１", "zx91"],
    ["without its marks", "visits for zxé91", "zxe91"],
    ["without tatweel", "visits for زـبون", "زبون"],
    ["with alef wasla as alef", "visits for ٱZx", "اzx"],
    ["with alef maksura as ya", "visits for Zxى", "zxي"],
    ["with ta marbuta as ha", "visits for زبونة", "زبونه"],
    ["with keheh as kaf", "visits for Zxک", "zxك"],
    ["spaced between Arabic and a digit", "visits for زبون5", "زبون 5"],
    ["spaced between a digit and Arabic", "visits for 5زبون", "5 زبون"],
    ["with punctuation as a space", "visits for zx,91", "zx 91"],
    ["stemmed", "visits for zxstudies", "zxstudy"],
    ["read with its clitic", "visits للزبون", "الزبون"],
    ["as an object key", "Zx91", "dbo.zx91"],
    ["with dots or underscores as spaces", "visits for Zx_91", "Zx 91"],
    ["with dots as spaces", "visits for Zx.91", "Zx 91"],
    ["with underscores as spaces", "visits for Zx.9_1", "Zx.9 1"],
    ["lower-cased before camelCase is split", "visits for ZxSecret .9", "zxsecret .9"],
  ];

  it.each(FOLDED)("skips a question holding a held value only %s", async (_how, question, held) => {
    expect(question).not.toContain(held);
    expect(foldsOf(question).some((fold) => fold.includes(held))).toBe(true);
    const seen = watching();
    await ask(question);
    expect(seen.shown).toHaveLength(1);
    removals.push(holding(held));
    const { shown, skipped } = watching();
    await ask(question);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held"]);
  });

  it("skips a compiling whose catalog holds a held value only as an object key, folded", () => {
    const plan = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "today" as const } };
    const catalog = { ...clinicCatalog, definition: { ...clinicDefinition, notes: { ZxKey91: true } } } as Catalog;
    const seen = watching();
    compilePlan(plan, catalog, NOW);
    expect(seen.shown).toHaveLength(1);
    removals.push(holding("zxkey91"));
    const { shown, skipped } = watching();
    compilePlan(plan, catalog, NOW);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held"]);
  });

  describe("a catalog's verdict, kept while the held secrets stay the same", () => {
    const plan = { mappingSetId: "ms_verdict", metric: "visits", filters: [], time: { preset: "today" as const } };
    const extraObject = { ...clinicDefinition.objects[0]!, name: "dbo.ci_more_visits" };
    const catalog = (version: number, objects = clinicDefinition.objects, held = false): Catalog => ({
      ...clinicCatalog, mappingSetId: "ms_verdict", version,
      definition: { ...clinicDefinition, objects, values: [...clinicDefinition.values!, ...held ? [{ id: "clinic_zx", object: clinicDefinition.objects[0]!.name, column: "clinic", canonical: "ZXHELD9 Clinic", aliases: [] }] : []] },
    });
    const holdingKnown = () => removals.push(addHeldSecretScrubber((text) => text.split("zxheld9").join(HELD_SECRET_MASK), () => ({ generation: 1, holds: true })));

    it("keeps a held verdict held", () => {
      holdingKnown();
      const { shown, skipped } = watching();
      for (let time = 0; time < 2; time += 1) compilePlan(plan as never, catalog(1, clinicDefinition.objects, true), NOW);
      expect(shown).toEqual([]);
      expect(skipped).toEqual(["held", "held"]);
    });

    it("finds again for another version of the catalog", () => {
      holdingKnown();
      const { shown, skipped } = watching();
      compilePlan(plan as never, catalog(2), NOW);
      compilePlan(plan as never, catalog(3, clinicDefinition.objects, true), NOW);
      expect(shown.map(({ input }) => input.kind)).toEqual(["compile"]);
      expect(skipped).toEqual(["held"]);
    });

    it("finds again for other objects granted", () => {
      holdingKnown();
      const { shown, skipped } = watching();
      compilePlan(plan as never, catalog(4), NOW);
      compilePlan(plan as never, catalog(4, [...clinicDefinition.objects, extraObject], true), NOW);
      expect(shown.map(({ input }) => input.kind)).toEqual(["compile"]);
      expect(skipped).toEqual(["held"]);
    });
  });

  it("holds the clitic's case in that fold alone", () => {
    const [, question, held] = FOLDED.find(([how]) => how === "read with its clitic")!;
    expect(foldsOf(question).filter((fold) => fold.includes(held))).toEqual([normalize(question).split(" ").map(clitic).join(" ")]);
  });

  it("skips a planning whose model reply parses to a held value, whether the reply was taken or refused", async () => {
    const escaped = "pass\\u0077ord";
    const taken = `{"note":"${escaped}",${VALID.slice(1)}`;
    const refused = `{"note":"${escaped}"}`;
    const seen = watching();
    await ask("frobnicate", {}, replying([taken]));
    await ask("frobnicate", {}, replying([refused, refused])).catch(() => undefined);
    expect(seen.shown).toHaveLength(2);
    expect(JSON.stringify(seen.shown)).not.toContain("password");
    removals.push(holding("password"));
    const { shown, skipped } = watching();
    expect(await ask("frobnicate", {}, replying([taken]))).toMatchObject({ status: "planned" });
    await expect(ask("frobnicate", {}, replying([refused, refused]))).rejects.toBeInstanceOf(ModelError);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held", "held"]);
  });

  it("skips a planning whose repair feedback, previous plan, hint or catalog search holds a held value once folded", async () => {
    removals.push(holding("zxqpass"));
    const [doc] = catalogDocs(clinicCatalog);
    const index = {
      search: async (phrases: readonly string[]) => ({
        matches: phrases.map((phrase) => ({ phrase, hits: [{ doc: { ...doc!, names: ["ZXQPASS"] }, vector: 0.3, keyword: 0, fused: 0.01 }], margin: null })),
        vectors: "used" as const, model: "qwen3-embedding:0.6b",
      }),
      suggest: () => undefined,
    };
    const { shown, skipped } = watching();
    await ask("How many visits", { feedback: ["Use the ZXQPASS column"] });
    await ask("and last month?", { previous: { mappingSetId: "ms_clinic", metric: "visits", filters: [{ column: "clinic", values: ["ZXQPASS"] }], time: { preset: "all_time" } } });
    await ask("How many visits", { hint: { mappingSetId: "ms_clinic", metricId: "ZXQPASS", source: "example" } });
    await ask("How many visits in cardio", {}, null, index);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held", "held", "held", "held"]);
  });

  it("skips a planning, a compiling and a wording whose catalog holds a held value once folded", async () => {
    removals.push(holding("zx91 clinic"));
    const catalog = { ...clinicCatalog, mappingSetId: "ms_held", definition: { ...clinicCatalog.definition,
      values: [...clinicCatalog.definition.values!, { id: "clinic_zx91", object: "dbo.ci_visits", column: "clinic", canonical: "Zx91 CLINIC", aliases: [] }] } };
    const plan = { mappingSetId: "ms_held", metric: "visits", filters: [], time: { preset: "all_time" as const }, groupBy: "clinic" };
    const { shown, skipped } = watching();
    await engine(null).plan({ question: "How many visits", catalogs: [catalog], previous: null, now: NOW, mode: "deterministic", model: null });
    const compiled = compilePlan(plan, catalog, NOW);
    engine(null).render({ question: "visits by clinic", plan, catalog, compiled, result: { columns: ["group_value", "value"], rows: [["a", 1]], truncated: false, sql: compiled.sql, executedAt: 0 } } as never);
    expect(shown).toEqual([]);
    expect(skipped).toEqual(["held", "held", "held"]);
  });

  it("skips a wording that would list a held entry past the ten it prints, a rate's or an empty label's, in either language", () => {
    const analytics = engine(null);
    const counts = { mappingSetId: "ms_clinic", metric: "visits", filters: [], time: { preset: "all_time" as const }, groupBy: "clinic" };
    const rates = { ...counts, metric: "no_show_rate" };
    const word = (plan: typeof counts, question: string, rows: unknown[][]) => {
      const compiled = compilePlan(plan, clinicCatalog, NOW);
      const columns = plan.metric === "no_show_rate" ? ["group_value", "numerator", "denominator"] : ["group_value", "value"];
      return analytics.render({ question, plan, catalog: clinicCatalog, compiled, result: { columns, rows, truncated: false, sql: compiled.sql, executedAt: 0 } } as never);
    };
    const filler = Array.from({ length: 11 }, (_, at) => [`Clinic ${at}`, at, at + 1]);
    const cases: Array<[string, typeof counts, string, unknown[][]]> = [
      ["Zx11 no", rates, "no-show rate by clinic", [...filler, ["Zx11", 1, 0]]],
      ["Zx11 لا", rates, "نسبة الغياب حسب العيادة", [...filler, ["Zx11", 1, 0]]],
      ["(none) 11", counts, "visits by clinic", [...filler, [null, 11]]],
      ["(فارغ) 11", counts, "الزيارات حسب العيادة", [...filler, [null, 11]]],
    ];
    for (const [held, plan, question, rows] of cases) {
      const seen = watching();
      const off = word(plan, question, rows);
      expect(off.text).not.toContain(held);
      expect(seen.shown.map(({ input: { kind } }) => kind)).toEqual(["compile", "render"]);
      const remove = holding(held);
      const { shown, skipped } = watching();
      try {
        expect(word(plan, question, rows)).toEqual(off);
      } finally {
        remove();
      }
      expect(shown.map(({ input: { kind } }) => kind)).toEqual(["compile"]);
      expect(skipped).toEqual(["held"]);
    }
  });

  it("looks at nothing while no held secret is, and keeps a catalog's verdict until one is added", async () => {
    const scrubbed: string[] = [];
    const held = { generation: 1, holds: false, values: ["zzunrelated"] };
    removals.push(addHeldSecretScrubber((text) => {
      scrubbed.push(text);
      return held.values.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text);
    }, () => ({ generation: held.generation, holds: held.holds })));
    const { shown, skipped } = watching();
    await ask("How many visits last month");
    expect(scrubbed).toEqual([]);
    held.holds = true;
    held.generation = 2;
    await ask("How many visits last month");
    expect(scrubbed).toContain("amman central clinic");
    scrubbed.length = 0;
    await ask("How many visits yesterday");
    expect(scrubbed).toContain("how many visits yesterday");
    expect(scrubbed).not.toContain("amman central clinic");
    held.values.push("amman central clinic");
    held.generation = 3;
    await ask("How many visits yesterday");
    expect(shown).toHaveLength(3);
    expect(skipped).toEqual(["held"]);
  });

  it("keeps no catalog verdict while a scrubber cannot say what it holds", async () => {
    const scrubbed: string[] = [];
    removals.push(addHeldSecretScrubber((text) => { scrubbed.push(text); return text; }));
    watching();
    await ask("How many visits last month");
    await ask("How many visits yesterday");
    expect(scrubbed.filter((text) => text === "amman central clinic")).toHaveLength(2);
  });
});
