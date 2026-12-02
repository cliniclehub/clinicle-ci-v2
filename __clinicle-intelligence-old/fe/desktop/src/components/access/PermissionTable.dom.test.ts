// @vitest-environment happy-dom
// Spec C-4 tests 8 to 12: the table's headers and `—` cells, each box's spoken name, the legend, the last row, the admins-only
// and audience boxes, one tab stop with arrow keys and the pop-up, and "+ N more".
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Box, BoxChange } from "../../../../../be/ai/shared/access";
import { setLocale } from "@/lib/i18n";
import { Legend, PermissionTable } from "./PermissionTable";
import { boxKey, type Drafts, type Mode } from "./model";
import { boxes, CATALOG, ITEMS } from "./test-fixtures";

let host: HTMLDivElement;
let root: Root;
const changes: Array<{ box: Box; change: BoxChange | null }> = [];
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = (mode: Mode = "role", drafts: Drafts = new Map(), over: Partial<Parameters<typeof PermissionTable>[0]> = {}) => {
  flushSync(() => root.render(createElement(PermissionTable, {
    catalog: CATALOG, boxes: boxes(), items: ITEMS, mode, subject: mode === "role" ? "Nurse" : "Dana", drafts,
    onChange: (box: Box, change: BoxChange | null) => changes.push({ box, change }), onAudience: vi.fn(), ...over,
  })));
};
const box = (key: string) => host.querySelector<HTMLButtonElement>(`[data-box="${key}"]`)!;
const key = (area: string, action: string, item = "") => boxKey({ area, action: action as never, ...(item ? { item } : {}) });

beforeEach(() => {
  setLocale("en");
  changes.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("heads the eight actions in order with Print sixth, and draws no button where an action doesn't exist", () => {
  show();
  const heads = [...host.querySelectorAll("thead th")].map((th) => th.textContent);
  expect(heads).toEqual(["Area", "View", "Create", "Edit", "Delete", "Export", "Print", "Approve", "Use"]);
  const row = host.querySelector('[data-access-row="settings-ai"]')!;
  const cells = [...row.querySelectorAll("td")];
  expect(cells).toHaveLength(8);
  expect(cells[1]!.getAttribute("aria-hidden")).toBe("true");
  expect(cells[1]!.querySelector("button")).toBeNull();
  expect(cells[5]!.textContent).toBe("—");
});

it("names each box by action, item and state, and the legend shows the same marks with text", () => {
  show("person");
  expect(box(key("bots", "view")).getAttribute("aria-label")).toBe("View · Bots: From their roles");
  expect(box(key("bots", "create")).getAttribute("aria-label")).toBe("Create · Bots: Not allowed");
  expect(box(key("owner-backups", "export")).getAttribute("aria-label")).toContain("Owner only");
  const drafts: Drafts = new Map([[key("bots", "create"), { area: "bots", action: "create", set: "add", scope: "all" }]]);
  show("person", drafts);
  expect(box(key("bots", "create")).getAttribute("aria-label")).toBe("Create · Bots: Given to Dana only, not saved yet");
  flushSync(() => root.render(createElement(Legend, { mode: "person", name: "Dana" })));
  expect([...host.querySelectorAll("[data-access-legend] li")].map((li) => li.textContent)).toEqual(
    ["From their roles", "Given to Dana only", "Removed for Dana only", "Not allowed", "Owner only"]);
  expect(host.querySelectorAll("[data-access-mark]")).toHaveLength(5);
});

it("ends with the private-conversations line, which has no box; an admins-only box is can't-change with its tag; an audience item points to the Access Map", async () => {
  show();
  const last = host.querySelector("tbody tr:last-child")!;
  expect(last.hasAttribute("data-access-private") || last.querySelector("[data-access-private]") !== null).toBe(true);
  expect(last.querySelector("button")).toBeNull();
  expect(last.textContent).toContain("Private conversations are never readable by anyone else");
  const ai = box(key("settings-ai", "view"));
  expect(ai.getAttribute("aria-label")).toBe("View · AI engines and voice: Not allowed, you can't change this");
  expect(host.querySelector('[data-access-row="settings-ai"]')!.textContent).toContain("Admins only for now");
  ai.click();
  await settle();
  expect(host.querySelector("[role=dialog]")!.textContent).toContain("Only admins can have this for now");
  expect(host.querySelector("[role=dialog] button")).toBeNull();

  const caret = host.querySelector<HTMLButtonElement>('[data-access-row="knowledge"] button[aria-expanded]')!;
  caret.click();
  await settle();
  const space = box(key("knowledge", "view", "knowledge-space:k_front"));
  space.click();
  await settle();
  const dialog = host.querySelector("[role=dialog]")!;
  expect(dialog.textContent).toContain("From the Access Map: Front desk.");
  expect([...dialog.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Change who can use it on the Access Map"]);
});

it("has one tab stop, moves with the arrow keys, opens the pop-up, and gives focus back on Escape", async () => {
  show("person");
  const stops = [...host.querySelectorAll<HTMLButtonElement>("[data-box]")].filter((button) => button.tabIndex === 0);
  expect(stops).toHaveLength(1);
  const first = stops[0]!;
  expect(first.dataset.box).toBe(key("bots", "view"));
  first.focus();
  first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(document.activeElement).toBe(box(key("bots", "create")));
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(document.activeElement, "no row below has a Create box").toBe(box(key("bots", "create")));
  const target = box(key("bots", "view"));
  target.focus();
  target.click();
  await settle();
  const dialog = host.querySelector<HTMLElement>("[role=dialog]")!;
  expect(dialog.textContent).toContain("From their roles: Nurse");
  expect(document.activeElement).toBe(dialog.querySelector("button"));
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  expect(host.querySelector("[role=dialog]")).toBeNull();
  expect(document.activeElement).toBe(target);
});

it("shows three items then + N more, which reveals the rest", async () => {
  show();
  expect(host.querySelectorAll('[data-access-row^="bots|"]')).toHaveLength(0);
  host.querySelector<HTMLButtonElement>('[data-access-row="bots"] button[aria-expanded]')!.click();
  await settle();
  expect(host.querySelectorAll('[data-access-row^="bots|"]')).toHaveLength(3);
  const more = [...host.querySelectorAll("button")].find((button) => button.textContent === "+ 2 more")!;
  more.click();
  await settle();
  expect(host.querySelectorAll('[data-access-row^="bots|"]')).toHaveLength(5);
  expect(host.querySelector('[data-access-row="bots"]')!.textContent).toContain("1 of 5");
});

it("says an expanded item area has nothing in it yet (§C-3.9)", async () => {
  show("role", new Map(), { items: { bot: ITEMS.bot } });
  const caret = host.querySelector<HTMLButtonElement>('[data-access-row="knowledge"] button[aria-expanded]')!;
  caret.click();
  await settle();
  expect(caret.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector('[data-access-items-empty="knowledge"]')?.textContent).toBe("No Knowledge bases yet.");
  host.querySelector<HTMLButtonElement>('[data-access-row="bots"] button[aria-expanded]')!.click();
  await settle();
  expect(host.querySelector('[data-access-items-empty="bots"]'), "an area with items lists them").toBeNull();
});

it("reads on one line per cell: a short scope word with the full one as its tooltip, headers that don't wrap, the caret beside its label", () => {
  show("role", new Map(), { boxes: boxes({ "bots.view": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "in" }] } }) });
  const tag = box(key("bots", "view")).querySelector<HTMLElement>("[data-access-scope]")!;
  expect(tag.textContent).toBe("Depts");
  expect(tag.title).toBe("In departments");
  expect(tag.className).toContain("whitespace-nowrap");
  for (const th of host.querySelectorAll("thead th:not(:first-child)")) expect(th.className).toContain("whitespace-nowrap");
  const caret = host.querySelector<HTMLButtonElement>('[data-access-row="bots"] button[aria-expanded]')!;
  const line = caret.parentElement!;
  expect(line.className).not.toContain("flex-wrap");
  expect(caret.nextElementSibling!.querySelector("bdi")!.textContent).toBe("Bots");
  setLocale("ar");
  show("role", new Map(), { boxes: boxes({ "bots.view": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "in" }] } }) });
  expect(box(key("bots", "view")).querySelector("[data-access-scope]")!.textContent).toBe("الأقسام");
});

// A clinic role's Clinic data items (SPEC-P34 P4 §3.6): ticked like any role box; a locked set the editor may not open says so.
const DATA = { ...CATALOG, areas: [...CATALOG.areas, { id: "clinic-data", labelKey: "permissions.area.clinic-data", group: "knowledge", actions: ["view" as const], scopes: ["all" as const], items: { view: ["mapping-set" as const] } }] };
const SETS = { ...ITEMS, "mapping-set": [{ id: "m_visits", name: "Visits", department: "" }, { id: "m_pay", name: "Payments", department: "Finance" }] };
const dataBoxes = (): Box[] => [...boxes(), ...["m_visits", "m_pay"].map((id): Box => ({ area: "clinic-data", item: `mapping-set:${id}`, action: "view", state: "none", effective: false, sources: [], mayChange: id === "m_visits", ...(id === "m_pay" ? { code: "access_owner_tier" } : {}) })),
  { area: "clinic-data", action: "view", state: "none", effective: false, sources: [], mayChange: true }];

it("ticks a data set on a clinic role with its item, and explains a locked set the editor may not open, in both languages", async () => {
  show("role", new Map(), { catalog: DATA, boxes: dataBoxes(), items: SETS });
  host.querySelector<HTMLButtonElement>('[data-access-row="clinic-data"] button[aria-expanded]')!.click();
  await settle();
  const visits = box(key("clinic-data", "view", "mapping-set:m_visits"));
  expect(visits.getAttribute("role")).toBe("checkbox");
  visits.click();
  expect(changes.at(-1)!.change).toEqual({ area: "clinic-data", item: "mapping-set:m_visits", action: "view", set: "add" });
  const locked = box(key("clinic-data", "view", "mapping-set:m_pay"));
  expect(locked.getAttribute("aria-label")).toBe("View · Payments: Not allowed, you can't change this");
  locked.click();
  await settle();
  expect(host.querySelector("[role=dialog]")!.textContent).toContain("Only the owner can open finance or restricted data to a role.");
  expect(changes).toHaveLength(1);
  setLocale("ar");
  show("role", new Map(), { catalog: DATA, boxes: dataBoxes(), items: SETS });
  expect(host.querySelector("[role=dialog]")!.textContent).toContain("لا يفتح بيانات المالية أو البيانات المقيّدة لدور إلا المالك.");
});
