// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({ state: { ...original.initialState, bots: [researcher, loose], sections: ["Research"] }, dispatch: fixture.dispatch }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

import { TeamDialog } from "./TeamDialog";

const bot = (id: string, name: string, section?: string): Bot => ({
  id, threadId: `${id}-thread`, name, title: "", description: "", color: "blue", notifications: false, unread: false, busy: false,
  messages: [], ...(section ? { section } : {}), modelSelection: { instanceId: "claude", model: "fake" },
});
const researcher = bot("researcher", "Atlas", "Research");
const loose = bot("loose", "Wren");

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const newBotButton = () => [...document.querySelectorAll("button")].find((button) => button.textContent === "New Bot");
type NewBot = { type: "newBot"; section?: string; onCreated(bot: Bot): void };
const created = (): NewBot => fixture.dispatch.mock.calls.map(([action]) => action as NewBot).find((action) => action.type === "newBot")!;

describe("department dialog on the Team Map", () => {
  it("offers New Bot in General, makes the bot there and closes, since it is already in General", () => {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(TeamDialog, { section: "", onClose })));
    expect(document.querySelector("h2")?.textContent).toBe("Move bots to General");
    flushSync(() => newBotButton()!.click());
    expect(created()).toMatchObject({ type: "newBot", section: "", preserveSelection: true });
    flushSync(() => created().onCreated(bot("made", "Nova")));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("still ticks a bot made from a named department, and offers none while creating a department", () => {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(TeamDialog, { section: "Research", onClose })));
    flushSync(() => newBotButton()!.click());
    expect(created()).toMatchObject({ section: "Research" });
    flushSync(() => created().onCreated(bot("made", "Nova", "Research")));
    expect(onClose).not.toHaveBeenCalled();

    flushSync(() => root.render(createElement(TeamDialog, { onClose })));
    expect(newBotButton()).toBeUndefined();
  });
});
