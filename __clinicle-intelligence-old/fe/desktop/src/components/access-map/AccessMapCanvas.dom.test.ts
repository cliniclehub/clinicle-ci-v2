// @vitest-environment happy-dom
import { act, createElement, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMapChanges, type AccessMapBot, type AccessMapChange, type AccessMapView, type PersonRoster } from "../../../../../be/ai/shared/access-map";
import { setLocale } from "@/lib/i18n";
import { AccessMapCanvas } from "./AccessMapCanvas";
import { MAP_DRAG_TYPE, type AccessMapCanvasProps, type MapSelection } from "./contract";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string, botType: AccessMapBot["botType"], access: AccessMapBot["access"], extra: Partial<AccessMapBot> = {}): AccessMapBot => ({
  id, name, description: "", botType, state: access ? "active" : null, version: access ? 1 : null, access, knowledge: true, delegation: null, hasDraft: false, ...extra,
});

const base: AccessMapView = {
  revision: "r1",
  teams: [
    { id: "pharmacy", name: "Pharmacy", members: ["dana@clinic.test"], description: "Dispensing", color: "teal" },
    { id: "front", name: "Front desk", members: ["sara@clinic.test"], description: "", color: null },
  ],
  people: [
    { email: "dana@clinic.test", name: "Dana Haddad", role: "member" },
    { email: "sara@clinic.test", name: "Sara Nasser", role: "member" },
    { email: "omar@clinic.test", name: "Omar Saleh", role: "admin" },
  ],
  bots: [
    bot("orc_a", "Clinical orchestrator", "orchestrator", { everyone: false, teams: ["pharmacy"], people: [] }, { delegation: { scope: "accessible", agentIds: [] } }),
    bot("orc_b", "Front orchestrator", "orchestrator", { everyone: false, teams: ["front"], people: [] }, { delegation: { scope: "listed", agentIds: ["billing"] } }),
    bot("dosage", "Dosage assistant", "document", { everyone: false, teams: ["pharmacy"], people: [] }),
    bot("billing", "Billing codes", "analytics", { everyone: false, teams: ["front"], people: [] }),
    bot("policies", "Clinic policies", "document", { everyone: true, teams: [], people: [] }),
    bot("triage", "Triage notes", "hybrid", { everyone: false, teams: [], people: ["dana@clinic.test"] }),
    bot("draft", "Draft bot", null, null),
  ],
  orchestratorOrder: ["orc_a", "orc_b"],
  layout: {},
};

let root: Root | null = null;

function mount(options: Partial<AccessMapCanvasProps> & { staged?: AccessMapChange[] } = {}) {
  const { staged: initial = [], ...props } = options;
  const host = document.createElement("div");
  document.body.append(host);
  const onStage = vi.fn<(changes: AccessMapChange[]) => void>();
  const onLayout = vi.fn();
  const onSelect = vi.fn<(selection: MapSelection) => void>();
  function Harness() {
    const [staged, setStaged] = useState(initial);
    const [selection, setSelection] = useState<MapSelection>(null);
    const view = useMemo(() => applyMapChanges(base, staged), [staged]);
    return createElement(AccessMapCanvas, {
      base, view, selection, viewAs: null, canEdit: true, onLayout,
      onSelect: (next) => { onSelect(next); setSelection(next); },
      onStage: (changes) => { onStage(changes); setStaged((previous) => [...previous, ...changes]); },
      ...props,
    });
  }
  root = createRoot(host);
  act(() => root!.render(createElement(Harness)));
  return { host, onStage, onLayout, onSelect };
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T & HTMLElement>(selector)!;
const chip = (zone: string, botId: string) => $(`[data-chip][data-zone-key="${zone}"][data-bot-id="${botId}"]`);
const announcement = () => $("[data-announcement]").textContent;

function pointer(target: Element, type: string, x: number, y: number, buttons = 1) {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, button: 0, buttons, isPrimary: true }));
}

/** Presses on `from`, moves past the drag threshold over `over`, and releases there. */
function drag(from: Element, over: Element | null, { release = true } = {}) {
  const elementFromPoint = vi.spyOn(document, "elementFromPoint").mockReturnValue(over);
  act(() => pointer(from, "pointerdown", 100, 100));
  act(() => pointer(from, "pointermove", 140, 160));
  act(() => pointer(from, "pointermove", 180, 220));
  if (release) act(() => pointer(from, "pointerup", 180, 220, 0));
  return elementFromPoint;
}

function paletteDrop(target: Element, item: unknown) {
  const transfer = { types: [MAP_DRAG_TYPE], dropEffect: "none", getData: (type: string) => type === MAP_DRAG_TYPE ? JSON.stringify(item) : "" };
  for (const type of ["dragover", "drop"]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    act(() => { target.dispatchEvent(event); });
  }
}

function key(target: Element, keyName: string, init: KeyboardEventInit = {}) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init })); });
}

beforeEach(() => { setLocale("en"); });
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("AccessMapCanvas", () => {
  it("draws the band in precedence order, every zone, and each bot with its ID", () => {
    mount();
    const band = [...document.querySelectorAll<HTMLElement>("[data-band-item]")];
    expect(band.map((item) => item.dataset.bandItem)).toEqual(["orc_a", "orc_b"]);
    expect(band[0]!.textContent).toContain("1");
    expect(band[0]!.textContent).toContain("Every bot the person may use");
    expect(band[1]!.textContent).toContain("Only 1 listed bot");
    expect([...document.querySelectorAll<HTMLElement>("[data-zone]")].map((zone) => zone.dataset.zone)).toEqual(["everyone", "team:pharmacy", "team:front", "people"]);
    expect(chip("team:pharmacy", "dosage").textContent).toContain("Dosage assistant");
    expect(chip("team:pharmacy", "dosage").querySelector(".font-mono")!.textContent).toBe("dosage");
    expect(chip("team:pharmacy", "orc_a")).not.toBeNull();
    expect(chip("everyone", "policies")).not.toBeNull();
    expect($('[data-person="dana@clinic.test"]').textContent).toContain("Triage notes");
    expect(document.querySelector('[data-bot-id="draft"]')).toBeNull();
    expect($('[data-zone="team:pharmacy"] [data-member="dana@clinic.test"]')).not.toBeNull();
  });

  it("marks staged grants dashed, removals struck through and a reordered band", () => {
    mount({ staged: [
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "front" } },
      { kind: "revoke", botId: "billing", target: { kind: "team", id: "front" } },
      { kind: "addMember", teamId: "front", email: "omar@clinic.test" },
      { kind: "orderOrchestrators", botIds: ["orc_b", "orc_a"] },
    ] });
    expect(chip("team:front", "dosage").dataset.staged).toBe("added");
    expect(chip("team:front", "dosage").className).toContain("border-dashed");
    expect(chip("team:front", "billing").dataset.staged).toBe("removed");
    expect(chip("team:front", "billing").querySelector(".line-through")).not.toBeNull();
    expect(chip("team:pharmacy", "dosage").dataset.staged).toBeUndefined();
    expect($('[data-zone="team:front"] [data-member="omar@clinic.test"]').dataset.staged).toBe("added");
    expect($('[data-band-item="orc_b"]').dataset.staged).toBe("moved");
    expect($('[data-band-item="orc_b"]').textContent).toContain("was 2");
    expect($("[data-canvas-bar] [data-legend]")).not.toBeNull();
  });

  it("highlights every place a bot appears while one of them is hovered or focused", () => {
    mount({ staged: [{ kind: "grant", botId: "dosage", target: { kind: "everyone" } }] });
    act(() => chip("team:pharmacy", "dosage").querySelector<HTMLElement>("[data-chip-button]")!.focus());
    expect([...document.querySelectorAll<HTMLElement>('[data-bot-id="dosage"][data-highlighted]')].map((item) => item.dataset.zoneKey)).toEqual(["everyone", "team:pharmacy"]);
    expect(chip("everyone", "policies").dataset.highlighted).toBeUndefined();
  });

  it("grants a bot dropped from the palette on a zone or a person, and refuses an unpublished one", () => {
    const { onStage } = mount();
    paletteDrop($('[data-zone="team:front"]'), { kind: "bot", botId: "dosage" });
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "grant", botId: "dosage", target: { kind: "team", id: "front" } }]);
    expect(announcement()).toBe("Dosage assistant goes to Front desk when you publish.");
    expect(chip("team:front", "dosage").dataset.staged).toBe("added");

    paletteDrop($('[data-person="dana@clinic.test"]'), { kind: "bot", botId: "policies" });
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "grant", botId: "policies", target: { kind: "person", email: "dana@clinic.test" } }]);

    paletteDrop($('[data-zone="team:pharmacy"]'), { kind: "bot", botId: "draft" });
    paletteDrop($('[data-zone="team:pharmacy"]'), { kind: "bot", botId: "dosage" });
    expect(onStage).toHaveBeenCalledTimes(2);
    expect(announcement()).toBe("Pharmacy already has Dosage assistant.");
  });

  it("adds a person dropped on a group, and gives one dropped on People a card to drop bots on", () => {
    const { onStage } = mount();
    paletteDrop($('[data-zone="team:pharmacy"]'), { kind: "person", email: "Omar@Clinic.test" });
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "addMember", teamId: "pharmacy", email: "omar@clinic.test" }]);
    expect($('[data-zone="team:pharmacy"] [data-member="omar@clinic.test"]').dataset.staged).toBe("added");
    expect(announcement()).toBe("Omar Saleh joins Pharmacy when you publish.");

    expect(document.querySelector('[data-person="sara@clinic.test"]')).toBeNull();
    paletteDrop($('[data-zone="people"]'), { kind: "person", email: "sara@clinic.test" });
    expect($('[data-person="sara@clinic.test"]')).not.toBeNull();
    paletteDrop($('[data-zone="everyone"]'), { kind: "person", email: "sara@clinic.test" });
    expect(onStage).toHaveBeenCalledTimes(1);
  });

  it("moves a chip dragged to another zone and takes it away when dropped on empty canvas", () => {
    const { onStage } = mount();
    drag(chip("team:pharmacy", "dosage"), $('[data-zone="team:front"] header'));
    expect(onStage).toHaveBeenLastCalledWith([
      { kind: "revoke", botId: "dosage", target: { kind: "team", id: "pharmacy" } },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "front" } },
    ]);
    expect(chip("team:pharmacy", "dosage").dataset.staged).toBe("removed");
    expect(chip("team:front", "dosage").dataset.staged).toBe("added");
    expect(announcement()).toBe("Dosage assistant moves from Pharmacy to Front desk when you publish.");

    drag(chip("everyone", "policies"), $("[data-canvas-world]"));
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "revoke", botId: "policies", target: { kind: "everyone" } }]);
    drag(chip("team:front", "billing"), $("[data-band]"));
    expect(onStage).toHaveBeenCalledTimes(2);
  });

  it("shows a ghost while dragging and cancels the drag on Escape", () => {
    const { onStage } = mount();
    const from = chip("team:pharmacy", "dosage");
    drag(from, $('[data-zone="team:front"]'), { release: false });
    expect($("[data-drag-ghost]").textContent).toContain("Move to Front desk");
    expect($('[data-zone="team:front"]').className).toContain("ring-2");
    key($("[data-canvas-viewport]"), "Escape");
    expect(document.querySelector("[data-drag-ghost]")).toBeNull();
    act(() => pointer(from, "pointerup", 180, 220, 0));
    expect(onStage).not.toHaveBeenCalled();
    expect(announcement()).toBe("Drag cancelled. Nothing changed.");
  });

  it("moves a chip from its menu with the keyboard alone and keeps focus on it", () => {
    const { onStage } = mount();
    const button = chip("team:pharmacy", "dosage").querySelector<HTMLElement>("[data-chip-button]")!;
    act(() => button.focus());
    key(button, "F10", { shiftKey: true });
    const menu = $("[data-chip-menu-popup]");
    expect(menu.getAttribute("role")).toBe("menu");
    expect(document.activeElement?.textContent).toContain("Move to…");
    key(menu, "ArrowDown");
    expect(document.activeElement?.textContent).toContain("Also give to…");
    key(menu, "ArrowUp");
    act(() => (document.activeElement as HTMLElement).click());
    const targets = [...document.querySelectorAll<HTMLButtonElement>("[data-target-key]")];
    expect(targets.map((target) => target.dataset.targetKey)).toEqual(["everyone", "team:pharmacy", "team:front",
      "person:dana@clinic.test", "person:omar@clinic.test", "person:sara@clinic.test"]);
    expect(targets[1]!.disabled).toBe(true);
    act(() => targets[2]!.click());
    expect(onStage).toHaveBeenLastCalledWith([
      { kind: "revoke", botId: "dosage", target: { kind: "team", id: "pharmacy" } },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "front" } },
    ]);
    expect(document.querySelector("[data-chip-menu-popup]")).toBeNull();
    expect(document.activeElement).toBe(chip("team:front", "dosage").querySelector("[data-chip-button]"));
  });

  it("gives a bot to one more place, removes it, and restores a removal from the menu", () => {
    const { onStage } = mount();
    act(() => chip("team:front", "billing").querySelector<HTMLElement>("[data-chip-menu]")!.click());
    act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent?.includes("Also give to…"))!.click());
    expect($('[data-target-key="team:front"]').hasAttribute("disabled")).toBe(true);
    act(() => $('[data-target-key="person:omar@clinic.test"]').click());
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "grant", botId: "billing", target: { kind: "person", email: "omar@clinic.test" } }]);

    key(chip("team:front", "billing").querySelector("[data-chip-button]")!, "Delete");
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "revoke", botId: "billing", target: { kind: "team", id: "front" } }]);
    expect(chip("team:front", "billing").dataset.staged).toBe("removed");

    act(() => chip("team:front", "billing").querySelector<HTMLElement>("[data-chip-menu]")!.click());
    const items = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
    expect(items.map((item) => item.textContent)).toEqual(["Keep it here"]);
    act(() => items[0]!.click());
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "grant", botId: "billing", target: { kind: "team", id: "front" } }]);
  });

  it("closes the menu on Escape and returns focus to what opened it", () => {
    mount();
    const trigger = chip("team:pharmacy", "dosage").querySelector<HTMLElement>("[data-chip-menu]")!;
    act(() => trigger.click());
    act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")][0]!.click());
    key($("[data-chip-menu-popup]"), "Escape");
    expect(document.activeElement?.textContent).toContain("Move to…");
    key($("[data-chip-menu-popup]"), "Escape");
    expect(document.querySelector("[data-chip-menu-popup]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("reorders the band with Alt and the arrow keys, its menu, and by dropping an orchestrator on a group", () => {
    const { onStage } = mount();
    const first = $('[data-band-item="orc_a"] [data-band-button]');
    act(() => first.focus());
    key(first, "ArrowRight", { altKey: true });
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "orderOrchestrators", botIds: ["orc_b", "orc_a"] }]);
    expect([...document.querySelectorAll<HTMLElement>("[data-band-item]")].map((item) => item.dataset.bandItem)).toEqual(["orc_b", "orc_a"]);
    expect(announcement()).toBe("Clinical orchestrator becomes orchestrator 2 when you publish.");
    expect(document.activeElement).toBe($('[data-band-item="orc_a"] [data-band-button]'));

    act(() => $('[data-band-item="orc_a"] [data-chip-menu]').click());
    act(() => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "Move earlier")!.click());
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "orderOrchestrators", botIds: ["orc_a", "orc_b"] }]);

    drag($('[data-band-item="orc_b"]'), $('[data-zone="team:pharmacy"]'));
    expect(onStage).toHaveBeenLastCalledWith([{ kind: "grant", botId: "orc_b", target: { kind: "team", id: "pharmacy" } }]);
    expect(chip("team:pharmacy", "orc_b").dataset.staged).toBe("added");
  });

  it("stages nothing and offers no menus when it is read-only", () => {
    const { onStage, onLayout } = mount({ canEdit: false });
    expect(document.querySelectorAll("[data-chip-menu]")).toHaveLength(0);
    expect($("[data-canvas-bar] [data-hint]").textContent).toContain("View only.");
    paletteDrop($('[data-zone="team:front"]'), { kind: "bot", botId: "dosage" });
    drag(chip("team:pharmacy", "dosage"), $('[data-zone="team:front"]'));
    key(chip("team:pharmacy", "dosage").querySelector("[data-chip-button]")!, "Delete");
    key($('[data-band-item="orc_a"] [data-band-button]'), "ArrowRight", { altKey: true });
    key($('[data-zone-handle="team:front"]'), "ArrowDown");
    expect(onStage).not.toHaveBeenCalled();
    expect(onLayout).not.toHaveBeenCalled();
    expect(document.querySelector("[data-drag-ghost]")).toBeNull();
  });

  it("dims what the person viewed cannot reach and badges the bots their orchestrator cannot route to", () => {
    const viewAs: PersonRoster = {
      person: { email: "dana@clinic.test", name: "Dana Haddad" },
      groups: [{ id: "pharmacy", name: "Pharmacy" }],
      orchestrator: { botId: "orc_a", name: "Clinical orchestrator" },
      outranked: [],
      bots: [{ botId: "dosage", name: "Dosage assistant", description: "", documents: 3, warnings: [] }],
      unreachable: [{ botId: "triage", name: "Triage notes", description: "", documents: 0, warnings: ["knowledgeOff"] }],
    };
    mount({ viewAs, staged: [{ kind: "grant", botId: "billing", target: { kind: "person", email: "sara@clinic.test" } }] });
    expect($('[data-zone="team:front"]').dataset.dimmed).toBe("true");
    expect($('[data-zone="team:pharmacy"]').dataset.dimmed).toBeUndefined();
    expect($('[data-zone="everyone"]').dataset.dimmed).toBeUndefined();
    expect(chip("team:pharmacy", "dosage").dataset.dimmed).toBeUndefined();
    expect(chip("everyone", "policies").dataset.dimmed).toBe("true");
    expect($('[data-person="sara@clinic.test"]').dataset.dimmed).toBe("true");
    expect($('[data-person="dana@clinic.test"]').dataset.dimmed).toBeUndefined();
    const badge = chip("person:dana@clinic.test", "triage").querySelector<HTMLElement>("[data-unreachable]")!;
    expect(badge.textContent).toBe("Not routed");
    expect(badge.title).toBe("Knowledge Base search is off");
    expect($('[data-band-item="orc_a"]').textContent).toContain("Their orchestrator");
    expect($('[data-band-item="orc_b"]').dataset.dimmed).toBe("true");
    expect($("[data-canvas-bar] [data-viewing-as]").textContent).toBe("Viewing as Dana Haddad");
  });

  it("selects what Enter or a click picks", () => {
    const { onSelect } = mount();
    act(() => chip("team:pharmacy", "dosage").querySelector<HTMLElement>("[data-chip-button]")!.click());
    expect(onSelect).toHaveBeenLastCalledWith({ kind: "bot", botId: "dosage" });
    expect(chip("team:pharmacy", "dosage").querySelector("[data-chip-button]")!.getAttribute("aria-pressed")).toBe("true");
    act(() => $('[data-zone-handle="team:front"]').click());
    expect(onSelect).toHaveBeenLastCalledWith({ kind: "team", teamId: "front" });
    act(() => $('[data-zone-handle="everyone"]').click());
    expect(onSelect).toHaveBeenLastCalledWith({ kind: "everyone" });
    act(() => $('[data-person-button="dana@clinic.test"]').click());
    expect(onSelect).toHaveBeenLastCalledWith({ kind: "person", email: "dana@clinic.test" });
  });

  it("keeps the hint, status and zoom controls in a bar below the canvas, never over a zone", () => {
    const { onStage } = mount();
    const viewport = $("[data-canvas-viewport]"), bar = $("[data-canvas-bar]");
    expect(viewport.contains(bar)).toBe(false);
    expect(viewport.nextElementSibling).toBe(bar);
    expect(bar.querySelector("[data-hint]")!.textContent).toBe("Drag a bot to another zone to move it, or onto empty space to take it away");
    expect(bar.querySelector('[aria-label="Zoom in"]')).not.toBeNull();
    expect(bar.querySelector<HTMLElement>("p.truncate")!.title).toBe("Drag a bot to another zone to move it, or onto empty space to take it away");
    paletteDrop($('[data-zone="team:front"]'), { kind: "bot", botId: "dosage" });
    expect(onStage).toHaveBeenCalledOnce();
    expect(bar.querySelector("[data-hint]")).toBeNull();
    expect(bar.querySelector("[role=status]")!.textContent).toBe("Dosage assistant goes to Front desk when you publish.");
  });

  describe("first view", () => {
    let size = { width: 420, height: 700 };
    const observers: Array<() => void> = [];
    beforeEach(() => {
      size = { width: 420, height: 700 };
      observers.length = 0;
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback: () => void) { observers.push(callback); }
        observe() {}
        disconnect() {}
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const { width, height } = this.hasAttribute("data-canvas-viewport") ? size : { width: 0, height: 0 };
        return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
      });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const resize = (width: number) => {
      size = { ...size, width };
      act(() => { for (const observer of observers) observer(); });
    };
    const camera = () => {
      const [, x, y, scale] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec($("[data-canvas-world]").style.transform)!;
      return { x: Number(x), y: Number(y), scale: Number(scale) };
    };
    const columns = () => new Set([...document.querySelectorAll<HTMLElement>("[data-zone]")].map((zone) => zone.style.left)).size;

    it("fits the map, never above 100%, and re-fits once when the canvas first grows wide", () => {
      mount();
      expect(columns()).toBe(1);
      const narrow = camera();
      expect(narrow.scale).toBeLessThanOrEqual(1);
      expect(narrow.scale).toBeGreaterThanOrEqual(0.6);

      resize(1100);
      expect(columns()).toBeGreaterThanOrEqual(2);
      const wide = camera();
      expect(wide).not.toEqual(narrow);
      expect(wide.scale).toBeLessThanOrEqual(1);
      expect(wide.scale).toBeGreaterThanOrEqual(0.6);
      const band = $("[data-band]");
      const right = Math.max(...[...document.querySelectorAll<HTMLElement>("[data-zone], [data-band]")].map((zone) => parseFloat(zone.style.left) + parseFloat(zone.style.width)));
      expect(wide.x + parseFloat(band.style.left) * wide.scale).toBeGreaterThanOrEqual(0);
      expect(wide.x + right * wide.scale).toBeLessThanOrEqual(1100);

      resize(1500);
      expect(camera()).toEqual(wide);
    });

    it("does not re-fit after the person has moved the camera themselves", () => {
      mount();
      act(() => $('[aria-label="Zoom in"]').click());
      const zoomed = camera();
      resize(1100);
      expect(camera()).toEqual(zoomed);
    });

    it("does not re-fit for a small growth", () => {
      mount();
      const first = camera();
      resize(480);
      expect(camera()).toEqual(first);
    });
  });

  it("saves zone positions after a header drag or arrow keys, debounced, without overlapping zones", () => {
    vi.useFakeTimers();
    const { onLayout } = mount();
    const handle = $('[data-zone-handle="team:front"]');
    act(() => handle.focus());
    key(handle, "ArrowDown");
    key(handle, "ArrowDown", { shiftKey: true });
    expect(onLayout).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(400); });
    expect(onLayout).toHaveBeenCalledOnce();
    const nodes = onLayout.mock.calls[0]![0] as Record<string, { x: number; y: number }>;
    expect(Object.keys(nodes).sort()).toEqual(["everyone", "people", "team:front", "team:pharmacy"]);
    const before = $('[data-zone="team:front"]');
    expect(nodes["team:front"]).toEqual({ x: parseFloat(before.style.left), y: parseFloat(before.style.top) });

    drag(handle, null);
    act(() => { vi.advanceTimersByTime(400); });
    expect(onLayout).toHaveBeenCalledTimes(2);
    const rects = [...document.querySelectorAll<HTMLElement>("[data-zone], [data-band]")].map((zone) => ({
      x: parseFloat(zone.style.left), y: parseFloat(zone.style.top), width: parseFloat(zone.style.width), height: parseFloat(zone.style.height),
    }));
    for (const [index, a] of rects.entries()) for (const b of rects.slice(index + 1)) {
      expect(a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).toBe(false);
    }
  });
});
