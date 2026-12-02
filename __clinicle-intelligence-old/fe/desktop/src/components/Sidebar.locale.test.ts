// @vitest-environment happy-dom
// The memoised sidebar redraws in the new language when App hands it the new locale.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AppState, Bot } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

const { Sidebar } = await import("./Sidebar");
const { BotEditorStore, initialState } = await import("@/state/store");
const { loadLocale, setLocale } = await import("@/lib/i18n");

const atlas = {
  id: "atlas", threadId: "t", name: "Atlas", title: "", description: "", color: "green", notifications: true, unread: false, busy: false,
  messages: [], modelSelection: { instanceId: "test", model: "m" }, tasks: [],
} as Bot;
const state: AppState = { ...initialState, connected: true, selectedId: "atlas", activeView: "chat", bots: [atlas] };
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(locale: string) {
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(Sidebar, { open: true, onClose: () => {}, locale }) })));
  await settle();
}
const inboxLabel = () => document.querySelector("[data-sidebar-inbox]")?.getAttribute("aria-label");

beforeAll(async () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  await loadLocale("ar");
  setLocale("en");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
  setLocale("en");
});

it("has no language switch, in English or Arabic: the Settings list is the one way to change the language", async () => {
  await draw("en");
  expect(document.querySelector("[data-language-switch], [role=switch]")).toBeNull();
  setLocale("ar");
  await draw("ar");
  expect(document.querySelector("[data-language-switch], [role=switch]")).toBeNull();
});

it("draws the Inbox button in Arabic once it is handed the new locale", async () => {
  setLocale("en");
  await draw("en");
  expect(inboxLabel()).toBe("Inbox");
  setLocale("ar");
  await draw("ar");
  expect(inboxLabel()).toBe("صندوق الوارد");
});
