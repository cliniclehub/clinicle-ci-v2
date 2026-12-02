import { describe, expect, it, vi } from "vitest";

import { DataProtectionRefusal } from "./data-protection/guard.ts";
import { isKeepLoadedMinutes, keepAliveValue } from "./drivers/ollama.ts";
import {
  createOllamaWarmup, keepLoadedOf, ollamaKeepWarmInfo, ollamaLoadedModels, ollamaWarmTargets, warmsOnStart,
  WARM_CHAT_MODELS_MAX, type WarmTarget,
} from "./ollama-keep-warm.ts";

const OLLAMA = { driver: "openai-compat", config: { url: "http://127.0.0.1:11434/v1", catalog: "ollama" } };
const refusedConnection = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

describe("keep_alive", () => {
  it("keeps the model until Ollama stops by default, and sends minutes as a duration", () => {
    expect(keepAliveValue(undefined)).toBe(-1);
    expect(keepAliveValue(-1)).toBe(-1);
    expect(keepAliveValue(0)).toBe(0);
    expect(keepAliveValue(30)).toBe("30m");
    expect(keepAliveValue(1440)).toBe("1440m");
  });

  it("reads a value it does not accept as the default", () => {
    for (const value of [-2, 1441, 1.5, "30", null]) {
      expect(isKeepLoadedMinutes(value)).toBe(false);
      expect(keepAliveValue(value as number)).toBe(-1);
    }
  });
});

describe("an Ollama server's keep-warm settings", () => {
  it("are listed only for a server that is Ollama", () => {
    expect(ollamaKeepWarmInfo({ driver: "openai-compat", config: { url: "https://openrouter.ai/api/v1", keepLoadedMinutes: 30 } })).toEqual({});
    expect(ollamaKeepWarmInfo({ driver: "claudeAgent" })).toEqual({});
    expect(ollamaKeepWarmInfo(OLLAMA)).toEqual({});
    expect(ollamaKeepWarmInfo({ ...OLLAMA, config: { ...OLLAMA.config, keepLoadedMinutes: 30, warmOnStart: false } })).toEqual({ keepLoadedMinutes: 30, warmOnStart: false });
  });

  it("warm on start unless switched off, and fall back to the default for a bad value", () => {
    expect(warmsOnStart(OLLAMA)).toBe(true);
    expect(warmsOnStart({ ...OLLAMA, config: { ...OLLAMA.config, warmOnStart: false } })).toBe(false);
    expect(warmsOnStart({ driver: "openai-compat", config: { url: "https://openrouter.ai/api/v1" } })).toBe(false);
    expect(keepLoadedOf({ ...OLLAMA, config: { ...OLLAMA.config, keepLoadedMinutes: 9999 } })).toBe(-1);
  });
});

describe("what Ollama holds in memory", () => {
  const now = Date.parse("2026-11-16T10:00:00Z");
  const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it("reads the share on the GPU and the expiry, and says when a model stays until Ollama stops", async () => {
    const fetchImpl = answer({ models: [
      { name: "qwen2.5:7b-instruct-omb-32k", size: 6_428_924_312, size_vram: 6_428_924_312, expires_at: "2318-02-23T15:55:12.4+03:00" },
      { name: "qwen3-embedding:0.6b", size: 1_000, size_vram: 250, expires_at: "2026-11-16T10:30:00Z" },
      { model: "no-name" },
    ] });
    const loaded = await ollamaLoadedModels("http://127.0.0.1:11434/v1", { fetchImpl: fetchImpl as typeof fetch, now: () => now });
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:11434/api/ps", expect.objectContaining({ redirect: "error" }));
    expect(loaded).toEqual({ reachable: true, models: [
      { name: "qwen2.5:7b-instruct-omb-32k", gpuPercent: 100, until: null },
      { name: "qwen3-embedding:0.6b", gpuPercent: 25, until: "2026-11-16T10:30:00.000Z" },
    ] });
  });

  it("says Ollama can't be asked when nothing answers or it refuses", async () => {
    const down = vi.fn(async () => { throw refusedConnection(); });
    expect(await ollamaLoadedModels("http://127.0.0.1:11434", { fetchImpl: down as typeof fetch })).toEqual({ reachable: false, models: [] });
    expect(await ollamaLoadedModels("http://127.0.0.1:11434", { fetchImpl: answer({}, 500) as typeof fetch })).toEqual({ reachable: false, models: [] });
  });
});

describe("the start-up warm-up", () => {
  const clock = () => {
    let at = 0;
    return { now: () => at, advance: (ms: number) => { at += ms; } };
  };

  it("makes two calls per model, measuring a load and then a loaded answer", async () => {
    const time = clock();
    const calls: string[] = [];
    const warm = vi.fn(async () => { calls.push("call"); time.advance(calls.length === 1 ? 12_340 : 310); });
    const lines: string[] = [];
    const warmup = createOllamaWarmup({ targets: () => [{ instanceId: "ollama", model: "qwen2.5:7b", kind: "chat", warm }], now: time.now, log: (line) => lines.push(line) });
    expect(warmup.status("ollama")).toEqual([]);
    await warmup.start();
    expect(warm).toHaveBeenCalledTimes(2);
    expect(warmup.status("ollama")).toEqual([{ model: "qwen2.5:7b", kind: "chat", state: "ready", attempts: 1, loadSeconds: 12.34, warmSeconds: 0.31 }]);
    expect(lines).toEqual(["ollama warm-up: chat model qwen2.5:7b ready (load 12.34s, warm 0.31s)"]);
  });

  it("tries again after each pause, then gives up and leaves it to the first question", async () => {
    const warm = vi.fn(async () => { throw refusedConnection(); });
    const lines: string[] = [];
    const warmup = createOllamaWarmup({ targets: () => [{ instanceId: "ollama", model: "qwen2.5:7b", kind: "chat", warm }], delaysMs: [1, 1, 1], log: (line) => lines.push(line) });
    await warmup.start();
    expect(warm).toHaveBeenCalledTimes(4);
    expect(warmup.status("ollama")).toEqual([{ model: "qwen2.5:7b", kind: "chat", state: "failed", attempts: 4, problem: "not-running" }]);
    expect(lines.at(-1)).toContain("failed after 4 tries (not-running)");
  });

  it("is ready on a later try once Ollama comes up", async () => {
    let tries = 0;
    const warm = vi.fn(async () => { if (++tries <= 2) throw Object.assign(new Error("HTTP 404"), { status: 404 }); });
    const warmup = createOllamaWarmup({ targets: () => [{ instanceId: "ollama", model: "missing", kind: "chat", warm }], delaysMs: [1, 1, 1], log: () => {} });
    await warmup.start();
    expect(warmup.status("ollama")).toEqual([expect.objectContaining({ state: "ready", attempts: 3 })]);
    expect(warmup.status("ollama")[0]).not.toHaveProperty("problem");
  });

  it("names a refused model, and skips a model the data-protection policy refuses without trying again", async () => {
    const refused = vi.fn(async () => { throw Object.assign(new Error("HTTP 404"), { status: 404 }); });
    const blocked = vi.fn(async () => { throw new DataProtectionRefusal("not-approved", "Ollama", "conversation"); });
    const warmup = createOllamaWarmup({ targets: () => [
      { instanceId: "a", model: "missing", kind: "chat", warm: refused },
      { instanceId: "b", model: "qwen2.5:7b", kind: "chat", warm: blocked },
    ], delaysMs: [1], log: () => {} });
    await warmup.start();
    expect(warmup.status("a")).toEqual([{ model: "missing", kind: "chat", state: "failed", attempts: 2, problem: "refused" }]);
    expect(warmup.status("b")).toEqual([{ model: "qwen2.5:7b", kind: "chat", state: "skipped", attempts: 1 }]);
    expect(blocked).toHaveBeenCalledTimes(1);
  });

  it("warms one model after another on a server, and stops between tries at shutdown", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((done) => { release = done; });
    const first = vi.fn(async () => { order.push("first"); await gate; });
    const second = vi.fn(async () => { order.push("second"); });
    const warmup = createOllamaWarmup({ targets: () => [
      { instanceId: "ollama", model: "a", kind: "chat", warm: first },
      { instanceId: "ollama", model: "b", kind: "embedding", warm: second },
    ], log: () => {} });
    const done = warmup.start();
    expect(warmup.start()).toBe(done);
    await Promise.resolve();
    expect(order).toEqual(["first"]);
    expect(warmup.status("ollama").map(({ state }) => state)).toEqual(["warming", "waiting"]);
    release();
    await vi.waitFor(() => expect(order).toEqual(["first", "first", "second", "second"]));
    await done;

    const failing = vi.fn(async () => { throw refusedConnection(); });
    const stopping = createOllamaWarmup({ targets: () => [{ instanceId: "ollama", model: "a", kind: "chat", warm: failing }], delaysMs: [60_000], log: () => {} });
    const stopped = stopping.start();
    await vi.waitFor(() => expect(stopping.status("ollama")[0]?.state).toBe("waiting"));
    stopping.stop();
    await stopped;
    expect(failing).toHaveBeenCalledTimes(1);
    expect(stopping.status("ollama")[0]?.state).toBe("failed");
  });

  it("never fails the server when the models can't be listed", async () => {
    const warmup = createOllamaWarmup({ targets: () => { throw new Error("config unreadable"); }, log: () => {} });
    await expect(warmup.start()).resolves.toBeUndefined();
  });
});

describe("what the warm-up loads", () => {
  const warmModel = vi.fn(async () => {});
  const instance = { warmModel, models: { default: "llama3.2" } };
  const base = {
    instances: {
      ollama: OLLAMA,
      off: { ...OLLAMA, config: { ...OLLAMA.config, url: "http://127.0.0.1:11435/v1", warmOnStart: false } },
      hosted: { driver: "openai-compat", config: { url: "https://openrouter.ai/api/v1" } },
    },
    hasKnowledge: (botId: string) => botId === "kb",
    instance: () => instance,
    embeddingUrl: (config: unknown) => (config as { catalog?: string }).catalog === "ollama" ? "http://127.0.0.1:11434/api/embed" : undefined,
    warmEmbedding: vi.fn(async () => {}),
    embeddingModel: "qwen3-embedding:0.6b",
  };
  const bot = (id: string, instanceId: string, model: string) => ({ id, modelSelection: { instanceId, model } });
  const describe = (targets: WarmTarget[]) => targets.map(({ instanceId, model, kind }) => `${instanceId}:${kind}:${model}`);

  it("loads the chat models most bots use, at most two per server, and none on a server switched off or not Ollama", () => {
    const targets = ollamaWarmTargets({ ...base, bots: [
      bot("a", "ollama", "qwen2.5:7b"), bot("b", "ollama", "qwen2.5:7b"), bot("c", "ollama", "qwen3:4b"), bot("d", "ollama", "gemma3:1b"),
      bot("e", "off", "qwen2.5:7b"), bot("f", "hosted", "gpt-5"),
    ], defaultSelection: { instanceId: "ollama", model: "qwen3:4b" } });
    expect(WARM_CHAT_MODELS_MAX).toBe(2);
    expect(describe(targets)).toEqual(["ollama:chat:qwen2.5:7b", "ollama:chat:qwen3:4b"]);
  });

  it("loads the embedding model only when a bot on that server has Knowledge Base documents, with the server's keep_alive", async () => {
    expect(describe(ollamaWarmTargets({ ...base, bots: [bot("a", "ollama", "qwen2.5:7b")] }))).toEqual(["ollama:chat:qwen2.5:7b"]);
    const targets = ollamaWarmTargets({ ...base, instances: { ollama: { ...OLLAMA, config: { ...OLLAMA.config, keepLoadedMinutes: 30 } } }, bots: [bot("kb", "ollama", "qwen2.5:7b")] });
    expect(describe(targets)).toEqual(["ollama:chat:qwen2.5:7b", "ollama:embedding:qwen3-embedding:0.6b"]);
    const signal = new AbortController().signal;
    await targets[1]!.warm(signal);
    expect(base.warmEmbedding).toHaveBeenCalledWith("http://127.0.0.1:11434/api/embed", signal, "30m");
    await targets[0]!.warm(signal);
    expect(warmModel).toHaveBeenCalledWith("qwen2.5:7b", signal);
  });

  it("uses the server's default model for a bot that names none, and loads no chat model on a server that can't warm one", () => {
    expect(describe(ollamaWarmTargets({ ...base, bots: [bot("a", "ollama", "")] }))).toEqual(["ollama:chat:llama3.2"]);
    expect(describe(ollamaWarmTargets({ ...base, instance: () => ({ models: { default: "x" } }), bots: [bot("kb", "ollama", "x")] }))).toEqual(["ollama:embedding:qwen3-embedding:0.6b"]);
  });
});
