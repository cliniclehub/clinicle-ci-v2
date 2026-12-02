// @vitest-environment happy-dom
// Settings → People → Departments in a real DOM: an admin changes a department's people, managers and access; a manager
// sees only their departments and changes only who is in them; anyone else sees nothing.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { TeamPeopleChange, TeamRolesListing, WireTeamRoles } from "../../../../be/ai/shared/team-roles";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: unknown }>,
  listing: null as unknown,
  refusal: null as null | { status: number; message: string },
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.calls.push({ method, path, body });
      if (server.refusal) throw new actual.ApiError(server.refusal.message, server.refusal.status);
      if (method === "GET") return server.listing;
      const listing = server.listing as TeamRolesListing;
      const department = listing.teams.find((team) => path === `/api/teams/${team.department ? encodeURIComponent(team.department) : "@general"}/people`)!;
      // PUT sets the access level; PATCH adds and takes out people from the department as it is now (removals first).
      const change = method === "PATCH" ? body as TeamPeopleChange : {};
      const left = new Set(change.remove?.members ?? []);
      const notManaging = new Set([...left, ...change.remove?.managers ?? []]);
      const managers = [...department.managers.filter((email) => !notManaging.has(email)), ...change.add?.managers ?? []];
      const members = [...department.members.filter((email) => !left.has(email)), ...change.add?.members ?? []];
      const team: WireTeamRoles = { department: department.department, members: [...new Set([...members, ...managers])].sort(),
        managers, access: method === "PUT" ? body.access ?? department.access : department.access };
      return { team };
    }),
  };
});

const { setTeamRoles } = await import("@/state/team-roles");
const { DepartmentPeopleSection } = await import("./DepartmentPeopleSection");
const { seedViewer } = await import("../lib/viewer");
seedViewer({ kind: "loopback" });

const ADA = "ada@acme.test", BOB = "bob@acme.test", CLEO = "cleo@acme.test", DAN = "dan@acme.test";
const PEOPLE = [{ email: ADA, name: "Ada Lovelace" }, { email: BOB }, { email: CLEO }, { email: DAN }];
const GENERAL: WireTeamRoles = { department: "", members: [], managers: [], access: "chat" };
const SALES: WireTeamRoles = { department: "Sales", members: [BOB, CLEO], managers: [CLEO], access: "view" };

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async () => { flushSync(() => root.render(createElement(DepartmentPeopleSection))); await settle(); };
const card = (department: string) => document.querySelector<HTMLElement>(`[data-department-people="${department}"]`);
const chips = (department: string, kind: "managers" | "people") =>
  [...card(department)!.querySelectorAll<HTMLElement>(`[data-department-chips="${kind}"] [data-department-person]`)].map((chip) => chip.textContent);
const pick = async (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const puts = () => server.calls.filter((call) => call.method !== "GET").map(({ method, path, body }) => ({ method, path, body }));

beforeEach(() => {
  server.calls.length = 0;
  server.refusal = null;
  setTeamRoles(null);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  setTeamRoles(null);
});

it("shows an admin every department with its managers, people and access, and saves each change at once", async () => {
  server.listing = { admin: true, teams: [GENERAL, SALES], people: PEOPLE } satisfies TeamRolesListing;
  await show();
  expect(server.calls[0]).toMatchObject({ method: "GET", path: "/api/teams/people" });
  expect(document.body.textContent).toContain("Departments");
  expect(card("")!.textContent).toContain("General");
  expect(card("")!.textContent).toContain("Nobody yet");
  expect(card("Sales")!.textContent).toContain("2 people · 1 head");
  expect(chips("Sales", "managers")).toEqual(["Cleo"]);
  expect(chips("Sales", "people")).toEqual(["Bob", "CleoHead"]);
  expect(card("Sales")!.querySelector(`[data-department-chips="people"] [data-department-remove="${CLEO}"]`), "a manager leaves by no longer managing").toBeNull();

  const addManager = card("Sales")!.querySelector<HTMLSelectElement>('[data-department-add="manager"]')!;
  expect(addManager.getAttribute("aria-label")).toBe("Add a head to Sales");
  expect([...addManager.options].map((option) => option.value)).toEqual(["", ADA, BOB, DAN]);
  expect(addManager.options[1]!.textContent).toBe(`Ada Lovelace (${ADA})`);
  await pick(addManager, ADA);
  expect(puts()).toEqual([{ method: "PATCH", path: "/api/teams/Sales/people", body: { add: { managers: [ADA] } } }]);
  expect(chips("Sales", "managers")).toEqual(["Ada Lovelace", "Cleo"]);
  expect(chips("Sales", "people")).toEqual(["Ada LovelaceHead", "Bob", "CleoHead"]);

  card("Sales")!.querySelector<HTMLElement>(`[aria-label="Stop Cleo heading Sales"]`)!.click();
  await settle();
  expect(puts()[1]).toEqual({ method: "PATCH", path: "/api/teams/Sales/people", body: { remove: { managers: [CLEO] } } });

  await pick(card("")!.querySelector<HTMLSelectElement>('[data-department-add="member"]')!, DAN);
  expect(puts()[2]).toEqual({ method: "PATCH", path: "/api/teams/@general/people", body: { add: { members: [DAN] } } });
  expect(chips("", "people")).toEqual(["Dan"]);

  card("Sales")!.querySelector<HTMLElement>(`[aria-label="Remove Bob from Sales"]`)!.click();
  await settle();
  expect(puts()[3]).toEqual({ method: "PATCH", path: "/api/teams/Sales/people", body: { remove: { members: [BOB] } } });

  const access = card("Sales")!.querySelector<HTMLSelectElement>("select[data-department-access]")!;
  expect(access.value).toBe("view");
  expect([...access.options].map((option) => option.textContent)).toEqual(["Can view", "Can chat", "Can edit"]);
  await pick(access, "edit");
  expect(puts()[4]).toEqual({ method: "PUT", path: "/api/teams/Sales/people", body: { access: "edit" } });
  expect(card("Sales")!.querySelector<HTMLSelectElement>("select[data-department-access]")!.value).toBe("edit");
});

it("shows a manager only their departments, and lets them change who is in it, never its managers or access", async () => {
  server.listing = { admin: false, teams: [SALES], people: PEOPLE } satisfies TeamRolesListing;
  await show();
  expect(card("")).toBeNull();
  expect(document.body.textContent).toContain("The departments you head.");
  expect(card("Sales")!.querySelector('[data-department-add="manager"]')).toBeNull();
  expect(card("Sales")!.querySelector("[aria-label^='Stop ']")).toBeNull();
  expect(card("Sales")!.querySelector("select[data-department-access]")).toBeNull();
  expect(card("Sales")!.querySelector("[data-department-access]")!.textContent).toBe("Can view");

  await pick(card("Sales")!.querySelector<HTMLSelectElement>('[data-department-add="member"]')!, DAN);
  card("Sales")!.querySelector<HTMLElement>(`[aria-label="Remove Bob from Sales"]`)!.click();
  await settle();
  expect(puts()).toEqual([
    { method: "PATCH", path: "/api/teams/Sales/people", body: { add: { members: [DAN] } } },
    { method: "PATCH", path: "/api/teams/Sales/people", body: { remove: { members: [BOB] } } },
  ]);
  expect(puts().every(({ body }) => Object.values(body as object).every((side) => Object.keys(side as object).join() === "members"))).toBe(true);
});

it("says why a change was refused, and keeps what was shown", async () => {
  server.listing = { admin: true, teams: [SALES], people: PEOPLE } satisfies TeamRolesListing;
  await show();
  server.refusal = { status: 400, message: "eve@else.test isn't someone who signs in here. Add people from the list." };
  await pick(card("Sales")!.querySelector<HTMLSelectElement>('[data-department-add="member"]')!, DAN);
  expect(card("Sales")!.querySelector('[role="alert"]')!.textContent).toContain("isn't someone who signs in here");
  expect(chips("Sales", "people")).toEqual(["Bob", "CleoHead"]);
});

const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } as const;
const seed = (role: "owner" | "admin" | "staff", heads: string[] = []) => seedViewer({
  kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0, clinic,
  person: { id: "u_x", email: "x@acme.test", name: "X", role, heads, departments: heads },
});
const newAccount = (department: string) => card(department)?.querySelector<HTMLButtonElement>(`[data-department-new-account="${department}"]`) ?? null;

it("hides the access row off a Team Cloud and shows it on one", async () => {
  server.listing = { admin: true, teams: [SALES], people: PEOPLE } satisfies TeamRolesListing;
  flushSync(() => root.render(createElement(DepartmentPeopleSection, { showAccess: false })));
  await settle();
  expect(card("Sales")!.querySelector("[data-department-access]")).toBeNull();
  flushSync(() => root.render(createElement(DepartmentPeopleSection, { showAccess: true })));
  await settle();
  expect(card("Sales")!.querySelector("[data-department-access]")).not.toBeNull();
});

it("offers New account to an admin on every named department, and to a head only on the one they head", async () => {
  const MARKETING: WireTeamRoles = { department: "Marketing", members: [DAN], managers: [], access: "view" };
  server.listing = { admin: true, teams: [GENERAL, SALES, MARKETING], people: PEOPLE } satisfies TeamRolesListing;
  seed("admin");
  await show();
  expect(newAccount("Sales")).not.toBeNull();
  expect(newAccount("Marketing")).not.toBeNull();
  expect(newAccount("")).toBeNull();
  newAccount("Sales")!.click();
  await settle();
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("New account");
  expect(dialog.querySelector("[data-account-departments]"), "the department is fixed").toBeNull();
});

it("gives a head New account only on the departments they head", async () => {
  const MARKETING: WireTeamRoles = { department: "Marketing", members: [DAN], managers: [], access: "view" };
  server.listing = { admin: false, teams: [SALES, MARKETING], people: PEOPLE } satisfies TeamRolesListing;
  seed("staff", ["Sales"]);
  await show();
  expect(newAccount("Sales")).not.toBeNull();
  expect(newAccount("Marketing")).toBeNull();
});

it("shows nothing to someone who is neither an admin nor a manager, or where nobody else signs in", async () => {
  for (const status of [403, 404]) {
    server.refusal = { status, message: "no" };
    await show();
    expect(host.innerHTML, String(status)).toBe("");
    flushSync(() => root.unmount());
    root = createRoot(host);
  }
});
