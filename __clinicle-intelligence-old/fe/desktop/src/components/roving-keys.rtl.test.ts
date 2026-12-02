// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppState, Bot } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useCaptionChrome: () => ({ padClass: undefined }),
}));

const { InspectorPanel } = await import("./InspectorPanel");
const { SwatchRadios } = await import("./SwatchRadios");
const { SetupScreen } = await import("./cloud-buy/SetupScreen");
const { BotEditorStore, initialState } = await import("@/state/store");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const direction = (value: "ltr" | "rtl") => vi.stubGlobal("getComputedStyle", () => ({ direction: value }));
const press = (target: Element, key: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify({ entries: [], total: { runtime: 0, native: 0 } }))));
  vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("the arrow keys of a row of choices step toward the row's end", () => {
  it("the inspector's tabs: ArrowRight left to right, ArrowLeft right to left", async () => {
    const bot = {
      id: "bot", threadId: "thread", name: "Fixture", title: "", description: "", color: "green", notifications: true, unread: false, busy: false,
      messages: [], modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
    } as unknown as Bot;
    const state: AppState = { ...initialState, bots: [bot], selectedId: bot.id };
    const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
    await act(async () => root.render(createElement(BotEditorStore, { value, children: createElement(InspectorPanel, { bot }) })));
    const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    for (const [dir, forward, back] of [["ltr", "ArrowRight", "ArrowLeft"], ["rtl", "ArrowLeft", "ArrowRight"]] as const) {
      direction(dir);
      tabs()[0]!.focus();
      await press(tabs()[0]!, forward);
      expect(tabs()[1]!.getAttribute("aria-selected"), `${forward} in ${dir}`).toBe("true");
      await press(tabs()[1]!, back);
      expect(tabs()[0]!.getAttribute("aria-selected"), `${back} in ${dir}`).toBe("true");
    }
  });

  it("the swatches", async () => {
    const chosen: string[] = [];
    await act(async () => root.render(createElement(SwatchRadios, { value: "slate", label: "Colour", onChange: (swatch: string) => chosen.push(swatch) } as never)));
    const first = document.querySelector<HTMLElement>('[role="radio"]')!;
    direction("ltr");
    await press(first, "ArrowRight");
    direction("rtl");
    await press(first, "ArrowLeft");
    await press(first, "ArrowRight");
    const order = [...document.querySelectorAll<HTMLElement>("[data-swatch]")].map((swatch) => swatch.dataset.swatch!);
    expect(chosen).toEqual([order[1], order[1], order.at(-1)]);
  });

  it("the colours of a new Cloud", async () => {
    const chosen: string[] = [];
    const props = { started: { tier: "starter" }, received: false, step: null, slow: false, ready: false, name: "My Cloud", typed: "", color: "green", counting: null, busy: false, openFailed: false,
      onName: () => {}, onColor: (color: string) => chosen.push(color), onOpen: () => {}, onNotNow: () => {} };
    await act(async () => root.render(createElement(SetupScreen, props as never)));
    const first = document.querySelector<HTMLElement>('[role="radio"]')!;
    direction("ltr");
    await press(first, "ArrowRight");
    direction("rtl");
    await press(first, "ArrowLeft");
    await press(first, "ArrowRight");
    const order = [...document.querySelectorAll<HTMLElement>("[data-color]")].map((swatch) => swatch.dataset.color!);
    expect(chosen).toEqual([order[1], order[1], order.at(-1)]);
  });
});
