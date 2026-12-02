// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import type { OllamaKeepWarmStatus } from "../../../../be/ai/shared/local-model";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  calls: [] as Array<[string, RequestInit | undefined]>,
  status: null as unknown,
  instances: [] as unknown[],
}));
const api = vi.hoisted(() => async (path: string, init?: RequestInit) => {
  fixture.calls.push([path, init]);
  return init?.method === "PATCH" ? { instances: fixture.instances } : fixture.status;
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch, refreshInstances: vi.fn() }) };
});

const { keepLoadedLabel, loadedLine, OllamaKeepWarm, warmLine } = await import("./OllamaKeepWarm");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ollama = (extra: Partial<InstanceInfo> = {}) => ({
  instanceId: "openai-compat-1", driverKind: "openai-compat", displayName: "Ollama", serverKind: "ollama",
  snapshot: { state: "available" }, models: { default: "qwen2.5:7b", options: [] }, ...extra,
}) as unknown as InstanceInfo;

const STATUS: OllamaKeepWarmStatus = {
  keepLoadedMinutes: -1,
  warmOnStart: true,
  warmup: [
    { model: "qwen2.5:7b", kind: "chat", state: "ready", attempts: 1, loadSeconds: 12.34, warmSeconds: 0.31 },
    { model: "qwen3-embedding:0.6b", kind: "embedding", state: "failed", attempts: 4, problem: "not-running" },
  ],
  loaded: { reachable: true, models: [{ name: "qwen2.5:7b", gpuPercent: 100, until: null }] },
};

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  fixture.calls = [];
  fixture.status = STATUS;
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(instance: InstanceInfo) {
  await act(async () => { root.render(createElement(OllamaKeepWarm, { instance })); });
}

describe("the keep-warm lines", () => {
  it("names each choice", () => {
    expect([-1, 0, 5, 30, 120, 90].map(keepLoadedLabel)).toEqual(["Until Ollama stops", "Unload after each answer", "5 minutes", "30 minutes", "2 h", "90 minutes"]);
  });

  it("says what the warm-up did, and why it could not", () => {
    expect(warmLine(STATUS.warmup[0]!)).toBe("Loaded at start: ⁨qwen2.5:7b⁩ in 12.34 s; a loaded answer then took 0.31 s.");
    expect(warmLine(STATUS.warmup[1]!)).toContain("Ollama wasn’t running. The first question will load it.");
    expect(warmLine({ model: "m", kind: "chat", state: "failed", attempts: 4, problem: "refused" })).toContain("Check that the model is pulled.");
    expect(warmLine({ model: "m", kind: "chat", state: "skipped", attempts: 1 })).toContain("data-protection policy");
    expect(warmLine({ model: "m", kind: "chat", state: "waiting", attempts: 2 })).toBe("Loading ⁨m⁩ (try 2)…");
  });

  it("says how long a model stays in memory", () => {
    expect(loadedLine({ name: "qwen2.5:7b", gpuPercent: 100, until: null })).toBe("In memory now: ⁨qwen2.5:7b⁩, 100% on the GPU, until Ollama stops.");
    expect(loadedLine({ name: "m", gpuPercent: 40, until: "2026-11-16T10:30:00Z" })).toMatch(/^In memory now: ⁨m⁩, 40% on the GPU, until .+\.$/u);
  });
});

describe("an Ollama server's keep-warm settings", () => {
  it("shows what Ollama holds now and what the warm-up did", async () => {
    await show(ollama());
    expect(fixture.calls[0]?.[0]).toBe("/api/instances/openai-compat-1/ollama");
    const lines = [...host.querySelectorAll('[role="status"] p')].map((line) => line.textContent);
    expect(lines).toEqual([
      "In memory now: ⁨qwen2.5:7b⁩, 100% on the GPU, until Ollama stops.",
      "Loaded at start: ⁨qwen2.5:7b⁩ in 12.34 s; a loaded answer then took 0.31 s.",
      "Couldn’t load ⁨qwen3-embedding:0.6b⁩ at start: Ollama wasn’t running. The first question will load it.",
    ]);
    const select = host.querySelector("select")!;
    expect(select.value).toBe("-1");
    expect([...select.options].map((option) => option.textContent)).toEqual(["Until Ollama stops (default)", "5 minutes", "30 minutes", "2 h", "Unload after each answer"]);
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("saves a choice, goes back to the default with null, and switches the start-up load off", async () => {
    await show(ollama({ keepLoadedMinutes: 30 }));
    const select = host.querySelector("select")!;
    expect(select.value).toBe("30");
    await act(async () => {
      select.value = "0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      select.value = "-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { (host.querySelector('[role="switch"]') as HTMLButtonElement).click(); });
    const patches = fixture.calls.filter(([, init]) => init?.method === "PATCH").map(([path, init]) => [path, JSON.parse(String(init?.body))]);
    expect(patches).toEqual([
      ["/api/instances/openai-compat-1", { keepLoadedMinutes: 0 }],
      ["/api/instances/openai-compat-1", { keepLoadedMinutes: null }],
      ["/api/instances/openai-compat-1", { warmOnStart: false }],
    ]);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "instances", instances: [] });
  });

  it("says when Ollama can't be asked, and hides the warm-up when it is switched off", async () => {
    fixture.status = { ...STATUS, warmOnStart: false, loaded: { reachable: false, models: [] } };
    await show(ollama({ warmOnStart: false }));
    expect([...host.querySelectorAll('[role="status"] p')].map((line) => line.textContent)).toEqual(["Can’t ask Ollama what it has in memory now."]);
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  });
});
