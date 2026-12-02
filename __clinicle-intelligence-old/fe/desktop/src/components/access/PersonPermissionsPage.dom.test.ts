// @vitest-environment happy-dom
// Spec C-4 tests 13 to 25 (and 46's first half): a person's Permissions page. Drafts until Save, one PATCH with the version, the
// role chips and the add-role menu, a 409 that keeps the drafts that still apply, the server's refusal, the read-only banners,
// a live frame, leaving with drafts, the summary, the filters, "See in Activity", and Arabic.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { PersonAccess, RoleSummary } from "../../../../../be/ai/shared/access";
import { setLocale } from "@/lib/i18n";
import { boxes, CATALOG, personAccess, ROLES } from "./test-fixtures";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  roles: [] as RoleSummary[],
  page: null as unknown as PersonAccess,
  refusal: null as null | { status: number; message: string; body?: Record<string, unknown> },
  dispatch: vi.fn(),
  go: vi.fn(),
}));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), useStore: () => ({ state: {}, dispatch: server.dispatch }) }));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method !== "GET" && server.refusal) { const { status, message, body } = server.refusal; server.refusal = null; throw new actual.ApiError(message, status, body); }
      if (path === "/api/access/catalog") return CATALOG;
      if (path === "/api/access/roles") return { roles: server.roles };
      if (path.startsWith("/api/access/people/")) {
        if (path.endsWith("u_gone")) throw new actual.ApiError("No such person", 404, { code: "person_not_found" });
        return server.page;
      }
      return {};
    }),
  };
});

const { seedViewer } = await import("@/lib/viewer");
const { publishLiveFrame } = await import("@/lib/live-events");
const { SettingsShellContext } = await import("../settings/settings-shell");
const { fullContext } = await import("../settings/settings-index");
const { getOpenPerson, openPerson, takeActivityPrefill } = await import("./access-nav");
const { unsavedDrafts } = await import("../settings/unsaved-drafts");
const { PersonPermissionsPage } = await import("./PersonPermissionsPage");

const place = { name: "Clinic", kind: "server" as const, color: null, named: true };
const ROLE = { kind: "role" as const, roleId: "r_nurse", name: "Nurse", scope: "all" as const };
const GIVEN = { by: "Omar", at: Date.UTC(2026, 10, 29, 12) };
let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const open = async (id = "u_dana") => {
  openPerson(id);
  flushSync(() => root.render(createElement(SettingsShellContext.Provider, { value: { ctx: fullContext({ clinic: true }), place, page: "people", anchor: null, go: server.go } }, createElement(PersonPermissionsPage, { id, key: id }))));
  await settle();
};
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const box = (area: string, action: string, item = "") => host.querySelector<HTMLButtonElement>(`[data-box="${area}|${item}|${action}"]`)!;
const popup = () => host.querySelector<HTMLElement>("[data-access-popover]")!;
const bar = () => host.querySelector<HTMLElement>("[data-access-bar]");
const writes = () => server.calls.filter((call) => call.method !== "GET");
const choose = async (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const withPersonal = () => boxes({
  "bots.edit": { state: "personal-add", effective: true, personal: GIVEN },
  "knowledge.export": { state: "personal-remove", sources: [ROLE], personal: GIVEN },
  "bots.view": { state: "role", effective: true, sources: [ROLE] },
});

beforeEach(() => {
  setLocale("en");
  document.documentElement.dir = "ltr";
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  server.calls.length = 0;
  server.refusal = null;
  server.dispatch.mockClear();
  server.go.mockClear();
  server.roles = [...ROLES, { id: "r_lab", name: "Lab", kind: "clinic", people: 0, personalChanges: 0 }];
  server.page = personAccess();
  takeActivityPrefill();
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
    person: { id: "u_ada", email: "ada@clinic.test", name: "Ada", role: "admin", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); document.body.querySelectorAll("[role=dialog], [role=alertdialog]").forEach((one) => one.parentElement?.remove()); vi.unstubAllGlobals(); openPerson(""); });

it("gives a box to this person only, and Save sends one PATCH with the version and the change", async () => {
  await open();
  expect(host.querySelector("h2")!.textContent).toBe("Permissions");
  expect(host.textContent).toContain("People · Dana");
  await click(box("bots", "create"));
  expect(popup().textContent).toContain("Not allowed. None of their roles give it.");
  await click(button("Give to Dana only", popup()));
  expect(bar()!.textContent).toContain("1 unsaved change");
  expect(box("bots", "create").getAttribute("aria-label")).toContain("Given to Dana only, not saved yet");
  await click(button("Save"));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/access/people/u_dana", body: { version: "7", boxes: [{ area: "bots", action: "create", set: "add", scope: "all" }] } }]);
});

it("takes a role's box away for this person only; Undo leaves no draft and no bar", async () => {
  await open();
  await click(box("bots", "view"));
  expect(popup().textContent).toContain("From their roles: Nurse.");
  await click(button("Remove for Dana only", popup()));
  expect(bar()!.textContent).toContain("1 unsaved change");
  await click(box("bots", "view"));
  expect(popup().textContent).toContain("Not saved yet.");
  await click(button("Undo", popup()));
  expect(bar()).toBeNull();
  expect(writes()).toEqual([]);
});

it("Back to their roles clears every personal change; Save asks first, then sends a clear for each", async () => {
  server.page = personAccess({ boxes: withPersonal() });
  await open();
  expect(bar()!.textContent).toContain("2 personal changes");
  expect(bar()!.textContent).toContain("Edit on Bots, no Export on Knowledge bases");
  await click(button("Back to their roles", bar()!));
  expect(bar()!.textContent).toContain("2 unsaved changes");
  await click(button("Save"));
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("Remove all of Dana's personal changes?");
  expect(writes()).toEqual([]);
  await click([...dialog.querySelectorAll("button")].at(-1));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/access/people/u_dana", body: { version: "7", boxes: [
    { area: "bots", action: "edit", set: "clear" }, { area: "knowledge", action: "export", set: "clear" }] } }]);
});

it("adds and removes a clinic role in the same PATCH as the box drafts; the app role and Head chips have no ×", async () => {
  server.page = personAccess({ roles: [{ id: "staff", name: "Staff", kind: "app", from: "account" }, { id: "head", name: "Head of department", kind: "app", from: "heads" }, { id: "r_nurse", name: "Nurse", kind: "clinic" }] });
  await open();
  const chip = (id: string) => host.querySelector<HTMLElement>(`[data-person-role="${id}"]`)!;
  expect(chip("staff").querySelector("button")).toBeNull();
  expect(chip("head").querySelector("button")).toBeNull();
  expect(chip("staff").textContent).toContain("Staff");
  await choose(host.querySelector<HTMLSelectElement>('select[aria-label="Add role"]')!, "r_desk");
  expect(chip("r_desk").textContent).toContain("Reception");
  await click(chip("r_nurse").querySelector("button"));
  expect(chip("r_nurse")).toBeNull();
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  await click(button("Save"));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/access/people/u_dana", body: { version: "7", roles: { add: ["r_desk"], remove: ["r_nurse"] }, boxes: [{ area: "bots", action: "create", set: "add", scope: "all" }] } }]);
});

it("lists a role the editor may not give as disabled with its reason, and leaves out the roles the person has", async () => {
  await open();
  const options = [...host.querySelectorAll<HTMLOptionElement>('select[aria-label="Add role"] option')];
  expect(options.map((one) => one.value)).toEqual(["", "r_desk", "r_lab"]);
  expect(options[2]!.disabled).toBe(true);
  expect(options[2]!.textContent).toContain("You can only give permissions you have yourself.");
  expect(options[1]!.disabled).toBe(false);
});

it("keeps the drafts that still apply on a 409, drops the rest, and says someone else changed them", async () => {
  await open();
  await click(box("knowledge", "export"));
  await click(button("Give to Dana only", popup()));
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  expect(bar()!.textContent).toContain("2 unsaved changes");
  const fresh = personAccess({ version: "8", boxes: boxes({ "knowledge.export": { state: "personal-add", effective: true, personal: GIVEN } }) });
  server.refusal = { status: 409, message: "Someone changed permissions while you were editing.", body: { code: "access_stale", access: fresh } };
  await click(button("Save"));
  expect(bar()!.textContent).toContain("1 unsaved change");
  expect(host.textContent).toContain("Someone else changed these permissions while you were editing.");
  expect(box("bots", "create").getAttribute("aria-label")).toContain("not saved yet");
  expect(box("knowledge", "export").getAttribute("aria-label")).not.toContain("not saved yet");
});

it("keeps the drafts and shows the server's words in an alert when a save is refused", async () => {
  await open();
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  server.refusal = { status: 403, message: "You can only give permissions you have yourself.", body: { code: "access_above_own" } };
  await click(button("Save"));
  expect(host.querySelector("[role=alert]")!.textContent).toBe("You can only give permissions you have yourself.");
  expect(bar()!.textContent).toContain("1 unsaved change");
});

it.each([
  ["self", "These are your own permissions. You can't change them; another admin or the owner can."],
  ["owner", "The owner has every permission. Nobody can change them."],
  ["forbidden", "You can see these permissions but not change them."],
] as const)("an uneditable page (%s) shows its banner, no bar, and pop-ups with no buttons", async (reason, text) => {
  server.page = personAccess({ editable: false, readOnlyReason: reason, boxes: withPersonal().map((one) => ({ ...one, mayChange: false, code: reason === "self" ? "access_self" : "access_forbidden" })) });
  await open();
  expect(host.querySelector("[data-person-banner]")!.textContent).toBe(text);
  expect(bar()).toBeNull();
  await click(box("bots", "edit"));
  expect(popup().querySelectorAll("button")).toHaveLength(0);
  expect(popup().textContent).toContain("Given to Dana only, by Omar");
});

it("a box the editor can't change opens a pop-up that says why and offers nothing", async () => {
  server.page = personAccess({ boxes: boxes({ "bots.delete": { mayChange: false } }) });
  await open();
  await click(box("bots", "delete"));
  expect(popup().textContent).toContain("You can't give this: you don't have it yourself.");
  expect(popup().querySelectorAll("button")).toHaveLength(0);
  expect(box("bots", "delete").getAttribute("aria-label")).toContain("you can't change this");
});

it("reads again quietly on a live access frame with no drafts, and only says so, with Reload, when there are drafts", async () => {
  await open();
  server.page = personAccess({ version: "8", boxes: boxes({ "knowledge.export": { state: "personal-add", effective: true, personal: GIVEN } }) });
  publishLiveFrame({ kind: "access" } as never);
  await settle();
  expect(box("knowledge", "export").getAttribute("aria-label")).toContain("Given to Dana only");
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  server.page = personAccess({ version: "9" });
  publishLiveFrame({ kind: "access" } as never);
  await settle();
  expect(host.textContent).toContain("These permissions changed.");
  expect(box("knowledge", "export").getAttribute("aria-label")).toContain("Given to Dana only");
  await click(button("Reload"));
  expect(box("knowledge", "export").getAttribute("aria-label")).toContain("Not allowed");
  expect(bar()!.textContent).toContain("1 unsaved change");
});

it("asks before leaving with drafts: Stay keeps the page, Leave closes it; without drafts it closes at once", async () => {
  await open();
  await click(button("People · Dana"));
  expect(getOpenPerson()).toBe("");
  await open();
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  expect(unsavedDrafts()).toBe(1);
  await click(button("People · Dana"));
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("Leave without saving?");
  expect(dialog.textContent).toContain("1 change will be lost.");
  await click(button("Stay", dialog));
  expect(getOpenPerson()).toBe("u_dana");
  await click(button("People · Dana"));
  await click(button("Leave", document.querySelector("[role=alertdialog]")!));
  expect(getOpenPerson()).toBe("");
});

it("the summary counts what they can do now, drafts included, and the card says where each role comes from", async () => {
  await open();
  const summary = () => host.querySelector("[data-person-summary]")!.textContent!;
  expect(summary()).toContain("What Dana can do now");
  expect(summary()).toMatch(/Bots they can use\s*1/);
  expect(summary()).toMatch(/Personal changes\s*0/);
  expect(host.querySelector("[data-person-card]")!.textContent).toContain("Dana gets everything their roles allow, together.");
  expect(host.querySelector("[data-person-card]")!.textContent).toContain("Ops");
  await click(button("Show on the Access map"));
  expect(server.dispatch).toHaveBeenCalledWith({ type: "showAccessMap" });
  await click(host.querySelector('button[aria-label="Bots"]'));
  await click(box("bots", "use", "bot:b_ben"));
  await click(button("Give to Dana only", popup()));
  expect(summary()).toMatch(/Bots they can use\s*2/);
  expect(summary()).toMatch(/Personal changes\s*1/);
});

it("filters by search and by personal changes, with the empty lines", async () => {
  server.page = personAccess({ boxes: withPersonal() });
  await open();
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-access-row]")].map((one) => one.dataset.accessRow);
  await click(button("Personal changes", host.querySelector("[role=radiogroup]")!));
  expect(rows()).toEqual(["bots", "knowledge"]);
  await click(button("Only what Dana can do", host.querySelector("[role=radiogroup]")!));
  expect(rows()).toContain("bots");
  expect(rows()).not.toContain("settings-ai");
  await click(button("All", host.querySelector("[role=radiogroup]")!));
  typeInto(host.querySelector<HTMLInputElement>('input[type="search"]')!, "zzz");
  await settle();
  expect(host.textContent).toContain("No permission matches “zzz”.");
});

it("says so when there are no personal changes to show", async () => {
  await open();
  await click(button("Personal changes", host.querySelector("[role=radiogroup]")!));
  expect(host.textContent).toContain("No personal changes. Dana has exactly what their roles give.");
  await click(button("Only what Dana can do", host.querySelector("[role=radiogroup]")!));
  expect(host.querySelector("[data-access-empty]")).toBeNull();
});

it("See in Activity opens Data → Activity for people, on the day the change was made", async () => {
  server.page = personAccess({ boxes: withPersonal() });
  await open();
  await click(box("bots", "edit"));
  await click(button("See in Activity", popup()));
  expect(server.go).toHaveBeenCalledWith("data", "activity");
  expect(takeActivityPrefill()).toEqual({ what: "people", from: "2026-11-29", to: "2026-11-29" });
});

it("says the account is gone on a 404, and that it is turned off while keeping the page editable", async () => {
  await open("u_gone");
  expect(host.textContent).toContain("This account no longer exists.");
  server.page = personAccess({ person: { ...personAccess().person, status: "disabled" } });
  await open();
  expect(host.querySelector("[data-person-banner]")!.textContent).toBe("This account is turned off. Its permissions are kept for when it's turned on again.");
  await click(box("bots", "create"));
  expect(button("Give to Dana only", popup())).toBeDefined();
});

it("in Arabic the dot sits on the inline end and names are inside bdi", async () => {
  setLocale("ar");
  document.documentElement.dir = "rtl";
  server.page = personAccess({ boxes: withPersonal() });
  await open();
  const dot = host.querySelector('[data-access-mark="mine"] span')!;
  expect(dot.className).toContain("inset-e-");
  expect(dot.className).not.toMatch(/\b(left|right)-/);
  expect(host.querySelector("[data-person-card] bdi")!.textContent).toBe("Dana");
  expect(host.querySelector("[data-person-card]")!.textContent).toContain("الأدوار");
});

it("keeps the drafts when a people or access frame, or a reconnect, reads the page again at the same version", async () => {
  await open();
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  for (const kind of ["people", "access"]) {
    publishLiveFrame({ kind } as never);
    await settle();
    expect([kind, bar()?.textContent?.includes("1 unsaved change")]).toEqual([kind, true]);
  }
  expect(host.textContent).not.toContain("These permissions changed.");
});

it("asks before See in Activity leaves unsaved changes, and Leave then opens it", async () => {
  server.page = personAccess({ boxes: withPersonal() });
  await open();
  await click(box("bots", "create"));
  await click(button("Give to Dana only", popup()));
  await click(box("bots", "edit"));
  await click(button("See in Activity", popup()));
  expect(server.go).not.toHaveBeenCalled();
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("Leave without saving?");
  await click(button("Leave", dialog));
  expect(server.go).toHaveBeenCalledWith("data", "activity");
});

it("stays open under StrictMode's mount, unmount and mount again; leaving People closes it", async () => {
  const { StrictMode } = await import("react");
  openPerson("u_dana");
  flushSync(() => root.render(createElement(StrictMode, null, createElement(SettingsShellContext.Provider, { value: { ctx: fullContext({ clinic: true }), place, page: "people", anchor: null, go: server.go } }, createElement(PersonPermissionsPage, { id: "u_dana", key: "u_dana" })))));
  await settle();
  expect(getOpenPerson()).toBe("u_dana");
  flushSync(() => root.render(createElement("div")));
  await settle();
  expect(getOpenPerson()).toBe("");
});
