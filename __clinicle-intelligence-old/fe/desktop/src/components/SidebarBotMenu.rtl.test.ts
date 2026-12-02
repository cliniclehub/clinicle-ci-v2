// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

import { BotContextMenu } from "./SidebarBotMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const bot: Bot = {
  id: "fox", threadId: "fox-main", name: "Fox", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [],
};
const state = { ...initialState, bots: [bot, { ...bot, id: "owl", threadId: "owl-main", name: "Owl" }] } as AppState;
const store = { state, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never;

beforeEach(() => {
  document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const sheet = this.hasAttribute("role") && this.getAttribute("role") === "menu" && !this.hasAttribute("data-bot-menu-flyout");
    const box = sheet ? { left: 600, right: 800 } : { left: 0, right: 0 };
    return { ...box, top: 100, bottom: 130, width: box.right - box.left, height: 30, x: box.left, y: 100, toJSON() {} } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(180);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openMore(direction: "ltr" | "rtl") {
  vi.stubGlobal("getComputedStyle", () => ({ direction }));
  await act(async () => root.render(createElement(StoreContext.Provider, { value: store },
    createElement(BotContextMenu, { menu: { botId: "fox", x: 700, y: 100 }, onClose: () => {}, onArchive: () => {}, onDelete: () => {}, onMoveToSection: () => {}, onNewFolder: () => {}, onNewTaskFolder: () => {} }))));
  const row = document.querySelector<HTMLElement>("[data-bot-menu-more]")!;
  return row;
}
const press = (row: HTMLElement, key: string) => act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
const flyout = () => document.querySelector<HTMLElement>("[data-bot-menu-flyout]");

describe("the bot menu's flyout", () => {
  it("opens to the right of the menu with ArrowRight left to right", async () => {
    const row = await openMore("ltr");
    await press(row, "ArrowLeft");
    expect(flyout()).toBeNull();
    await press(row, "ArrowRight");
    expect(flyout()!.style.left).toBe("804px");
  });

  it("opens to the left of the menu with ArrowLeft right to left", async () => {
    const row = await openMore("rtl");
    await press(row, "ArrowRight");
    expect(flyout()).toBeNull();
    await press(row, "ArrowLeft");
    expect(flyout()!.style.left).toBe("416px");
  });
});
