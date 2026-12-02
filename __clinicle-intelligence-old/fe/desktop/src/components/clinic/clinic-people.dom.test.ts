// @vitest-environment happy-dom
// Spec D tests 3 (via the rows), 11-16: the clinic's Accounts list and its actions, the New account dialog and the one-time
// temporary password, ownership transfer, the owner-missing notice and the Clinic rules.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { PeopleListing, WirePerson } from "../../../../../be/ai/shared/clinic";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  people: [] as PeopleListing["people"],
  you: null as string | null,
  refusal: null as null | { status: number; message: string },
  session: null as unknown,
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.calls.push({ method, path, body });
      if (path === "/api/teams/people") return { admin: true, teams: [{ department: "Nursing", members: [], managers: [], access: "chat" }, { department: "Lab", members: [], managers: [], access: "chat" }], people: [] };
      if (server.refusal && method !== "GET") throw new actual.ApiError(server.refusal.message, server.refusal.status);
      if (path === "/api/people" && method === "GET") return { people: server.people, ownerId: "u_owner", you: server.you } satisfies PeopleListing;
      if (path === "/api/people" && method === "POST") return { person: { ...person("u_new", "staff"), name: body.name, email: body.email }, temporaryPassword: "Tmp-Secret-Pass-123", expiresAt: 1 };
      if (path.endsWith("/password-reset")) return { temporaryPassword: "Reset-Secret-Pass-9", expiresAt: 1 };
      return {};
    }),
  };
});
vi.mock("../../lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/session")>();
  return { ...actual, readSessionState: vi.fn(async () => server.session) };
});

const { seedViewer, currentViewer } = await import("../../lib/viewer");
const { AccountsSection } = await import("./AccountsSection");
const { CreateAccountDialog } = await import("./CreateAccountDialog");
const { OwnerMissingNotice } = await import("./OwnerMissingNotice");
const { ClinicRulesSection } = await import("./ClinicRulesSection");

const person = (id: string, role: WirePerson["role"], extra: Partial<WirePerson> = {}): WirePerson => ({
  id, email: `${id}@clinic.test`, name: id.replace("u_", "").toUpperCase(), role, status: "active", departments: [], heads: [],
  lastSignInAt: null, createdAt: 1, mustChangePassword: false, ...extra,
});
const OWNER = person("u_owner", "owner"), ADMIN = person("u_admin", "admin"), STAFF = person("u_staff", "staff", { departments: ["Nursing", "Lab"] });
const OFF = person("u_off", "staff", { status: "disabled" }), TEMP = person("u_temp", "staff", { mustChangePassword: true });
const HEAD = person("u_head", "staff", { heads: ["Nursing"], departments: ["Nursing"] });

type Rules = { shared: boolean; approvalDefault: string; approvalCeiling: string; ownerSet: boolean };
const policy: Omit<Rules, "ownerSet"> = { shared: true, approvalDefault: "ask", approvalCeiling: "auto" };
const sessionFor = (me: WirePerson, extra: Partial<Rules> = {}) => ({
  kind: "session" as const, id: "s", label: "", scopes: me.role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
  person: { id: me.id, email: me.email, name: me.name, role: me.role, heads: me.heads, departments: me.departments },
  clinic: { ...policy, ownerSet: true, ...extra },
});
const signInAs = (me: WirePerson, extra: Partial<Rules> = {}) => {
  server.session = sessionFor(me, extra);
  server.you = me.id;
  seedViewer(server.session as Parameters<typeof seedViewer>[0]);
};

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async (component: Parameters<typeof createElement>[0]) => { flushSync(() => root.render(createElement(component))); await settle(); };
const row = (id: string) => document.querySelector<HTMLElement>(`[data-account="${id}"]`)!;
const click = async (element: Element | null) => { (element as HTMLElement).click(); await settle(); };
/** A row's other actions sit in its menu: open it, read or pick one, and close it again. */
const menuItems = (more: Element) => [...document.getElementById(more.getAttribute("aria-controls")!)!.querySelectorAll<HTMLElement>("[data-menu-key]")];
const actionsOf = async (id: string) => {
  const more = row(id).querySelector("[data-account-more] button");
  if (!more) return [];
  await click(more);
  const keys = menuItems(more).map((item) => item.dataset.menuKey);
  await click(more);
  return keys;
};
const action = async (id: string, key: string) => {
  const more = row(id).querySelector("[data-account-more] button")!;
  await click(more);
  return menuItems(more).find((item) => item.dataset.menuKey === key)!;
};
const confirmButton = () => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].at(-1)!;
const writes = () => server.calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));
const type = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const pick = async (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};

beforeEach(() => {
  server.calls.length = 0;
  server.refusal = null;
  server.people = [OWNER, ADMIN, STAFF, OFF, TEMP, HEAD];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
});

it("lays the accounts out on one grid with its heading, never cuts a name or email, and stacks each row on a phone", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  const grid = document.querySelector<HTMLElement>("[data-accounts]")!;
  expect(grid.className).toContain("md:grid-cols-[");
  expect(grid.querySelector("[data-accounts-head]")!.className).toContain("md:contents");
  expect(row("u_staff").className).toContain("md:contents");
  expect(row("u_staff").className).toContain("flex-col");
  expect(grid.innerHTML).not.toContain("truncate");
  const email = [...grid.querySelectorAll("bdi")].find((each) => each.getAttribute("dir") === "ltr");
  expect(email, "an email is its own left-to-right run").toBeTruthy();
});

it("keeps each row on one line: Permissions as its one button, the other actions in its menu, headings that don't wrap", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  const staff = row("u_staff");
  expect([...staff.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Permissions of STAFF", "Actions for STAFF"]);
  expect(staff.querySelector("[data-account-action]")).toBeNull();
  for (const heading of document.querySelectorAll("[data-accounts-head] > span")) expect(heading.className).toContain("whitespace-nowrap");
  expect(staff.querySelector("[data-account-role]")!.className).toContain("whitespace-nowrap");
  expect(await actionsOf("u_staff")).toEqual(["reset", "makeAdmin", "disable"]);
});

it("lists each account with its role, tags, departments and last sign-in (11)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  expect(row("u_owner").querySelector("[data-account-role]")!.textContent).toBe("Owner");
  expect(row("u_admin").querySelector("[data-account-role]")!.textContent).toBe("Admin");
  expect(row("u_head").querySelector("[data-account-role]")!.textContent).toBe("Head of department");
  expect(row("u_staff").querySelector("[data-account-role]")!.textContent).toBe("Staff");
  expect(row("u_staff").querySelector("[data-account-departments]")!.textContent).toBe("Nursing and Lab");
  expect(row("u_admin").querySelector("[data-account-departments]")!.textContent).toBe("—");
  expect(row("u_off").querySelector('[data-account-tag="disabled"]')).not.toBeNull();
  expect(row("u_temp").querySelector('[data-account-tag="temporary"]')!.textContent).toBe("Hasn't chosen a password yet");
  expect(row("u_staff").textContent).toContain("Never");
  expect(row("u_owner").textContent).toContain("You");
});

it("gives the owner every action but on their own row, and an admin only reset and disable on staff rows (3, 11)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  expect(await actionsOf("u_owner")).toEqual([]);
  expect(await actionsOf("u_staff")).toEqual(["reset", "makeAdmin", "disable"]);
  expect(await actionsOf("u_admin")).toEqual(["reset", "makeStaff", "disable", "makeOwner"]);
  expect(await actionsOf("u_off")).toEqual(["reset", "enable"]);

  signInAs(ADMIN);
  await show(AccountsSection);
  expect(await actionsOf("u_staff")).toEqual(["reset", "disable"]);
  expect(await actionsOf("u_head")).toEqual(["reset", "disable"]);
  expect(await actionsOf("u_admin")).toEqual([]);
  expect(await actionsOf("u_owner")).toEqual([]);
});

it("shows the server's text when it refuses an action (11)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  server.refusal = { status: 403, message: "Only the clinic's owner can do this." };
  await click(await action("u_staff", "makeAdmin"));
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("Only the clinic's owner can do this.");
});

it("changes a role and enables a disabled account without asking (11)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  await click(await action("u_staff", "makeAdmin"));
  await click(await action("u_off", "enable"));
  expect(writes()).toEqual([
    { method: "PATCH", path: "/api/people/u_staff", body: { role: "admin" } },
    { method: "PATCH", path: "/api/people/u_off", body: { status: "active" } },
  ]);
});

it("resets a password only after the confirmation, then shows the temporary password (13)", async () => {
  signInAs(ADMIN);
  await show(AccountsSection);
  await click(await action("u_staff", "reset"));
  expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("Reset STAFF's password?");
  expect(writes()).toEqual([]);
  await click([...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((button) => button.textContent === "Cancel")!);
  expect(writes()).toEqual([]);
  expect(document.body.textContent).not.toContain("Reset-Secret-Pass-9");

  await click(await action("u_staff", "reset"));
  await click(confirmButton());
  expect(writes()).toEqual([{ method: "POST", path: "/api/people/u_staff/password-reset", body: {} }]);
  expect(document.querySelector("[data-temporary-password] code")!.textContent).toBe("Reset-Secret-Pass-9");
});

it("makes an admin the owner after a confirmation, then reads the viewer again (14)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  await click(await action("u_admin", "makeOwner"));
  expect(writes()).toEqual([]);
  server.session = sessionFor(ADMIN);
  await click(confirmButton());
  expect(writes()).toEqual([{ method: "POST", path: "/api/people/owner", body: { personId: "u_admin" } }]);
  expect(currentViewer()).toMatchObject({ kind: "person", person: { role: "admin" } });
});

it("makes a new account from the dialog and shows its temporary password once, never kept (12)", async () => {
  signInAs(OWNER);
  await show(AccountsSection);
  await click(document.querySelector("[data-settings-actions] button"));
  const dialog = document.querySelector('[role="dialog"]')!;
  const submit = () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submit().disabled, "name and email are required").toBe(true);
  const [name, email] = [...dialog.querySelectorAll<HTMLInputElement>("input:not([type=checkbox])")];
  await type(name!, "Dina Haddad");
  expect(submit().disabled).toBe(true);
  await type(email!, " Dina@Clinic.Test ");
  expect([...dialog.querySelectorAll("option")].map((option) => option.textContent), "an owner makes Staff or Admin").toEqual(["Staff", "Admin"]);
  expect([...dialog.querySelectorAll('[data-account-departments] input[type="checkbox"]')]).toHaveLength(2);
  await click(dialog.querySelector('[data-account-departments] input[type="checkbox"]'));
  await click(submit());
  expect(writes()).toEqual([{ method: "POST", path: "/api/people", body: { email: "dina@clinic.test", name: "Dina Haddad", role: "staff", departments: ["Nursing"] } }]);
  expect(document.querySelector("[data-temporary-password] code")!.textContent).toBe("Tmp-Secret-Pass-123");
  expect(document.body.textContent).toContain("Temporary password for Dina Haddad");

  await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === "Done")!);
  expect(document.body.textContent).not.toContain("Tmp-Secret-Pass-123");
  for (const store of [localStorage, sessionStorage]) expect(JSON.stringify({ ...store })).not.toContain("Tmp-Secret-Pass-123");
  expect(JSON.stringify(currentViewer())).not.toContain("Tmp-Secret-Pass-123");
});

it("lets an admin make Staff only, with no role choice (12)", async () => {
  signInAs(ADMIN);
  await show(() => createElement(CreateAccountDialog, { onDone: () => {} }));
  expect(document.querySelectorAll("select")).toHaveLength(0);
  expect(document.querySelectorAll('[data-account-departments] input[type="checkbox"]')).toHaveLength(2);
});

it("lets a head choose only the departments they head and needs one (12)", async () => {
  signInAs(HEAD);
  await show(() => createElement(CreateAccountDialog, { onDone: () => {} }));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect([...dialog.querySelectorAll('[data-account-departments] label')].map((label) => label.textContent)).toEqual(["Nursing"]);
  const [name, email] = [...dialog.querySelectorAll<HTMLInputElement>("input:not([type=checkbox])")];
  await type(name!, "Eli");
  await type(email!, "eli@clinic.test");
  expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  expect(dialog.textContent).toContain("Choose at least one department.");
  await click(dialog.querySelector('input[type="checkbox"]'));
  expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
});

it("warns an admin while no owner is set on a shared clinic, and nobody else (15)", async () => {
  const noted = async (me: WirePerson, extra: Parameters<typeof signInAs>[1]) => {
    signInAs(me, extra);
    await show(OwnerMissingNotice);
    return document.querySelector("[data-owner-missing]")?.textContent ?? null;
  };
  expect(await noted(ADMIN, { ownerSet: false })).toContain("This clinic has no owner yet.");
  expect(await noted(ADMIN, { ownerSet: false })).toContain("openmausbot people owner EMAIL");
  expect(await noted(ADMIN, { ownerSet: true })).toBeNull();
  expect(await noted(HEAD, { ownerSet: false })).toBeNull();
  expect(await noted(STAFF, { ownerSet: false })).toBeNull();
  expect(await noted(ADMIN, { ownerSet: false, shared: false })).toBeNull();
});

it("shows Clinic rules to the owner only, with a ceiling never below the default and a default never above the ceiling (16)", async () => {
  signInAs(ADMIN);
  await show(ClinicRulesSection);
  expect(host.innerHTML).toBe("");
  signInAs(HEAD, { ownerSet: false });
  await show(ClinicRulesSection);
  expect(host.innerHTML, "a head never acts as the owner").toBe("");

  signInAs(OWNER, { approvalDefault: "edits", approvalCeiling: "auto" });
  await show(ClinicRulesSection);
  const ceiling = document.querySelector<HTMLSelectElement>("[data-clinic-ceiling]")!;
  expect([...ceiling.options].map((option) => option.value)).toEqual(["edits", "auto", "full"]);
  // The server refuses a default above the ceiling (people-host.ts configRefusal): none is offered.
  expect([...document.querySelector<HTMLSelectElement>("[data-clinic-default]")!.options].map((option) => option.value)).toEqual(["ask", "edits", "auto"]);

  server.session = sessionFor(OWNER, { approvalDefault: "edits", approvalCeiling: "full" });
  await pick(ceiling, "full");
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/config", body: { clinic: { approvalCeiling: "full" } } }]);
  expect([...document.querySelector<HTMLSelectElement>("[data-clinic-default]")!.options].map((option) => option.value)).toEqual(["ask", "edits", "auto", "full"]);

  // A refusal the server can give here: the viewer stopped being the owner (owner_only).
  server.refusal = { status: 403, message: "Only the clinic's owner can do this." };
  await pick(document.querySelector<HTMLSelectElement>("[data-clinic-default]")!, "ask");
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("Only the clinic's owner");
});

it("shows Clinic rules to an admin acting as the owner while no owner is set (16, K41)", async () => {
  signInAs(ADMIN, { ownerSet: false, approvalDefault: "ask", approvalCeiling: "auto" });
  await show(ClinicRulesSection);
  expect([...document.querySelector<HTMLSelectElement>("[data-clinic-default]")!.options].map((option) => option.value)).toEqual(["ask", "edits", "auto"]);
  await pick(document.querySelector<HTMLSelectElement>("[data-clinic-ceiling]")!, "edits");
  expect(writes()).toEqual([{ method: "PATCH", path: "/api/config", body: { clinic: { approvalCeiling: "edits" } } }]);
});
