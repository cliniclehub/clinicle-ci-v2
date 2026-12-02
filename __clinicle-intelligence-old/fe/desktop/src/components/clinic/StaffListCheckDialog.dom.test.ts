// @vitest-environment happy-dom
// SPEC-P34.md P5 §4 tests 34 to 37: the "Check a staff list" button (admins only), the dialog that sends a chosen file
// as base64 and shows counts and problems, re-checks with the pilot ticks, admin role names and owner row, keeps its
// Import button off with the waits sentence, and stores nothing in the browser. Made-up department and role names only.
import { createElement, type ComponentType } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ImportPlan } from "../../../../../be/ai/shared/people-import";
import type { PeopleListing } from "../../../../../be/ai/shared/clinic";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: any }>,
  plan: null as unknown,
  refusal: null as null | { status: number; message: string },
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (path === "/api/people/import/dry-run") {
        if (server.refusal) throw new actual.ApiError(server.refusal.message, server.refusal.status);
        return { plan: server.plan };
      }
      if (path === "/api/people") return { people: [], ownerId: "u_owner", you: "u_admin" } satisfies PeopleListing;
      return {};
    }),
  };
});

const { seedViewer } = await import("../../lib/viewer");
const { setLocale } = await import("@/lib/i18n");
const { AccountsSection } = await import("./AccountsSection");
const { StaffListCheckDialog } = await import("./StaffListCheckDialog");

const plan = (more: Partial<ImportPlan> = {}): ImportPlan => ({
  sheet: { name: "Sheet1", headerRow: 2, dataRows: 12, blankRows: 1 },
  people: { kept: 11, repeatedRows: [11], inactiveInSource: 0, sameName: [], missingName: [], nameTooLong: [], noDepartment: 1 },
  departments: [
    { sheetName: "RECEPTION", people: 3, match: "existing", existingName: "Reception", pilot: false },
    { sheetName: "FINANCE", people: 4, match: "create", pilot: false },
  ],
  roles: { known: [{ name: "Nurse", roleId: "r_nurse", people: 2 }, { name: "SysAdmin", roleId: null, people: 2 }],
    unsplit: [{ text: "Store ManagerSecretary", people: 1, rows: [7] }], ambiguous: [], repeatedInCell: 1, noRole: 1 },
  top: { owner: null, admins: { rows: [4, 5] } },
  accounts: { existing: 4, wouldCreate: 11, active: 8, held: 3 },
  blocking: 0,
  apply: { available: false, code: "import_needs_usernames" },
  ...more,
});

const viewerOf = (role: "admin" | "staff", heads: string[] = []) => {
  seedViewer({
    kind: "session", id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
    person: { id: `u_${role}`, email: `${role}@clinic.test`, name: role, role, heads, departments: heads },
    clinic: { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true },
  } as Parameters<typeof seedViewer>[0]);
};
let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const show = async (component: ComponentType<any>, props?: object) => { flushSync(() => root.render(createElement(component, props))); await settle(); };
const click = async (element: Element | null) => { (element as HTMLElement).click(); await settle(); };
const type = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const checks = () => server.calls.filter(({ path }) => path === "/api/people/import/dry-run");
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const field = (name: string) => dialog().querySelector<HTMLInputElement>(`[data-import-field="${name}"]`)!;
const BYTES = new Uint8Array([80, 75, 3, 4, 250, 251, 252, 253]);
const choose = async (name = "made-up staff list.xlsx") => {
  const input = dialog().querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File([BYTES], name)] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const BASE64 = Buffer.from(BYTES).toString("base64");

beforeEach(() => {
  server.calls.length = 0;
  server.refusal = null;
  server.plan = plan();
  setLocale("en");
  viewerOf("admin");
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

it("34: shows Check a staff list to an admin and opens the dialog", async () => {
  await show(AccountsSection);
  const open = [...document.querySelectorAll("button")].find((button) => button.textContent === "Check a staff list");
  expect(open).toBeTruthy();
  await click(open!);
  expect(dialog().getAttribute("aria-label")).toBe("Check a staff list");
});

it("34: shows it to neither staff nor a head of a department", async () => {
  for (const heads of [[], ["Nursing"]]) {
    viewerOf("staff", heads);
    await show(AccountsSection);
    expect([...document.querySelectorAll("button")].map((button) => button.textContent), `staff heading ${heads}`).toContain("New account");
    expect([...document.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Check a staff list");
  }
});

it("35: sends the chosen file as base64 and shows counts, then re-sends with the pilot ticks, admin role names and owner row", async () => {
  await show(StaffListCheckDialog, { onClose: () => {} });
  expect(checks()).toEqual([]);
  await choose();
  expect(checks().map(({ body }) => body)).toEqual([{ file: BASE64, pilotDepartments: [], adminRoles: [] }]);
  const report = dialog().textContent!;
  expect(report).toContain("People in the list11");
  expect(report).toContain("Repeated rows counted onceRow 11");
  expect(report).toContain("Store ManagerSecretary");
  expect(report).toContain("Store ManagerSecretaryRow 7");
  expect(report).toContain("Accounts to create, waiting for first sign-in11");
  await click(dialog().querySelector('input[data-import-pilot="FINANCE"]'));
  await type(field("admin-role"), " SysAdmin ");
  await click(dialog().querySelector("[data-import-add-role]"));
  await type(field("owner-row"), "3");
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(checks().at(-1)!.body).toEqual({ file: BASE64, pilotDepartments: ["FINANCE"], adminRoles: ["SysAdmin"], ownerRow: 3 });
  await click(dialog().querySelector('[data-import-remove-role="SysAdmin"]'));
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(checks().at(-1)!.body.adminRoles).toEqual([]);
});

it("35: names problems in the danger colour with their rows, shows a refusal in the server's words, and drops the plan", async () => {
  server.plan = plan({
    people: { kept: 9, repeatedRows: [], inactiveInSource: 0, sameName: [{ rows: [3, 8] }], missingName: [12], nameTooLong: [], noDepartment: 0 },
    departments: [{ sheetName: "A department with a very long name", people: 1, match: "invalid", pilot: false }],
    top: { owner: null, ownerRowInvalid: true, admins: { rows: [] } }, blocking: 3,
  });
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  const problems = [...dialog().querySelectorAll("[data-import-problem]")].map((line) => line.textContent);
  expect(problems).toEqual(expect.arrayContaining([expect.stringContaining("Rows 3, 8"), expect.stringContaining("Row 12"), expect.stringContaining("Name over 60 characters")]));
  expect(dialog().querySelector("[data-import-problem]")!.className).toContain("text-danger");
  server.refusal = { status: 400, message: "This file could not be read as an Excel workbook (.xlsx)." };
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(dialog().querySelector('[role="alert"]')!.textContent).toBe("This file could not be read as an Excel workbook (.xlsx).");
  expect(dialog().querySelector("[data-import-section]")).toBeNull();
});

it("35: offers no pilot tick for an invalid department, and a refused check drops the ticks so the next one is not refused again", async () => {
  server.plan = plan({ departments: [...plan().departments, { sheetName: `${"d".repeat(60)}…`, people: 1, match: "invalid", pilot: false }] });
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  expect([...dialog().querySelectorAll("input[data-import-pilot]")].map((box) => box.getAttribute("data-import-pilot"))).toEqual(["RECEPTION", "FINANCE"]);
  expect(dialog().textContent).toContain(`${"d".repeat(60)}…`);
  await click(dialog().querySelector('input[data-import-pilot="FINANCE"]'));
  server.refusal = { status: 400, message: "Send the file as an .xlsx workbook." };
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
  server.refusal = null;
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(checks().at(-1)!.body.pilotDepartments).toEqual([]);
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
});

it("36: keeps Import disabled with the waits sentence, and counts the problems to fix", async () => {
  server.plan = plan({ blocking: 2 });
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  const apply = [...dialog().querySelectorAll("button")].find((button) => button.textContent === "Import")!;
  expect(apply.hasAttribute("disabled")).toBe(true);
  expect(dialog().textContent).toContain("Importing waits for username sign-in. You can check a list now.");
  expect(dialog().textContent).toContain("2 problems to fix in the sheet before importing");
  server.plan = plan();
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(dialog().textContent).not.toContain("problems to fix");
  expect([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Import")!.hasAttribute("disabled")).toBe(true);
});

it("37: writes nothing to localStorage or sessionStorage", async () => {
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  await click(dialog().querySelector('input[data-import-pilot="RECEPTION"]'));
  await type(field("owner-row"), "3");
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
});

it("reads in Arabic with the department and role names isolated", async () => {
  setLocale("ar");
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  expect(dialog().textContent).toContain("فحص قائمة موظفين");
  expect([...dialog().querySelectorAll("bdi")].map((each) => each.textContent)).toEqual(expect.arrayContaining(["RECEPTION", "Nurse"]));
});

it("the owner's row field sits on its own line under its label, as the admin role field does", async () => {
  await show(StaffListCheckDialog, { onClose: () => {} });
  expect(field("owner-row").className).toContain("block");
  expect(field("owner-row").className).toContain("mt-1");
});

it("shows each saved role alias with its people, and one that no longer matches the clinic's roles as a problem (SPEC-LEFTOVERS L8)", async () => {
  server.plan = plan({ roles: { ...plan().roles, aliases: [{ name: "Store Manager", people: 1 }, { name: "Warehouse Manager", people: 2, broken: true }] }, blocking: 1 });
  await show(StaffListCheckDialog, { onClose: () => {} });
  await choose();
  const lines = [...dialog().querySelectorAll("[data-import-alias]")];
  expect(lines.map((line) => [line.getAttribute("data-import-alias"), line.textContent, line.hasAttribute("data-import-problem")])).toEqual([
    ["Store Manager", "Store ManagerAlias for several roles1", false],
    ["Warehouse Manager", "Warehouse ManagerNo longer matches the clinic's roles: import the role mapping again2", true],
  ]);
  server.plan = plan();
  await click([...dialog().querySelectorAll("button")].find((button) => button.textContent === "Check again")!);
  expect(dialog().querySelector("[data-import-alias]")).toBeNull();
});
