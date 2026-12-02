import { z } from "zod";

import type { AnalyticsSettings } from "../../../shared/agent-platform.ts";
import { heldSecretsState, maskHeldAfter, scrubHeldSecrets } from "../../../shared/redact.ts";
import type { Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import { exchangesOf } from "./model-exchanges.ts";
import { isTimeZone, serverTimeZone } from "./time.ts";

/** `timezone` is the zone a person's "today" is in when a catalog object names none: the server's own zone unless set. */
export const DEFAULT_SETTINGS: AnalyticsSettings = { ollamaUrl: "http://127.0.0.1:11434", model: "", planner: "auto", timeoutMs: 120_000, timezone: serverTimeZone() };

const modelName = z.string().trim().max(120).regex(/^[\w.:/-]*$/u, "Use a model name such as qwen2.5:7b-instruct.");
const settingsInput = z.object({
  ollamaUrl: z.string().max(200),
  model: modelName,
  planner: z.enum(["deterministic", "auto", "ollama"]),
  timeoutMs: z.number().int().min(5_000).max(600_000),
  timezone: z.string().trim().max(64).refine(isTimeZone, "Use an IANA time zone, for example Asia/Amman.").optional(),
  /** The context window each model call is given (Ollama's `num_ctx`). */
  contextTokens: z.number().int().min(2_048).max(131_072).optional(),
  /** A model per task; a task without one uses `model`. */
  models: z.object({ semantic: modelName, clarification: modelName, planning: modelName, repair: modelName }).partial().strict().optional(),
  embeddingModel: modelName.optional(),
}).strict();

/** What a question is prefixed with for an embedding model that takes an instruction. Measured on qwen3-embedding:0.6b
 * over glossary entries: without it a right match (0.56 at the lowest) and an unrelated question (0.64 at the highest)
 * overlap; with it they separate (0.60 to 0.76 against at most 0.46). Entries themselves are embedded as they are. */
export const GLOSSARY_QUERY_INSTRUCTION = "Instruct: Given a business question, retrieve the glossary entry that defines what it asks about\nQuery: ";

/** Embeddings from the same loopback Ollama, for the glossary's search index. Null when no model is set or it fails:
 * retrieval then matches words only. Only glossary text (names, definitions, question patterns) and the question being
 * looked up are ever embedded. */
export function ollamaEmbedder(settings: () => Pick<AnalyticsSettings, "ollamaUrl" | "embeddingModel">, send: typeof fetch = fetch) {
  return async (texts: string[], kind: "passage" | "query" = "passage"): Promise<{ model: string; vectors: number[][] } | null> => {
    const { ollamaUrl, embeddingModel } = settings();
    const chat = loopbackChatUrl(ollamaUrl);
    if (!chat || !embeddingModel || !texts.length) return null;
    const prefix = kind === "query" && /^qwen3-embedding/iu.test(embeddingModel) ? GLOSSARY_QUERY_INSTRUCTION : "";
    // Security invariant: a value the server holds (a saved password, a one-time code) never leaves Node. The callers
    // leave out or mask a text holding one (retrieval.ts), but this is the point of sending, so it masks what is held
    // now as well, before the text is cut to length (so no part of one is sent), and sends none of a masked text that a
    // value ran into from the instruction (maskHeldAfter). With nothing held the request is byte for byte what it was.
    const input = texts.map((text) => scrubHeldSecrets(prefix + maskHeldAfter(prefix, scrubHeldSecrets(text).slice(0, 2_000))));
    try {
      const response = await send(new URL("/api/embed", chat).href, {
        method: "POST", headers: { "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ model: embeddingModel, truncate: true, input }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`The embedding model answered ${response.status}`); }
      const body = await response.json() as { embeddings?: unknown };
      const vectors = Array.isArray(body.embeddings) ? body.embeddings as number[][] : [];
      if (vectors.length !== texts.length || !vectors.every((vector) => Array.isArray(vector) && vector.length > 0 && vector.every((value) => typeof value === "number" && Number.isFinite(value)))) throw new Error("The embedding model returned something that is not one vector per text");
      return { model: embeddingModel, vectors };
    } catch (error) {
      // A model that is down is a failure the caller records and retries, never "there was nothing to embed".
      throw new Error(error instanceof Error && /embedding model/u.test(error.message) ? error.message : `The embedding model at ${new URL(chat).host} did not answer (${error instanceof Error ? error.name : "error"})`);
    }
  };
}

/** The `/api/chat` endpoint of a loopback Ollama URL, or null. Credentials, paths and query strings are refused. */
export function loopbackChatUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
    if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
    return new URL("/api/chat", url.origin).href;
  } catch {
    return null;
  }
}

export function createAnalyticsSettings(deps: { platform: PlatformDb; audit: Audit; now?: () => number }) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  return {
    get(): AnalyticsSettings {
      const row = platform.get<{ value_json: string }>("SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'analytics'", platform.workspaceId);
      return row ? { ...DEFAULT_SETTINGS, ...(JSON.parse(row.value_json) as Partial<AnalyticsSettings>) } : DEFAULT_SETTINGS;
    },
    save(input: unknown, actor: Principal): AnalyticsSettings {
      const parsed = settingsInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, parsed.error.issues[0]?.message ?? "Check the analytics settings.");
      if (!loopbackChatUrl(parsed.data.ollamaUrl)) throw new PlatformError(400, "Use a local Ollama address such as http://127.0.0.1:11434.");
      platform.run(`INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) VALUES (?, 'analytics', ?, ?, ?)
        ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE platform_settings.workspace_id = :ws`,
      platform.workspaceId, JSON.stringify(parsed.data), principalLabel(actor), now());
      audit.record({ actor, action: "analytics.settings", targetKind: "settings", targetId: "analytics", outcome: "allowed", detail: { model: parsed.data.model, planner: parsed.data.planner } });
      return parsed.data;
    },
  };
}

export type AnalyticsSettingsStore = ReturnType<typeof createAnalyticsSettings>;

/** What a model call is for; each task may use its own model (`AnalyticsSettings.models`), else the default one. */
export type ModelTask = "semantic" | "clarification" | "planning" | "repair";

export interface JsonModelCall<T> {
  system: string;
  user: string;
  /** JSON Schema given to Ollama as `format`; the reply is still validated with `parse`. */
  format: Record<string, unknown>;
  parse: (value: unknown) => T;
  signal?: AbortSignal;
  task?: ModelTask;
  /** The most tokens the reply may take (`num_predict`); 2,048 when absent. */
  maxOutputTokens?: number;
}

export interface ModelUsage { promptTokens: number; outputTokens: number; ms: number; calls: number }

/** One structured completion. Returns the validated value and the model that produced it, or throws. */
export type JsonModel = <T>(call: JsonModelCall<T>) => Promise<{ value: T; model: string; attempts: number; usage?: ModelUsage }>;

/** Why a model call failed. Only `invalid_output` is worth asking again; a prompt that does not fit never is. */
export type ModelFailure = "not_configured" | "unavailable" | "timeout" | "http" | "context_overflow" | "truncated" | "invalid_output" | "held";

export class ModelError extends PlatformError {
  readonly category: ModelFailure;
  constructor(status: number, category: ModelFailure, message: string) {
    super(status, message);
    this.category = category;
  }
}

export const DEFAULT_CONTEXT_TOKENS = 8_192;
const DEFAULT_OUTPUT_TOKENS = 2_048;

/** A deliberately high estimate of a prompt's tokens (JSON and Arabic tokenize worse than English prose). */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3);

/** A JSON string escape: `\"`, `\\`, `\n` and the like, or `\u` and four hex digits. */
const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/gu;
const ESCAPED: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

const unescaped = (text: string) => text.replace(JSON_ESCAPE, (_match, hex: string | undefined, char: string) => hex ? String.fromCharCode(Number.parseInt(hex, 16)) : ESCAPED[char] ?? char);
/** How many escapes deep a held value is looked for. JSON written in JSON doubles its backslashes each time, so no
 * real text goes near it; only text made of chained `\u005c` does. */
const ESCAPE_DEPTH = 64;

/** Whether `text` holds a held value written as JSON writes it, however many times over (a prompt is mostly
 * `JSON.stringify` of catalogs and questions, so a held password with a quote or a backslash in it is in the prompt
 * escaped, where masking it as it is finds nothing). Text escaped deeper than ESCAPE_DEPTH cannot be told, so it counts
 * as holding one while any value is held. Costs at most ESCAPE_DEPTH passes of the text. `found`: how each unescaped
 * text is looked at (the masking, unless a caller also looks for other layouts). */
export function heldBehindEscapes(text: string, found = (plain: string) => scrubHeldSecrets(plain) !== plain): boolean {
  let plain = text;
  for (let depth = 0; plain.includes("\\"); depth++) {
    const next = unescaped(plain);
    if (next === plain) return false;
    if (depth === ESCAPE_DEPTH) return heldSecretsState()?.holds !== false;
    plain = next;
    if (found(plain)) return true;
  }
  return false;
}

/** Every string of a JSON value (keys too) with held values masked; the same value when nothing is held. */
function maskedJson(value: unknown): unknown {
  if (typeof value === "string") return scrubHeldSecrets(value);
  if (Array.isArray(value)) return value.map(maskedJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [scrubHeldSecrets(key), maskedJson(inner)]));
  return value;
}

/** Ollama's `/api/chat` with a JSON-schema `format` and temperature 0. The context window is set on every call: without
 * `num_ctx` Ollama loads a model at 4,096 tokens and cuts a longer prompt or reply without saying so (V1 and the first V2
 * left it out, so a 40-column view came back with 21 columns described and no error). A prompt that cannot fit is
 * refused before it is sent, a reply cut at the limit is an error, and only an invalid reply is asked for again. */
export function ollamaJsonModel(settings: Pick<AnalyticsSettings, "ollamaUrl" | "model" | "timeoutMs"> & Pick<Partial<AnalyticsSettings>, "contextTokens" | "models">, send: typeof fetch = fetch): JsonModel {
  return async <T>(call: JsonModelCall<T>) => {
    const url = loopbackChatUrl(settings.ollamaUrl);
    const chosen = (call.task && settings.models?.[call.task]) || settings.model;
    if (!url || !chosen) throw new ModelError(503, "not_configured", "No local model is configured. Choose an Ollama model under Bot Builder → Data catalog.");
    const contextTokens = settings.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
    const outputTokens = Math.min(call.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS, Math.floor(contextTokens / 2));
    // Security invariant: a value the server holds never leaves Node. Every prompt of the analytics engine, the metadata
    // agent and the semantic layer is sent from here, built from catalogs, questions and answers that may contain one, so
    // each message is masked as it is sent, on every attempt (a value may be held between attempts). A masked prompt may
    // be answered differently; nothing is held: byte for byte what was sent before. `exchanges` keeps the turn as built,
    // which the analytics shadow replays (it is skipped whenever a held value is in what it would be shown).
    // A value held in escaped form in the prompts cannot be masked in place: the call is refused rather than sent. The
    // retry turn is not checked so: it carries only the model's own reply and the parse error, masked as they are.
    const masked = (list: ReadonlyArray<{ role: string; content: string }>) => list.map(({ role, content }, at) => {
      const sent = scrubHeldSecrets(content);
      if (at < 2 && heldBehindEscapes(sent)) throw new ModelError(422, "held", "This request holds a value the server keeps secret, so it was not sent to the local model.");
      return { role, content: sent };
    });
    const messages = [{ role: "system", content: call.system }, { role: "user", content: call.user }];
    const estimated = estimateTokens(scrubHeldSecrets(call.system)) + estimateTokens(scrubHeldSecrets(call.user)) + estimateTokens(JSON.stringify(call.format));
    if (estimated + outputTokens > contextTokens) {
      throw new ModelError(422, "context_overflow", `This request needs about ${estimated + outputTokens} tokens and the model is given ${contextTokens}. Send less at once, or raise the context size under Bot Builder → Data catalog.`);
    }
    const usage: ModelUsage = { promptTokens: 0, outputTokens: 0, ms: 0, calls: 0 };
    // Kept only while the analytics shadow watches this call (model-exchanges.ts).
    const exchanges = exchangesOf(call);
    let problem = "";
    let previous = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = Date.now();
      const turn = problem ? [...(previous ? [{ role: "assistant", content: previous }] : []),
        { role: "user", content: `Your previous reply was rejected: ${problem}. Reply again with JSON that matches the schema.` }] : [];
      const response = await send(url, {
        method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
        signal: call.signal ? AbortSignal.any([call.signal, AbortSignal.timeout(settings.timeoutMs)]) : AbortSignal.timeout(settings.timeoutMs),
        body: JSON.stringify({
          model: chosen, stream: false, format: maskedJson(call.format), options: { temperature: 0, num_ctx: contextTokens, num_predict: outputTokens },
          messages: masked(turn.length ? [...messages, ...turn] : messages),
        }),
      }).catch((error: unknown) => {
        const name = error instanceof Error ? error.name : "";
        if (name === "TimeoutError") throw new ModelError(504, "timeout", `The local model did not answer within ${Math.round(settings.timeoutMs / 1000)} seconds.`);
        if (name === "AbortError") throw new ModelError(499, "timeout", "The request to the local model was cancelled.");
        throw new ModelError(503, "unavailable", `The local model is unavailable: ${error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 200) : "no answer"}.`);
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new ModelError(503, "http", `The local model answered ${response.status}: ${scrubHeldSecrets(text).slice(0, 200)}`);
      }
      const body = await response.json().catch(() => null) as { message?: { content?: unknown }; model?: unknown; done_reason?: unknown; prompt_eval_count?: unknown; eval_count?: unknown } | null;
      if (!body) throw new ModelError(502, "invalid_output", "The local model's server did not answer with JSON.");
      const promptTokens = Number(body.prompt_eval_count) || 0;
      usage.promptTokens += promptTokens;
      usage.outputTokens += Number(body.eval_count) || 0;
      usage.ms += Date.now() - started;
      usage.calls++;
      // A reply stopped by the token limit, or a prompt that filled the window, is incomplete: asking again cannot help.
      if (body.done_reason === "length") throw new ModelError(502, "truncated", `The local model's reply was cut at ${outputTokens} tokens. Send less at once.`);
      if (promptTokens >= contextTokens - 16) throw new ModelError(502, "context_overflow", `The prompt filled the model's ${contextTokens}-token context, so part of it was not read. Send less at once.`);
      const content = String(body.message?.content ?? "");
      exchanges?.push({ sent: turn, content, model: typeof body.model === "string" ? body.model : chosen });
      try {
        const value = call.parse(JSON.parse(content));
        return { value, model: typeof body.model === "string" ? body.model : chosen, attempts: attempt, usage };
      } catch (error) {
        // Masked before they are cut, so no part of a held value is left at a cut.
        problem = error instanceof Error ? scrubHeldSecrets(error.message).slice(0, 300) : "invalid JSON";
        previous = scrubHeldSecrets(content).slice(0, 2_000);
      }
    }
    throw new ModelError(502, "invalid_output", `The local model did not return valid structured output: ${problem}`);
  };
}
