// @vitest-environment happy-dom
// The memoised chat redraws in the new language when App hands it the new locale.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user" }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { loadLocale, setLocale, t } = await import("@/lib/i18n");

const pepper: Bot = {
  id: "pepper", threadId: "pepper-thread", name: "pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "pepper-thread", title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
};
const state: AppState = {
  ...initialState, connected: true, selectedId: "pepper", bots: [pepper],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
};
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(locale: string) {
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot: pepper, locale }) })));
  await settle();
}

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

it("draws the Arabic words once it is handed the new locale", async () => {
  const label = () => t("chat.openProfileAria", { name: "pepper" });
  const english = label();
  await draw("en");
  expect(document.querySelector(`[aria-label="${english}"]`)).not.toBeNull();
  setLocale("ar");
  await draw("ar");
  expect(label()).not.toBe(english);
  expect(document.querySelector(`[aria-label="${label()}"]`)).not.toBeNull();
  expect(document.querySelector(`[aria-label="${english}"]`)).toBeNull();
});
