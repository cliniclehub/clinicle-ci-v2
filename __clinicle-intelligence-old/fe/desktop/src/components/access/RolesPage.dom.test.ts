// @vitest-environment happy-dom
// Spec C-4 tests 26 to 33 (Add people waits for bulk edit): the roles list, ticking and Save with the version, a 409 that keeps the
// drafts that still apply, a refusal's text, the read-only banners, New role and Duplicate, Delete, People, History.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { RoleDetail, RoleHistory, RoleSummary } from "../../../../../be/ai/shared/access";
import { loadLocale, setLocale } from "@/lib/i18n";
import ar from "@/locales/ar.json";
import { boxes, CATALOG, detail, ROLES } from "./test-fixtures";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  roles: [] as RoleSummary[],
  details: {} as Record<string, RoleDetail>,
  /** The next write answers like this. */
  refusal: null as null | { status: number; message: string; body?: Record<string, unknown> },
  people: [] as Array<{ id: string; name: string; email: string; departments: string[]; personalChanges: number }>,
  history: { entries: [], more: false } as RoleHistory,
  dispatch: vi.fn(),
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
      if (path === "/api/access/api-tools") return { tools: [] };
      if (path === "/api/access/roles" && method === "GET") return { roles: server.roles };
      if (path === "/api/access/roles" && method === "POST") return server.details.r_new;
      if (path.endsWith("/people")) return { people: server.people };
      if (/\/history/.test(path)) return server.history;
      const id = /^\/api\/access\/roles\/([\w-]+)$/.exec(path)?.[1];
      if (id && method === "GET") return server.details[id];
      if (id && method === "PATCH") return server.details[id];
      return {};
    }),
  };
});

const { seedViewer } = await import("@/lib/viewer");
const { publishLiveFrame } = await import("@/lib/live-events");
const { SettingsShellContext } = await import("../settings/settings-shell");
const { fullContext } = await import("../settings/settings-index");
const { selectRole } = await import("./access-nav");
const { unsavedDrafts } = await import("../settings/unsaved-drafts");
const { RolesPage } = await import("./RolesPage");

const place = { name: "Clinic", kind: "server" as const, color: null, named: true };
let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const open = async () => {
  flushSync(() => root.render(createElement(SettingsShellContext.Provider, { value: { ctx: fullContext({ clinic: true }), place, page: "roles", anchor: null, go: () => undefined } }, createElement(RolesPage))));
  await settle();
};
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const role = (id: string) => host.querySelector<HTMLElement>(`[data-role="${id}"]`);
const box = (area: string, action: string) => host.querySelector<HTMLButtonElement>(`[data-box="${area}||${action}"]`)!;
const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const writes = () => server.calls.filter((call) => call.method !== "GET");

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  server.calls.length = 0;
  server.refusal = null;
  server.dispatch.mockClear();
  server.roles = ROLES;
  server.details = Object.fromEntries(ROLES.map((one) => [one.id, detail(one.id)]));
  server.details.owner = detail("owner", { editable: false, readOnlyReason: "owner" });
  server.details.staff = detail("staff", { editable: false, readOnlyReason: "holds" });
  server.people = [{ id: "u_dana", name: "Dana", email: "dana@clinic.test", departments: ["Ops"], personalChanges: 1 }];
  server.history = { entries: [], more: false };
  selectRole("");
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["admin", "client"], expiresAt: 0,
    person: { id: "u_ada", email: "ada@clinic.test", name: "Ada", role: "admin", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); document.body.querySelectorAll("[role=dialog], [role=alertdialog]").forEach((one) => one.parentElement?.remove()); vi.unstubAllGlobals(); });

it("lists Running the app, then Clinic roles, with each count and a lock on Owner, and search filters both", async () => {
  await open();
  expect([...host.querySelectorAll("nav h3")].map((one) => one.textContent)).toEqual(["Running the app", "Clinic roles"]);
  expect(role("owner")!.querySelector("svg")).not.toBeNull();
  expect(role("owner")!.textContent).toContain("Owner");
  expect(role("staff")!.textContent).toContain("40");
  expect(role("r_nurse")!.getAttribute("aria-current"), "the first clinic role is open").toBe("true");
  typeInto(host.querySelector<HTMLInputElement>('input[type="search"]')!, "re");
  await settle();
  expect([...host.querySelectorAll("[data-role]")].map((one) => (one as HTMLElement).dataset.role)).toEqual(["r_desk"]);
});

it("saves ticked boxes as deltas with the version, and clears the drafts", async () => {
  await open();
  await click(box("knowledge", "export"));
  expect(host.querySelector("[data-access-bar]")!.textContent).toContain("1 unsaved change");
  await click(box("bots", "create"));
  await click([...host.querySelectorAll("[data-access-popover] button")].find((one) => one.textContent === "In their departments and General"));
  expect(host.querySelector("[data-access-bar]")!.textContent).toContain("2 unsaved changes");
  await click(button("Save"));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/access/roles/r_nurse", body: { version: "7", boxes: [
    { area: "knowledge", action: "export", set: "add", scope: "all" }, { area: "bots", action: "create", set: "add", scope: "in" }] } }]);
  expect(host.querySelector("[data-access-bar]")).toBeNull();
});

it("keeps the drafts that still apply on a 409, and drops the ones the fresh role already has", async () => {
  await open();
  await click(box("knowledge", "export"));
  await click(box("bots", "delete"));
  await click([...host.querySelectorAll("[data-access-popover] button")].find((one) => one.textContent === "Everywhere"));
  expect(host.querySelector("[data-access-bar]")!.textContent).toContain("2 unsaved changes");
  const fresh = detail("r_nurse", { version: "8", boxes: boxes({ "knowledge.export": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "all" }] } }) });
  server.refusal = { status: 409, message: "Someone changed permissions while you were editing.", body: { code: "access_stale", access: fresh } };
  await click(button("Save"));
  expect(host.querySelector("[data-access-bar]")!.textContent, "the export is in the fresh role already; the delete is not").toContain("1 unsaved change");
  expect(host.textContent).toContain("Someone else changed these permissions while you were editing.");
  expect(box("knowledge", "export").getAttribute("aria-checked")).toBe("true");
});

it("keeps the drafts and shows the server's words when a save is refused", async () => {
  await open();
  await click(box("knowledge", "export"));
  server.refusal = { status: 403, message: "You can only give permissions you have yourself.", body: { code: "access_above_own" } };
  await click(button("Save"));
  expect(host.querySelector("[role=alert]")!.textContent).toBe("You can only give permissions you have yourself.");
  expect(host.querySelector("[data-access-bar]")!.textContent).toContain("1 unsaved change");
});

it("shows the app roles by their Arabic names, and a clinic role by the name the clinic typed", async () => {
  await loadLocale("ar");
  await open();
  expect(role("owner")!.textContent).toContain(ar["clinicRole.owner"]);
  expect(role("admin")!.textContent).toContain(ar["clinicRole.admin"]);
  expect(role("head")!.textContent).toContain(ar["clinicRole.head"]);
  expect(role("staff")!.textContent).toContain(ar["clinicRole.staff"]);
  expect(role("r_nurse")!.textContent).toContain("Nurse");
  typeInto(host.querySelector<HTMLInputElement>('input[type="search"]')!, ar["clinicRole.admin"]);
  expect(role("admin"), "search finds the name that is shown").not.toBeNull();
});

it("calls an open app role by its Arabic name in the table and in Duplicate", async () => {
  await loadLocale("ar");
  await open();
  await click(role("admin"));
  expect(host.querySelector("caption")!.textContent).toBe(ar["access.roles.captionFor"].replace("{role}", ar["clinicRole.admin"]));
  await click(button(ar["access.roles.duplicate"]));
  expect(document.querySelector<HTMLInputElement>("[role=dialog] input")!.value).toBe(ar["access.roles.copyName"].replace("{role}", ar["clinicRole.admin"]));
});

it("asks before leaving a role with unsaved changes", async () => {
  await open();
  expect(unsavedDrafts()).toBe(0);
  await click(box("knowledge", "export"));
  expect(unsavedDrafts()).toBe(1);
  await click(role("r_desk"));
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("Leave without saving?");
  await click(button("Stay", dialog));
  expect(role("r_nurse")!.getAttribute("aria-current")).toBe("true");
  await click(role("r_desk"));
  await click(button("Leave", document.querySelector("[role=alertdialog]")!));
  expect(role("r_desk")!.getAttribute("aria-current")).toBe("true");
});

it("shows the Owner role and a role the viewer holds read-only, with their banners", async () => {
  await open();
  await click(role("owner"));
  expect(host.querySelector("[data-role-banner]")!.textContent).toBe("The owner has every permission. This role can't be changed.");
  await click(box("knowledge", "export"));
  expect(host.querySelector("[data-access-bar]")).toBeNull();
  await click(role("staff"));
  expect(host.querySelector("[data-role-banner]")!.textContent).toBe("You hold this role, so you can't change it. The owner can.");
  await click(role("r_nurse"));
  expect(host.querySelector("[data-role-banner]")!.textContent).toBe("Changing this role changes it for its 4 people. Personal changes stay as they are.");
});

it("makes a new role and a copy, selects the new role, and shows a name that is taken in the dialog", async () => {
  server.details.r_new = detail("r_nurse", { role: { id: "r_new", name: "Lab", kind: "clinic", people: 0, personalChanges: 0 } });
  server.roles = [...ROLES, server.details.r_new.role];
  await open();
  await click(button("New role"));
  const dialog = document.querySelector("[role=dialog]")!;
  server.refusal = { status: 409, message: "There is already a role called Lab.", body: { code: "role_name_taken" } };
  typeInto(dialog.querySelector<HTMLInputElement>("input")!, "Lab");
  await click(button("Save", dialog));
  expect(dialog.textContent).toContain("There is already a role called Lab.");
  await click(button("Save", dialog));
  expect(writes().at(-1)).toEqual({ method: "POST", path: "/api/access/roles", body: { name: "Lab" } });
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(role("r_new")!.getAttribute("aria-current")).toBe("true");

  await click(role("r_nurse"));
  await click(button("Duplicate"));
  const copy = document.querySelector("[role=dialog]")!;
  expect(copy.querySelector<HTMLInputElement>("input")!.value).toBe("Copy of Nurse");
  await click(button("Save", copy));
  expect(writes().at(-1)).toEqual({ method: "POST", path: "/api/access/roles", body: { name: "Copy of Nurse", copyOf: "r_nurse" } });
});

it("confirms Delete with the people count and sends DELETE; an app role has no Delete", async () => {
  await open();
  await click(button("Delete role"));
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.textContent).toContain("Delete the role Nurse?");
  expect(dialog.textContent).toContain("4 people lose what only this role gives them.");
  await click(button("Delete role", dialog));
  expect(writes()).toEqual([{ method: "DELETE", path: "/api/access/roles/r_nurse", body: undefined }]);
  await click(role("admin"));
  expect(button("Delete role")).toBeUndefined();
  expect(button("Rename")).toBeUndefined();
});

it("opens Import roles for an editor who may make and edit roles (SPEC-P34 P4 test 30)", async () => {
  await open();
  await click(button("Import roles"));
  const dialog = document.body.querySelector("[role=dialog]");
  expect(dialog?.getAttribute("aria-label")).toBe("Import roles");
  expect(button("Check", dialog!)?.disabled, "nothing to check before a file is chosen").toBe(true);
});

it("offers New role in the empty state when there are no clinic roles", async () => {
  server.roles = ROLES.filter((one) => one.kind === "app");
  await open();
  expect(host.textContent).toContain("No clinic roles yet. Make one for a job in the clinic, like Reception or Nurse.");
  expect(button("New role")).toBeDefined();
});

it("lists a role's people with × on a clinic role, and the line that says where an app role comes from", async () => {
  await open();
  await click(button("People"));
  expect(host.querySelector("[data-role-person]")!.textContent).toContain("Dana");
  await click(host.querySelector('[aria-label="Remove Dana from this role"]'));
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/access/people/u_dana", body: { version: "7", roles: { remove: ["r_nurse"] } } }]);
  await click(role("head"));
  expect(host.textContent).toContain("People get this role by heading a department. Change heads in Departments.");
  expect(host.querySelector('[aria-label^="Remove Dana"]')).toBeNull();
  await click(role("admin"));
  expect(host.textContent).toContain("People get this role from their account. Change it in Accounts.");
});

it("shows a role's history, the empty line, and asks for older rows from the last one", async () => {
  await open();
  await click(button("History"));
  expect(host.textContent).toContain("No changes yet.");
  const entry = (at: string) => ({ type: "admin" as const, at, who: "Ada", what: "people" as const, action: "role.update", target: { kind: "role", id: "r_nurse", name: "Nurse" } });
  server.history = { entries: [entry("2026-11-29T10:00:00.000Z"), entry("2026-11-28T10:00:00.000Z")], more: true };
  await click(role("r_desk"));
  await click(role("r_nurse"));
  await click(button("History"));
  expect(host.querySelectorAll("[data-activity-entry]")).toHaveLength(2);
  expect(host.textContent).toContain("Changed a role: Nurse");
  server.history = { entries: [entry("2026-11-27T10:00:00.000Z")], more: false };
  await click(button("Show older"));
  expect(server.calls.at(-1)!.path).toBe("/api/access/roles/r_nurse/history?before=2026-11-28T10%3A00%3A00.000Z");
  expect(host.querySelectorAll("[data-activity-entry]")).toHaveLength(3);
  expect(button("Show older")).toBeUndefined();
});

it("reads again on a live access frame when nothing is being edited, and only says so when there are drafts", async () => {
  await open();
  server.details.r_nurse = detail("r_nurse", { version: "8", boxes: boxes({ "knowledge.export": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "all" }] } }) });
  publishLiveFrame({ kind: "access" } as never);
  await settle();
  expect(box("knowledge", "export").getAttribute("aria-checked"), "no drafts: quiet reload").toBe("true");
  await click(box("bots", "delete"));
  await click([...host.querySelectorAll("[data-access-popover] button")].find((one) => one.textContent === "Everywhere"));
  server.details.r_nurse = detail("r_nurse", { version: "9", boxes: boxes() });
  publishLiveFrame({ kind: "access" } as never);
  await settle();
  expect(host.textContent).toContain("These permissions changed.");
  expect(box("knowledge", "export").getAttribute("aria-checked"), "the page keeps what it showed until Reload").toBe("true");
  await click(button("Reload"));
  expect(box("knowledge", "export").getAttribute("aria-checked")).toBe("false");
  expect(host.querySelector("[data-access-bar]")!.textContent, "Reload keeps the draft").toContain("1 unsaved change");
});

it("keeps the drafts when a people frame or a reconnect reads the role again at the same version", async () => {
  await open();
  await click(box("knowledge", "export"));
  publishLiveFrame({ kind: "people" } as never);
  await settle();
  expect(host.querySelector("[data-access-bar]")?.textContent, "a people frame leaves the drafts").toContain("1 unsaved change");
  publishLiveFrame({ kind: "access" } as never);
  await settle();
  expect(host.querySelector("[data-access-bar]")?.textContent, "and so does an access frame that moved nothing").toContain("1 unsaved change");
  expect(host.textContent).not.toContain("These permissions changed.");
});

it("asks before New role or Duplicate leaves unsaved changes, and Stay keeps them", async () => {
  await open();
  await click(box("knowledge", "export"));
  for (const label of ["Duplicate", "New role"]) {
    await click(button(label));
    const dialog = document.querySelector("[role=alertdialog]");
    expect([label, dialog?.textContent?.includes("Leave without saving?")]).toEqual([label, true]);
    expect(document.querySelector("[role=dialog]"), "no name dialog yet").toBeNull();
    await click(button("Stay", dialog!));
    expect(host.querySelector("[data-access-bar]")!.textContent).toContain("1 unsaved change");
  }
  await click(button("Duplicate"));
  await click(button("Leave", document.querySelector("[role=alertdialog]")!));
  expect(document.querySelector("[role=dialog]")!.querySelector<HTMLInputElement>("input")!.value).toBe("Copy of Nurse");
});

it("without access.create offers neither New role nor Duplicate, and offers only the scopes the editor may give", async () => {
  const held = (area: string, action: string, scope: string) => ({ area, action, state: "role", effective: true, mayChange: false, sources: [{ kind: "role", roleId: "r_x", name: "X", scope }] });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/access/me"
    ? { ok: true, json: async () => ({ boxes: [held("access", "view", "all"), held("access", "edit", "all"), held("bots", "create", "in"), held("bots", "delete", "all")] }) }
    : { ok: false, json: async () => ({}) })));
  server.details.r_nurse = detail("r_nurse", { boxes: boxes({
    "bots.create": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "in" }] },
    "bots.delete": { state: "role", effective: true, sources: [{ kind: "role", roleId: "r_nurse", name: "Nurse", scope: "in" }] },
  }) });
  seedViewer({ kind: "session", id: "s", label: "", scopes: ["client"], expiresAt: 0,
    person: { id: "u_eve", email: "eve@clinic.test", name: "Eve", role: "staff", heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);
  await settle();
  await open();
  expect([button("New role"), button("Duplicate")]).toEqual([undefined, undefined]);
  expect(button("Import roles"), "the import makes roles").toBeUndefined();
  const choices = () => [...host.querySelectorAll("[data-access-popover] button")].map((one) => one.textContent);
  await click(box("bots", "create"));
  expect(choices(), "held only in their departments: no other scope to give").not.toContain("Everywhere");
  expect(choices()).toEqual(["Remove from this role"]);
  await click(box("bots", "create"));
  await click(box("bots", "delete"));
  expect(choices(), "held everywhere: every scope").toContain("Everywhere");
});

it("shows Clinicle support's fixed role read-only: its own words, no People tab, no Duplicate, never edited (SPEC-P34 P3 test 9)", async () => {
  const platform: RoleSummary = { id: "platform", name: "Clinicle support", kind: "app", fixed: true, people: 1, personalChanges: 0 };
  server.roles = [ROLES[0]!, platform, ...ROLES.slice(1)];
  server.details.platform = { ...detail("owner", { editable: false, readOnlyReason: "support" }), role: platform };
  await open();
  expect(role("platform")!.querySelector("svg"), "a lock, as on Owner").not.toBeNull();
  await click(role("platform"));
  expect(host.querySelector("[data-role-detail]")!.getAttribute("data-role-detail")).toBe("platform");
  expect(host.querySelector("[data-role-banner]")!.textContent).toContain("Clinicle support's permissions are fixed. Nobody can change them, and support never sees conversations, files, Knowledge Base contents or patient data.");
  expect([...host.querySelectorAll("[role=radio], [role=tab]")].map((one) => one.textContent)).toEqual(["Permissions", "History"]);
  expect(button("Duplicate")).toBeUndefined();
  expect(button("Rename")).toBeUndefined();
  expect(host.querySelector("[data-access-bar]")).toBeNull();
  expect(server.calls.some((call) => call.path.includes("/platform/people"))).toBe(false);
});
