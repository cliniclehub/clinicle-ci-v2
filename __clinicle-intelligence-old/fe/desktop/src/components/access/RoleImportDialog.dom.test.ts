// @vitest-environment happy-dom
// SPEC-P34 P4 §4 test 30, as P4-7 builds it: a role mapping file is read and parsed in the browser; Check is a dry run that
// shows the totals and each refusal's words; Import sends the version the check read; a stale answer replaces the result;
// a phi area says it waits for the PHI review. Made-up roles only.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; path: string; body: any }>,
  answers: [] as Array<{ status?: number; body: any }>,
  mine: { items: { "mapping-set": [{ id: "ms_income", name: "Income set", department: "" }, { id: "ms_visits", name: "Visits set", department: "" }],
    "knowledge-space": [{ id: "ks_book", name: "Booking guide", department: "" }], bot: [{ id: "b_1", name: "A bot", department: "" }] } } as any,
}));
vi.mock("@/state/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/api")>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: RequestInit) => {
      // The items the editor sees, for "What this area opens": answered apart from the import's calls.
      if (path === "/api/access/me") return server.mine;
      server.calls.push({ method: init?.method ?? "GET", path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const next = server.answers.shift()!;
      if (next.status) throw new actual.ApiError(next.body.error, next.status, next.body);
      return next.body;
    }),
  };
});

const { RoleImportDialog } = await import("./RoleImportDialog");

const MAPPING = {
  format: "clinicle.role-mapping", version: 1,
  areas: [{ id: "income", name: { en: "Income", ar: "الإيرادات" }, phi: false, personal: false, items: [{ kind: "mapping-set", id: "ms_income" }] },
    { id: "medical-records", name: { en: "Medical records", ar: "السجلات الطبية" }, phi: true, personal: false }],
  roles: [{ name: "Cashier", areas: [{ id: "income", status: "approved" }] }, { name: "Staff", areas: [] }],
  unmatched: [{ name: "Store Manager", note: "No sheet" }],
};
const plan = (over: Record<string, unknown> = {}) => ({
  roles: [{ name: "Cashier", roleId: "r_aaaaaaaaaaaaaaaa", action: "create", add: ["clinic-data.use@mapping-set:ms_income"] }],
  totals: { create: 1, update: 0, same: 0, refused: 0, grants: 1 }, unknownAreas: [], ...over,
});
const REFUSED = { name: "Staff", action: "refused", add: [], code: "role_name_taken", errorKey: "serverError.access.roleNameTaken", errorParams: { name: "Staff" } };

let host: HTMLDivElement;
let root: Root;
const onDone = vi.fn();
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.body.querySelector<HTMLElement>("[role=dialog]")!;
const button = (label: string) => [...dialog().querySelectorAll("button")].find((one) => one.textContent?.trim() === label)!;
const pick = async (text: string) => {
  const input = dialog().querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { value: [new File([text], "roles.json", { type: "application/json" })], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const click = async (element: HTMLElement) => { element.click(); await settle(); };

beforeEach(() => {
  setLocale("en");
  server.calls.length = 0;
  server.answers.length = 0;
  onDone.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(RoleImportDialog, { onClose: () => undefined, onDone })));
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("refuses a file that isn't a role mapping, and sends nothing", async () => {
  await pick("{\"format\":\"something else\"}");
  expect(dialog().querySelector("[role=alert]")?.textContent).toBe("This file isn't a role mapping.");
  expect(button("Check").disabled).toBe(true);
  await pick("not json");
  expect(dialog().querySelector("[role=alert]")?.textContent).toBe("This file isn't a role mapping.");
  expect(server.calls).toEqual([]);
});

it("checks with a dry run, shows the totals, the refusals' words and what waits for the PHI review, and imports nothing while a role is refused", async () => {
  await pick(JSON.stringify(MAPPING));
  expect(dialog().textContent).toContain("Medical records");
  expect(dialog().textContent).toContain("Waits for the PHI review");
  expect(dialog().textContent).toContain("Store Manager");
  server.answers.push({ body: { plan: plan({ roles: [...plan().roles, REFUSED], totals: { create: 1, update: 0, same: 0, refused: 1, grants: 1 }, unknownAreas: ["payroll"] }), version: "7", applied: false } });
  await click(button("Check"));
  expect(server.calls).toEqual([{ method: "POST", path: "/api/access/roles/import", body: { mapping: expect.objectContaining({ format: "clinicle.role-mapping" }), dryRun: true } }]);
  expect(dialog().textContent).toContain("1 new roles, 0 updated, 1 grants");
  expect(dialog().querySelector("[data-import-role='Cashier']")?.textContent).toContain("New role, 1 grants");
  expect(dialog().querySelector("[data-import-role='Staff']")?.textContent).toContain("There is already a role called Staff.");
  expect(dialog().textContent).toContain("payroll");
  expect(button("Import").disabled).toBe(true);
});

it("imports with the version the check read, replaces a stale result, and is done once applied", async () => {
  await pick(JSON.stringify(MAPPING));
  server.answers.push({ body: { plan: plan(), version: "7", applied: false } });
  await click(button("Check"));
  server.answers.push({ status: 409, body: { error: "Someone changed permissions while you were editing.", code: "access_stale", plan: plan({ totals: { create: 1, update: 0, same: 0, refused: 0, grants: 2 } }), version: "8", applied: false } });
  await click(button("Import"));
  expect(server.calls[1]).toEqual({ method: "POST", path: "/api/access/roles/import", body: { mapping: expect.any(Object), version: "7" } });
  expect(dialog().textContent).toContain("Permissions changed since the check. This is the new result.");
  expect(dialog().textContent).toContain("1 new roles, 0 updated, 2 grants");
  expect(onDone).not.toHaveBeenCalled();
  server.answers.push({ body: { plan: plan(), version: "9", applied: true } });
  await click(button("Import"));
  expect(server.calls[2]!.body.version).toBe("8");
  expect(onDone).toHaveBeenCalledOnce();
});

const cell = (role: string, area: string) => dialog().querySelector<HTMLSelectElement>(`[data-import-cell='${role}|${area}']`)!;
const choice = async (select: HTMLSelectElement, ...values: string[]) => {
  for (const option of select.options) option.selected = values.includes(option.value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};

it("reviews roles × areas in the dialog: Approve / Reject / Proposed cells, held areas greyed, personal badges; Check sends the decisions", async () => {
  const file = { ...MAPPING, areas: [...MAPPING.areas, { id: "appointments", name: { en: "Appointments", ar: "المواعيد" }, phi: false, personal: true, items: [] }] };
  await pick(JSON.stringify(file));
  expect(cell("Cashier", "income").value).toBe("approved");
  expect(cell("Staff", "income").value).toBe("");
  expect([...cell("Staff", "income").options].map(({ textContent }) => textContent)).toEqual(["Not listed", "Proposed", "Approve", "Reject"]);
  expect(cell("Staff", "medical-records").disabled).toBe(true);
  expect(dialog().querySelector("[data-import-area='appointments']")?.textContent).toContain("Personal data");
  expect(dialog().querySelector("[data-import-area='medical-records']")?.textContent).toContain("Waits for the PHI review");
  await choice(cell("Staff", "appointments"), "approved");
  await choice(cell("Cashier", "income"), "rejected");
  server.answers.push({ body: { plan: plan(), version: "7", applied: false, held: ["medical-records"] } });
  await click(button("Check"));
  const sent = server.calls[0]!.body.mapping;
  expect(sent.roles.map((role: any) => [role.name, role.areas.map(({ id, status }: any) => `${id}:${status}`)])).toEqual([["Cashier", ["income:rejected"]], ["Staff", ["appointments:approved"]]]);
});

it("binds each area to the items the editor sees, and a change clears the last check", async () => {
  await pick(JSON.stringify(MAPPING));
  const income = dialog().querySelector<HTMLElement>("[data-import-items='income']")!;
  const boxes = () => [...income.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  expect(boxes().map(({ value, checked }) => `${value}${checked ? "*" : ""}`)).toEqual(["mapping-set:ms_income*", "mapping-set:ms_visits", "knowledge-space:ks_book"]);
  expect(dialog().querySelector("[data-import-items='medical-records']"), "a held area binds nothing here").toBeNull();
  server.answers.push({ body: { plan: plan(), version: "7", applied: false } });
  await click(button("Check"));
  expect(button("Import")).toBeDefined();
  // Re-read the boxes before each click: the dialog renders the binding again after every change.
  const want = ["mapping-set:ms_visits", "knowledge-space:ks_book"];
  for (const value of ["mapping-set:ms_income", ...want]) {
    const box = dialog().querySelector<HTMLInputElement>(`[data-import-items='income'] input[value='${value}']`)!;
    if (box.checked !== want.includes(value)) await click(box);
  }
  expect(button("Import"), "the old result is gone").toBeUndefined();
  server.answers.push({ body: { plan: plan(), version: "7", applied: false } });
  await click(button("Check"));
  expect(server.calls[1]!.body.mapping.areas[0].items).toEqual([{ kind: "mapping-set", id: "ms_visits" }, { kind: "knowledge-space", id: "ks_book" }]);
});

it("downloads the mapping with the decisions and bindings made here, in the same format", async () => {
  const saved: Blob[] = [];
  const create = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { saved.push(blob as Blob); return "blob:mapping"; });
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  await pick(JSON.stringify(MAPPING));
  await choice(cell("Staff", "income"), "approved");
  await click(button("Download this mapping"));
  const written = JSON.parse(await saved[0]!.text());
  expect(written.format).toBe("clinicle.role-mapping");
  expect(written.roles[1].areas).toEqual([{ id: "income", status: "approved", because: [] }]);
  expect(written.unmatched).toEqual(MAPPING.unmatched);
  create.mockRestore();
  revoke.mockRestore();
});

it("marks an area held by id as waiting for the PHI review, whatever its phi flag, and one the server holds after a check (S34-6)", async () => {
  const unflagged = { ...MAPPING, areas: [MAPPING.areas[0], { ...MAPPING.areas[1], phi: false }] };
  await pick(JSON.stringify(unflagged));
  expect(dialog().querySelector("[data-import-area='medical-records']")?.textContent).toContain("Waits for the PHI review");
  expect(cell("Staff", "medical-records").disabled).toBe(true);
  expect(dialog().querySelector("[data-import-area='income']")?.textContent).not.toContain("Waits for the PHI review");
  server.answers.push({ status: 400, body: { error: "This mapping opens medical records, which wait for the PHI review.", code: "area_phi", errorKey: "serverError.access.areaPhi", held: ["income"] } });
  await click(button("Check"));
  expect(dialog().querySelector("[data-import-area='income']")?.textContent, "the clinic's own held list").toContain("Waits for the PHI review");
  expect(cell("Cashier", "income").disabled).toBe(true);
});

it("shows a file's role aliases in the check and imports a change to them alone (SPEC-LEFTOVERS L8)", async () => {
  const file = { ...MAPPING, version: 2, roles: [...MAPPING.roles, { name: "Store Manager Inventory", areas: [] }, { name: "Store Manager Pharmacy", areas: [] }],
    aliases: { "Store Manager": ["Store Manager Inventory", "Store Manager Pharmacy"] } };
  await pick(JSON.stringify(file));
  const same = { totals: { create: 0, update: 0, same: 1, refused: 0, grants: 0 }, roles: [{ name: "Cashier", roleId: "r_aaaaaaaaaaaaaaaa", action: "same", add: [] }] };
  server.answers.push({ body: { plan: plan({ ...same, aliases: { count: 1, replace: false } }), version: "7", applied: false } });
  await click(button("Check"));
  expect(server.calls[0]!.body.mapping.aliases).toEqual(file.aliases);
  expect(dialog().querySelector("[data-import-aliases]")?.textContent).toBe("Role aliases: 1Nothing new");
  expect(button("Import").disabled).toBe(true);
  server.answers.push({ body: { plan: plan({ ...same, aliases: { count: 1, replace: true } }), version: "7", applied: false } });
  await click(button("Check"));
  expect(dialog().querySelector("[data-import-aliases]")?.textContent).toBe("Role aliases: 1Replaces the saved aliases");
  expect(dialog().textContent).not.toContain("This file adds nothing new.");
  expect(button("Import").disabled).toBe(false);
  server.answers.push({ body: { plan: plan(), version: "8", applied: true } });
  await click(button("Import"));
  expect(server.calls[2]!.body).toEqual({ mapping: expect.objectContaining({ version: 2, aliases: file.aliases }), version: "7" });
  expect(onDone).toHaveBeenCalledOnce();
});
