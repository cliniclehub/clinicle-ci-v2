// Spec C-4 tests 1 to 7 (the parts the Roles page and a person's page use): what a box shows with a draft, what its pop-up says and
// offers, which drafts survive a reload, and where the arrow keys go.
import { describe, expect, it } from "vitest";

import type { Box, BoxChange } from "../../../../../be/ai/shared/access";
import { applyDraft, boxKey, nextFocus, personalChanges, popupFor, reapplyDrafts, reasonFor, rowKept, shownState, summaryCounts, type PopupCtx } from "./model";

const box = (over: Partial<Box> = {}): Box => ({ area: "bots", action: "view", state: "none", effective: false, sources: [], mayChange: true, ...over });
const fromRole = { kind: "role" as const, roleId: "r_nurse", name: "Nurse", scope: "all" as const };
const add: BoxChange = { area: "bots", action: "view", set: "add" };
const remove: BoxChange = { ...add, set: "remove" };
const clear: BoxChange = { ...add, set: "clear" };
const ctx = (over: Partial<PopupCtx> = {}): PopupCtx => ({ mode: "person", name: "Dana", date: () => "1 Dec", list: (names) => names.join(" and "), departments: "Ops", ...over });

describe("shownState", () => {
  it("maps each server state with no draft", () => {
    expect((["role", "personal-add", "personal-remove", "none", "owner"] as const).map((state) => shownState(box({ state }), undefined, "person")))
      .toEqual(["role", "mine", "removed", "none", "owner"]);
  });
  it("a person's draft moves the box and knows when the roles give it", () => {
    expect(shownState(box({ state: "none" }), add, "person")).toBe("mine");
    expect(shownState(box({ state: "role", sources: [fromRole] }), remove, "person")).toBe("removed");
    expect(shownState(box({ state: "personal-add" }), remove, "person")).toBe("none");
    expect(shownState(box({ state: "personal-remove", sources: [fromRole] }), add, "person")).toBe("role");
    expect(shownState(box({ state: "personal-remove", sources: [fromRole] }), clear, "person")).toBe("role");
    expect(shownState(box({ state: "personal-add" }), clear, "person")).toBe("none");
    expect(shownState(box({ state: "owner" }), remove, "person")).toBe("owner");
  });
  it("a role has two states: in it or not", () => {
    expect(shownState(box({ state: "none" }), add, "role")).toBe("role");
    expect(shownState(box({ state: "role", sources: [fromRole] }), remove, "role")).toBe("none");
  });
});

describe("drafts", () => {
  it("a draft that puts the box back where it was is dropped", () => {
    const ticked = box({ state: "role", sources: [fromRole] });
    const one = applyDraft(new Map(), ticked, remove, "role");
    expect(one.get(boxKey(ticked))).toEqual(remove);
    expect(applyDraft(one, ticked, add, "role").size).toBe(0);
    expect(applyDraft(one, ticked, null, "role").size).toBe(0);
  });
  it("a role box ticked at another scope is a change, at the same scope is not", () => {
    const ticked = box({ state: "role", sources: [fromRole] });
    expect(applyDraft(new Map(), ticked, { ...add, scope: "in" }, "role").size).toBe(1);
    expect(applyDraft(new Map(), ticked, { ...add, scope: "all" }, "role").size).toBe(0);
  });
  it("after a reload keeps the drafts that still change the box and drops the rest", () => {
    const stale = box({ state: "none" });
    const other = box({ area: "rooms", action: "view", state: "none" });
    const drafts = new Map([[boxKey(stale), add], [boxKey(other), { ...add, area: "rooms" }]]);
    const fresh = [box({ state: "role", sources: [fromRole] }), other];
    expect([...reapplyDrafts(drafts, fresh, "role").keys()]).toEqual([boxKey(other)]);
  });
});

describe("popupFor", () => {
  it("says where each state comes from and offers only what can be done", () => {
    expect(popupFor(box({ state: "role", sources: [fromRole] }), undefined, ctx())).toEqual({
      sentences: [{ key: "access.pop.role", params: { roles: "Nurse" } }], buttons: ["remove"] });
    expect(popupFor(box({ state: "role", sources: [{ ...fromRole, scope: "in" }] }), undefined, ctx()).sentences[0])
      .toEqual({ key: "access.pop.roleScoped", params: { role: "Nurse", departments: "Ops" } });
    const mine = box({ state: "personal-add", personal: { by: "Sam", at: 1 } });
    expect(popupFor(mine, undefined, ctx())).toEqual({ sentences: [{ key: "access.pop.mine", params: { name: "Dana", by: "Sam", date: "1 Dec" } }], buttons: ["back", "activity"] });
    expect(popupFor({ ...mine, sources: [fromRole] }, undefined, ctx()).sentences[0]!.key).toBe("access.pop.mineAlso");
    const removed = box({ state: "personal-remove", personal: { by: "Sam", at: 1 }, sources: [fromRole] });
    expect(popupFor(removed, undefined, ctx()).sentences[0]).toEqual({ key: "access.pop.removed", params: { name: "Dana", by: "Sam", date: "1 Dec", roles: "Nurse" } });
    expect(popupFor({ ...removed, sources: [] }, undefined, ctx()).sentences[0]!.key).toBe("access.pop.removedIdle");
    expect(popupFor(box(), undefined, ctx())).toEqual({ sentences: [{ key: "access.pop.none", params: {} }], buttons: ["give"] });
    expect(popupFor(box({ state: "owner" }), undefined, ctx())).toEqual({ sentences: [{ key: "access.pop.owner", params: {} }], buttons: [] });
  });
  it("a box the viewer can't change gives the reason and no button", () => {
    expect(popupFor(box({ mayChange: false }), undefined, ctx()).buttons).toEqual([]);
    expect(popupFor(box({ mayChange: false }), undefined, ctx()).sentences.map((one) => one.key)).toEqual(["access.pop.none", "access.pop.cantGive"]);
    expect(popupFor(box({ mayChange: false, code: "access_admins_only" }), undefined, ctx({ mode: "role" })).sentences).toEqual([{ key: "serverError.access.adminsOnly", params: {} }]);
    const audience = box({ state: "role", mayChange: false, code: "audience_item", sources: [{ kind: "audience", name: "Front desk" }] });
    expect(popupFor(audience, undefined, ctx({ mode: "role" }))).toEqual({
      sentences: [{ key: "serverError.access.audienceItem", params: {} }, { key: "access.pop.audience", params: { group: "Front desk" } }], buttons: ["audience"] });
  });
  it("a draft says it is not saved and offers Undo; a role with several scopes offers them", () => {
    expect(popupFor(box(), add, ctx()).buttons).toEqual(["undo"]);
    expect(popupFor(box(), add, ctx()).sentences.at(-1)).toEqual({ key: "access.pop.unsaved", params: {} });
    expect(popupFor(box({ state: "role", sources: [fromRole] }), undefined, ctx({ mode: "role", scopes: ["all", "in"] })).scopes).toEqual(["all", "in"]);
    expect(popupFor(box(), undefined, ctx({ mode: "role", scopes: ["all"] })).scopes).toBeUndefined();
  });
});

describe("nextFocus", () => {
  const grid = [["a1", "a2", null, "a4"], [null, null, null, null], ["c1", null, "c3", "c4"]];
  it("skips empty cells and wraps rows", () => {
    expect(nextFocus(grid, "a2", "ArrowRight", false)).toBe("a4");
    expect(nextFocus(grid, "a4", "ArrowRight", false)).toBe("c1");
    expect(nextFocus(grid, "c1", "ArrowLeft", false)).toBe("a4");
    expect(nextFocus(grid, "a1", "ArrowDown", false)).toBe("c1");
    expect(nextFocus(grid, "a2", "ArrowDown", false)).toBe("a2");
    expect(nextFocus(grid, "c4", "ArrowUp", false)).toBe("a4");
    expect(nextFocus(grid, "a2", "Home", false)).toBe("a1");
    expect(nextFocus(grid, "a2", "End", false)).toBe("a4");
  });
  it("mirrors Left and Right in a right-to-left page", () => {
    expect(nextFocus(grid, "a1", "ArrowLeft", true)).toBe("a2");
    expect(nextFocus(grid, "a2", "ArrowRight", true)).toBe("a1");
  });
});

describe("a person's personal changes and summary", () => {
  const given = box({ area: "bots", action: "edit", state: "personal-add" });
  const taken = box({ area: "knowledge", action: "export", state: "personal-remove", sources: [fromRole] });
  const plain = box({ area: "bots", action: "view", state: "role", sources: [fromRole] });
  const use = (id: string, state: Box["state"] = "role") => box({ area: "bots", action: "use", item: `bot:${id}`, state, effective: state !== "none" });

  it("lists saved and draft personal changes in the boxes' order, as given or taken away (test 4)", () => {
    expect(personalChanges([plain, given, taken], new Map())).toEqual([{ box: given, added: true }, { box: taken, added: false }]);
    const drafts = new Map([[boxKey(given), { ...add, action: "edit" as const, set: "clear" as const }], [boxKey(plain), { ...add, set: "remove" as const }]]);
    expect(personalChanges([plain, given, taken], drafts).map((one) => [one.box.action, one.added])).toEqual([["view", false], ["export", false]]);
  });

  it("counts the bots they can use, Knowledge Bases and clinic data views, and personal changes, drafts included (test 5)", () => {
    const space = (id: string, state: Box["state"]) => box({ area: "knowledge", action: "view", item: `knowledge-space:${id}`, state });
    const data = box({ area: "clinic-data", action: "view", item: "mapping-set:m1", state: "role", sources: [fromRole] });
    const boxes = [use("a"), use("b", "none"), space("k1", "role"), space("k2", "none"), data, given, taken];
    expect(summaryCounts(boxes, new Map())).toEqual({ bots: 1, knowledge: 1, data: 1, personal: 2 });
    const drafts = new Map([[boxKey(use("b", "none")), { area: "bots", item: "bot:b", action: "use" as const, set: "add" as const }], [boxKey(data), { area: "clinic-data", item: "mapping-set:m1", action: "view" as const, set: "remove" as const }]]);
    expect(summaryCounts(boxes, drafts)).toEqual({ bots: 2, knowledge: 1, data: 0, personal: 4 });
  });
});

describe("rowKept", () => {
  const row = (labels: string[], ...boxes: Box[]) => ({ labels, boxes });
  const held = box({ state: "role", effective: true, sources: [fromRole] }), mine = box({ state: "personal-add", effective: true }), off = box();
  it("matches the search on any label, in either language, ignoring case (test 6)", () => {
    expect(rowKept(row(["Bots", "الوكلاء"], off), new Map(), "BOT", "all")).toBe(true);
    expect(rowKept(row(["Bots", "الوكلاء"], off), new Map(), "وكلاء", "all")).toBe(true);
    expect(rowKept(row(["Bots"], off), new Map(), "routines", "all")).toBe(false);
  });
  it("'Personal changes' keeps rows with a personal box or a draft; 'Only what they can do' keeps rows with a box that is on", () => {
    expect(rowKept(row(["A"], held), new Map(), "", "personal")).toBe(false);
    expect(rowKept(row(["A"], held, mine), new Map(), "", "personal")).toBe(true);
    expect(rowKept(row(["A"], off), new Map([[boxKey(off), add]]), "", "personal")).toBe(true);
    expect(rowKept(row(["A"], off), new Map(), "", "can")).toBe(false);
    expect(rowKept(row(["A"], off, held), new Map(), "", "can")).toBe(true);
    expect(rowKept(row(["A"], off), new Map([[boxKey(off), add]]), "", "can")).toBe(true);
  });
});

it("words a locked data set's refusal in S34-3's words, the same as the server's errorKey", () => {
  expect(popupFor(box({ mayChange: false, code: "access_owner_tier" }), undefined, ctx({ mode: "role" })).sentences).toEqual([{ key: "serverError.access.ownerTier", params: {} }]);
  expect(reasonFor("access_owner_tier")).toBe("serverError.access.ownerTier");
});
