// Keep a local Ollama model loaded, and load it when the server starts. Ollama unloads a model five minutes after its
// last request, so the first question after a quiet spell, and the first after every restart, waited for the whole
// model to load (10 to 20 s for a 7B model on a laptop). Every Ollama chat and embedding call now says how long to keep
// the model (`keep_alive`), and the server warms the models its bots use in the background at start-up: two 1-token
// calls each, nothing stored, never blocking the server and never failing it.
import { DEFAULT_KEEP_LOADED_MINUTES, type OllamaLoadedModel, type OllamaWarmModel } from "../shared/local-model.ts";
import type { InstanceConfig } from "./contracts.ts";
import { DataProtectionRefusal } from "./data-protection/guard.ts";
import { isKeepLoadedMinutes, isOllamaServer, keepAliveValue, nobodyListening, ollamaOrigin } from "./drivers/ollama.ts";

export function servesOllama(entry: InstanceConfig | undefined): boolean {
  return entry?.driver === "openai-compat" && isOllamaServer(entry.config);
}

function settingsOf(entry: InstanceConfig | undefined): { keepLoadedMinutes?: unknown; warmOnStart?: unknown } {
  const config = entry?.config;
  return config && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : {};
}

/** What the instance list says about an Ollama server's keep-warm settings; nothing for any other instance. */
export function ollamaKeepWarmInfo(entry: InstanceConfig | undefined): { keepLoadedMinutes?: number; warmOnStart?: false } {
  if (!servesOllama(entry)) return {};
  const { keepLoadedMinutes, warmOnStart } = settingsOf(entry);
  return { ...(isKeepLoadedMinutes(keepLoadedMinutes) ? { keepLoadedMinutes } : {}), ...(warmOnStart === false ? { warmOnStart: false as const } : {}) };
}

export function warmsOnStart(entry: InstanceConfig | undefined): boolean {
  return servesOllama(entry) && settingsOf(entry).warmOnStart !== false;
}

export function keepLoadedOf(entry: InstanceConfig | undefined): number {
  const { keepLoadedMinutes } = settingsOf(entry);
  return isKeepLoadedMinutes(keepLoadedMinutes) ? keepLoadedMinutes : DEFAULT_KEEP_LOADED_MINUTES;
}

/** An expiry this far away is Ollama's way of saying "until it stops" (keep_alive -1). */
const FOREVER_MS = 365 * 24 * 60 * 60 * 1000;

/** The models Ollama holds in memory now, from its /api/ps. Never throws. */
export async function ollamaLoadedModels(url: string, options: { fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number } = {}): Promise<{ reachable: boolean; models: OllamaLoadedModel[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now?.() ?? Date.now();
  try {
    const response = await fetchImpl(`${ollamaOrigin(url)}/api/ps`, { redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 3_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return { reachable: false, models: [] };
    }
    const body = await response.json() as { models?: unknown };
    const rows = Array.isArray(body?.models) ? body.models : [];
    const models = rows.flatMap((row): OllamaLoadedModel[] => {
      const { name, size, size_vram: vram, expires_at: expires } = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
      if (typeof name !== "string" || !name) return [];
      const gpuPercent = typeof size === "number" && size > 0 && typeof vram === "number" ? Math.round(Math.min(1, Math.max(0, vram / size)) * 100) : 0;
      const at = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
      return [{ name, gpuPercent, until: Number.isFinite(at) && at - now < FOREVER_MS ? new Date(at).toISOString() : null }];
    });
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  }
}

/** A model to warm: `warm` makes one call to it and resolves once Ollama answered. */
export interface WarmTarget {
  instanceId: string;
  model: string;
  kind: OllamaWarmModel["kind"];
  warm(signal: AbortSignal): Promise<void>;
}

/** Waits after the first, second and third failed tries; after the last the model is `failed`, and the first real
 * question loads it instead. */
export const WARM_RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

function problemOf(error: unknown): OllamaWarmModel["problem"] {
  if (nobodyListening(error)) return "not-running";
  return (error as { status?: unknown } | undefined)?.status !== undefined ? "refused" : "error";
}

export function createOllamaWarmup(deps: {
  targets(): WarmTarget[];
  delaysMs?: readonly number[];
  now?(): number;
  log?(line: string): void;
}) {
  const delays = deps.delaysMs ?? WARM_RETRY_DELAYS_MS;
  const now = deps.now ?? (() => performance.now());
  const log = deps.log ?? ((line: string) => console.log(line));
  const stopping = new AbortController();
  const results = new Map<string, OllamaWarmModel & { instanceId: string }>();
  let running: Promise<void> | null = null;

  const pause = (ms: number) => new Promise<void>((done) => {
    if (stopping.signal.aborted) return done();
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    function finish() {
      clearTimeout(timer);
      stopping.signal.removeEventListener("abort", finish);
      done();
    }
    stopping.signal.addEventListener("abort", finish, { once: true });
  });

  async function warmOne(target: WarmTarget) {
    const key = `${target.instanceId}\0${target.kind}\0${target.model}`;
    const result: OllamaWarmModel & { instanceId: string } = { instanceId: target.instanceId, model: target.model, kind: target.kind, state: "waiting", attempts: 0 };
    results.set(key, result);
    for (let attempt = 0; attempt <= delays.length && !stopping.signal.aborted; attempt++) {
      result.state = "warming";
      result.attempts = attempt + 1;
      try {
        const started = now();
        await target.warm(stopping.signal);
        const loaded = now();
        await target.warm(stopping.signal);
        result.loadSeconds = Math.round((loaded - started) / 10) / 100;
        result.warmSeconds = Math.round((now() - loaded) / 10) / 100;
        result.state = "ready";
        delete result.problem;
        log(`ollama warm-up: ${target.kind} model ${target.model} ready (load ${result.loadSeconds}s, warm ${result.warmSeconds}s)`);
        return;
      } catch (error) {
        if (stopping.signal.aborted) break;
        if (error instanceof DataProtectionRefusal) {
          result.state = "skipped";
          log(`ollama warm-up: ${target.kind} model ${target.model} skipped: the data-protection policy does not allow it`);
          return;
        }
        result.problem = problemOf(error);
        const delay = delays[attempt];
        if (delay === undefined) break;
        result.state = "waiting";
        await pause(delay);
      }
    }
    if (result.state !== "ready") {
      result.state = "failed";
      if (!stopping.signal.aborted) log(`ollama warm-up: ${target.kind} model ${target.model} failed after ${result.attempts} tries (${result.problem ?? "stopped"}); the first question will load it`);
    }
  }

  return {
    /** Starts warming in the background; a second call does nothing. */
    start(): Promise<void> {
      if (running) return running;
      let targets: WarmTarget[];
      try {
        targets = deps.targets();
      } catch (error) {
        log(`ollama warm-up: could not list models to warm (${error instanceof Error ? error.message : "error"})`);
        targets = [];
      }
      for (const target of targets) results.set(`${target.instanceId}\0${target.kind}\0${target.model}`, { instanceId: target.instanceId, model: target.model, kind: target.kind, state: "waiting", attempts: 0 });
      // One server at a time and one model after another on each: two models loading at once compete for the same memory.
      const byInstance = new Map<string, WarmTarget[]>();
      for (const target of targets) byInstance.set(target.instanceId, [...byInstance.get(target.instanceId) ?? [], target]);
      running = Promise.all([...byInstance.values()].map(async (queue) => {
        for (const target of queue) await warmOne(target);
      })).then(() => undefined);
      return running;
    },
    stop() {
      stopping.abort();
    },
    status(instanceId: string): OllamaWarmModel[] {
      return [...results.values()].filter((result) => result.instanceId === instanceId).map(({ instanceId: _instance, ...result }) => ({ ...result }));
    },
  };
}

export type OllamaWarmup = ReturnType<typeof createOllamaWarmup>;

/** At most this many chat models per Ollama server, the ones most bots use: each one held loaded takes its whole size
 * in memory. */
export const WARM_CHAT_MODELS_MAX = 2;

/** What to warm at start-up: for every Ollama server that warms on start, the chat models its bots (and the new-bot
 * default) use, most used first, and the Knowledge Base embedding model when one of its bots has documents and the
 * server is on this computer (the only place Knowledge Base embeddings are sent). */
export function ollamaWarmTargets(deps: {
  instances: Record<string, InstanceConfig>;
  bots: readonly { id: string; modelSelection: { instanceId: string; model: string } }[];
  defaultSelection?: { instanceId: string; model: string };
  hasKnowledge(botId: string): boolean;
  instance(instanceId: string): { warmModel?(model: string, signal?: AbortSignal): Promise<void>; models: { default: string } } | undefined;
  embeddingUrl(config: unknown): string | undefined;
  warmEmbedding(url: string, signal: AbortSignal, keepAlive: number | string): Promise<void>;
  embeddingModel: string;
}): WarmTarget[] {
  const targets: WarmTarget[] = [];
  for (const [instanceId, entry] of Object.entries(deps.instances)) {
    if (!warmsOnStart(entry)) continue;
    const runtime = deps.instance(instanceId);
    const users = deps.bots.filter((bot) => bot.modelSelection.instanceId === instanceId);
    const selections = [...users.map((bot) => bot.modelSelection), ...(deps.defaultSelection?.instanceId === instanceId ? [deps.defaultSelection] : [])];
    const counts = new Map<string, number>();
    for (const { model } of selections) {
      const name = model || runtime?.models.default;
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const warmModel = runtime?.warmModel?.bind(runtime);
    if (warmModel) {
      const chosen = [...counts].sort(([a, left], [b, right]) => right - left || a.localeCompare(b)).slice(0, WARM_CHAT_MODELS_MAX);
      for (const [model] of chosen) targets.push({ instanceId, model, kind: "chat", warm: (signal) => warmModel(model, signal) });
    }
    const url = deps.embeddingUrl(entry.config);
    if (url && users.some((bot) => deps.hasKnowledge(bot.id))) {
      const keepAlive = keepAliveValue(keepLoadedOf(entry));
      targets.push({ instanceId, model: deps.embeddingModel, kind: "embedding", warm: (signal) => deps.warmEmbedding(url, signal, keepAlive) });
    }
  }
  return targets;
}
