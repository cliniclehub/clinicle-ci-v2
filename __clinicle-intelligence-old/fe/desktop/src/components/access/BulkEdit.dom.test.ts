// @vitest-environment happy-dom
// Spec C-4 tests 34 to 37 and 44: the Accounts list's select column and bar, the Permissions button, and the bulk-edit dialog:
// a preview the server works out, then one all-or-nothing apply that names the people who change.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { BulkResult } from "../../../../../be/ai/shared/access";
import type { PeopleListing, WirePerson } from "../../../../../be/ai/shared/clinic";
import { setLocale } from "@/lib/i18n";
import { CATALOG, personAccess, ROLES } from "./test-fixtures";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: any }>,
  people: [] as PeopleListing["people"],
  /** What the next bulk calls answer, in order. */
  bulk: [] as Array<{ status?: number; body: Record<string, unknown> }>,
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.calls.push({ method, path, body });
      if (path === "/api/teams/people") return { admin: true, teams: [], people: [] };
      if (path === "/api/people" && method === "GET") return { people: server.people, ownerId: "u_owner", you: "u_admin" } satisfies PeopleListing;
      if (path === "/api/access/catalog") return CATALOG;
      if (path === "/api/access/roles") return { roles: ROLES };
      if (path === "/api/access/me") return personAccess();
      if (path === "/api/access/people/bulk") {
        const next = server.bulk.shift()!;
        if (next.status && next.status >= 400) throw new actual.ApiError(String(next.body.error ?? "refused"), next.status, next.body);
        return next.body;
      }
      return {};
    }),
  };
});

const { seedViewer } = await import("../../lib/viewer");
const { openPerson, getOpenPerson } = await import("./access-nav");
const { AccountsSection } = await import("../clinic/AccountsSection");

const person = (id: string, role: WirePerson["role"], extra: Partial<WirePerson> = {}): WirePerson => ({
  id, email: `${id}@clinic.test`, name: id.replace("u_", "").toUpperCase(), role, status: "active", departments: [], heads: [], lastSignInAt: null, createdAt: 1, mustChangePassword: false, ...extra,
});
const result = (personId: string, outcome: BulkResult["outcome"], errorKey?: string): BulkResult => ({ personId, outcome, ...(errorKey ? { errorKey } : {}) });
const signIn = (role: "admin" | "staff") => seedViewer({ kind: "session", id: "s", label: "", scopes: role === "admin" ? ["admin", "client"] : ["client"], expiresAt: 0,
  person: { id: "u_admin", email: "u_admin@clinic.test", name: "ADMIN", role, heads: [], departments: [] }, clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } } as never);

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async () => { flushSync(() => root.render(createElement(AccountsSection))); await settle(); };
const click = async (element: Element | null | undefined) => { (element as HTMLElement).click(); await settle(); };
const pick = (id: string) => document.querySelector<HTMLInputElement>(`[data-select="${id}"]`);
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === label);
const choose = async (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const field = (label: string) => dialog().querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
const kind = (value: string) => dialog().querySelector<HTMLInputElement>(`input[data-bulk-kind="${value}"]`)!;
const bulkCalls = () => server.calls.filter((call) => call.path === "/api/access/people/bulk");
const lines = () => [...dialog().querySelectorAll("[data-bulk-line]")].map((one) => one.textContent);

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
  server.calls.length = 0;
  server.bulk = [];
  server.people = [person("u_owner", "owner"), person("u_admin", "admin"), person("u_staff", "staff"), person("u_temp", "staff"), person("u_off", "staff", { status: "disabled" })];
  signIn("admin");
  openPerson("");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); document.body.querySelectorAll("[role=dialog], [role=alertdialog]").forEach((one) => one.parentElement?.remove()); vi.unstubAllGlobals(); });

it("selecting rows shows the count; your own row and the owner's have no box; Select everyone shown takes the rest", async () => {
  await show();
  expect(pick("u_owner")).toBeNull();
  expect(pick("u_admin")).toBeNull();
  expect(document.querySelector("[data-bulk-bar]")).toBeNull();
  await click(pick("u_staff"));
  expect(document.querySelector("[data-bulk-bar]")!.textContent).toContain("1 selected");
  expect(pick("u_staff")!.getAttribute("aria-label")).toBe("Select STAFF");
  await click(document.querySelector('[data-select-all]'));
  expect(document.querySelector("[data-bulk-bar]")!.textContent).toContain("3 selected");
  await click(button("Clear selection"));
  expect(document.querySelector("[data-bulk-bar]")).toBeNull();
});

it("offers the Permissions button and the select column only to someone who may see and edit permissions (test 44)", async () => {
  await show();
  expect(document.querySelector('[data-account="u_staff"] [data-account-permissions]')!.textContent).toBe("Permissions");
  await click(document.querySelector('[data-account="u_staff"] [data-account-permissions]'));
  expect(getOpenPerson()).toBe("u_staff");
  signIn("staff");
  await show();
  expect(document.querySelector('[data-account-permissions]')).toBeNull();
  expect(document.querySelector("[data-select]")).toBeNull();
});

it("previews with dryRun, lists a line per person with the summary, and refuses to apply while someone can't change", async () => {
  server.bulk = [{ body: { applied: false, results: [result("u_staff", "changes"), result("u_temp", "same"), result("u_off", "refused", "serverError.access.aboveOwn")] } }];
  await show();
  for (const id of ["u_staff", "u_temp", "u_off"]) await click(pick(id));
  await click(button("Change permissions…"));
  expect(dialog().textContent).toContain("Change permissions for the selected people");
  await click(kind("give"));
  await choose(field("Area"), "bots");
  await choose(field("Action"), "create");
  await click(button("Preview", dialog()));
  expect(bulkCalls()).toHaveLength(1);
  expect(bulkCalls()[0]!.body).toEqual({ people: ["u_staff", "u_temp", "u_off"], change: { kind: "box", area: "bots", action: "create", set: "add", scope: "all" }, dryRun: true });
  expect(dialog().textContent).toContain("Will change: 1 · Already so: 1 · Can't: 1");
  expect(lines()).toEqual(["STAFFWill get Create on Bots", "TEMPAlready so", "OFFYou can only give permissions you have yourself."]);
  expect(button("Apply to 1 person", dialog())!.hasAttribute("disabled")).toBe(true);
  expect(bulkCalls()).toHaveLength(1);
});

it("adds a role: a clinic role select, Apply is off at zero changes with the line that says so", async () => {
  server.bulk = [{ body: { applied: false, results: [result("u_staff", "same"), result("u_temp", "same")] } }];
  await show();
  await click(pick("u_staff"));
  await click(pick("u_temp"));
  await click(button("Change permissions…"));
  expect([...field("Role").options].map((one) => one.value)).toEqual(["r_nurse", "r_desk"]);
  await choose(field("Role"), "r_desk");
  await click(button("Preview", dialog()));
  expect(bulkCalls()[0]!.body).toEqual({ people: ["u_staff", "u_temp"], change: { kind: "addRole", roleId: "r_desk" }, dryRun: true });
  expect(dialog().textContent).toContain("Nobody would change.");
  expect(button("Apply to 0 people", dialog())!.hasAttribute("disabled")).toBe(true);
});

it("Apply sends the ids that change as expect; a 409 swaps in the new preview with the stale line; Done clears the selection and reloads", async () => {
  server.bulk = [
    { body: { applied: false, results: [result("u_staff", "changes"), result("u_temp", "changes")] } },
    { status: 409, body: { error: "Someone changed permissions while you were editing.", code: "access_stale", results: [result("u_staff", "changes"), result("u_temp", "same")] } },
    { body: { applied: true, results: [result("u_staff", "changes"), result("u_temp", "same")] } },
  ];
  await show();
  await click(pick("u_staff"));
  await click(pick("u_temp"));
  await click(button("Change permissions…"));
  await click(kind("remove"));
  await choose(field("Area"), "knowledge");
  await choose(field("Action"), "export");
  await click(button("Preview", dialog()));
  await click(button("Apply to 2 people", dialog()));
  expect(bulkCalls()[1]!.body).toEqual({ people: ["u_staff", "u_temp"], change: { kind: "box", area: "knowledge", action: "export", set: "remove" }, expect: ["u_staff", "u_temp"] });
  expect(dialog().textContent).toContain("Something changed since the preview. Here is the new preview.");
  expect(dialog().textContent).toContain("Will change: 1 · Already so: 1 · Can't: 0");
  const loads = server.calls.filter((call) => call.path === "/api/people").length;
  await click(button("Apply to 1 person", dialog()));
  expect(bulkCalls()[2]!.body.expect).toEqual(["u_staff"]);
  expect(bulkCalls()[2]!.body.dryRun).toBeUndefined();
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(document.querySelector("[data-bulk-bar]")).toBeNull();
  expect(document.body.textContent).toContain("Done. 1 person changed.");
  expect(server.calls.filter((call) => call.path === "/api/people").length).toBeGreaterThan(loads);
});

it("an item area asks for the item, or All of them", async () => {
  server.bulk = [{ body: { applied: false, results: [result("u_staff", "changes")] } }];
  await show();
  await click(pick("u_staff"));
  await click(button("Change permissions…"));
  await click(kind("give"));
  await choose(field("Area"), "bots");
  await choose(field("Action"), "use");
  expect([...field("Item").options].map((one) => one.value)).toEqual(["", "bot:b_ana", "bot:b_ben", "bot:b_cy", "bot:b_dee", "bot:b_eli"]);
  expect(field("Item").options[0]!.textContent).toBe("All of them");
  await choose(field("Item"), "bot:b_ben");
  await click(button("Preview", dialog()));
  expect(bulkCalls()[0]!.body.change).toEqual({ kind: "box", area: "bots", item: "bot:b_ben", action: "use", set: "add" });
  expect(lines()).toEqual(["STAFFWill get Use on Bot Ben"]);
});
