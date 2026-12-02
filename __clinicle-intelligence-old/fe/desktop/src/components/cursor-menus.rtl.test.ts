// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialState, StoreContext } from "@/state/store";
import { setTeamPeople } from "@/state/team-people";
import { OwnerPicker } from "./TeamOwner";
import { SectionPicker } from "./SidebarSectionPicker";
import { ThreadLinkContext, useThreadLinkMenu } from "./ThreadLinkMenu";
import { useRevealOriginalMenu } from "./RevealOriginalMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const rtl = (on: boolean) => vi.stubGlobal("getComputedStyle", () => ({ direction: on ? "rtl" : "ltr" }));
const store = { state: initialState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never;

beforeEach(() => {
  document.body.innerHTML = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
});
afterEach(() => {
  act(() => root.unmount());
  setTeamPeople(null);
  vi.unstubAllGlobals();
});

const open = (target: Element) => act(async () => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 500, clientY: 100 }));
});
const left = (selector: string) => document.querySelector<HTMLElement>(selector)!.style.left;

describe("a menu that opens at the pointer", () => {
  function Link() {
    const link = useThreadLinkMenu("https://example.test/thread");
    return createElement("div", null, createElement("button", { id: "link", onContextMenu: link.onContextMenu }), link.menu);
  }
  const thread = () => act(async () => root.render(createElement(ThreadLinkContext.Provider, { value: { assign: () => {} } }, createElement(Link))));

  it("the thread link menu opens rightward from the pointer left to right, leftward right to left", async () => {
    rtl(false);
    await thread();
    await open(document.getElementById("link")!);
    expect(left("[role=group]")).toBe("500px");
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    rtl(true);
    await thread();
    await open(document.getElementById("link")!);
    expect(left("[role=group]")).toBe("280px");
  });

  it("the thread link menu keeps to the edge it is clamped to", async () => {
    rtl(true);
    await thread();
    await act(async () => { document.getElementById("link")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })); });
    expect(left("[role=group]")).toBe("8px");
  });

  it("the reveal-original menu opens leftward from the pointer right to left", async () => {
    (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown") };
    function Attachment() {
      const reveal = useRevealOriginalMenu();
      return createElement("div", null, createElement("button", { id: "file", ...reveal.targetProps("/home/me/q3.pdf") }), reveal.menu);
    }
    for (const [direction, expected] of [[false, "500px"], [true, "240px"]] as const) {
      rtl(direction);
      await act(async () => root.render(createElement(Attachment)));
      await open(document.getElementById("file")!);
      expect(left("[role=group]")).toBe(expected);
      act(() => root.unmount());
      root = createRoot(document.body.appendChild(document.createElement("div")));
    }
    delete (window as { ogb?: unknown }).ogb;
  });

  // Right to left the sheet's right edge meets the pointer (500 - its w-[236px]); left to right the clamp stays the old vw - 260.
  it("the move-to-context picker opens leftward from the pointer right to left, and has the floor of 8px", async () => {
    for (const [direction, x, expected] of [[false, 500, "500px"], [true, 500, "264px"], [true, 100, "8px"], [false, 4, "8px"], [false, 990, "740px"]] as const) {
      document.documentElement.dir = direction ? "rtl" : "ltr";
      await act(async () => root.render(createElement(StoreContext.Provider, { value: store },
        createElement(SectionPicker, { current: undefined, anchor: { x, y: 100 }, onClose: () => {}, onAssign: () => {} }))));
      expect(left("[data-section-picker]")).toBe(expected);
      act(() => root.unmount());
      root = createRoot(document.body.appendChild(document.createElement("div")));
    }
    document.documentElement.dir = "";
  });

  it("the owner picker opens leftward from the pointer right to left", async () => {
    const you = { email: "bob@acme.test", name: "Bob", role: "member", you: true as const };
    setTeamPeople({ people: [you], me: you, admin: false, needsYou: [] });
    // Right to left the sheet's right edge meets the pointer: 500 - its w-[248px].
    for (const [direction, expected] of [[false, "500px"], [true, "252px"]] as const) {
      document.documentElement.dir = direction ? "rtl" : "ltr";
      await act(async () => root.render(createElement(StoreContext.Provider, { value: store },
        createElement(OwnerPicker, { target: { botId: "fox", current: null, x: 500, y: 100 }, onClose: () => {} }))));
      expect(left("[data-owner-picker]")).toBe(expected);
      act(() => root.unmount());
      root = createRoot(document.body.appendChild(document.createElement("div")));
    }
    document.documentElement.dir = "";
  });
});
