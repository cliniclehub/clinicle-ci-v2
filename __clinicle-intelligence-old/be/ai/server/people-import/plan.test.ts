// SPEC-P34.md P5 §4 tests 13 to 23: the planner, on made-up people only.
import { describe, expect, it } from "vitest";

import { STAFF_LIST_NAMES, staffListFixture } from "../testing/xlsx-fixture.ts";
import { ImportAliasError, ImportPlanError, planImport, type ImportOptions, type ImportWorld } from "./plan.ts";
import { readStaffSheet, type SheetRow, type StaffSheet } from "./sheet.ts";

const ROLES = ["Manager", "Reception Supervisor", "Reception", "Coordinator", "Secretary", "Accountant", "Nurse"];
const WORLD: ImportWorld = {
  departments: ["Reception", "Finance"], roles: ROLES.map((name, index) => ({ id: `r_${String(index).padStart(16, "0")}`, name })), ownerSet: true, accounts: 2,
};
const OPTIONS: ImportOptions = { pilotDepartments: ["RECEPTION", "Finance"], adminRoles: ["Super Admin", "SysAdmin"], ownerRow: 3 };
const fixture = async (sameName = false) => readStaffSheet(staffListFixture({ sameName }));
/** A sheet of rows 2, 3, ...: each row a name, a role cell and a department. */
const sheetOf = (rows: Partial<SheetRow>[]): StaffSheet => ({
  sheet: "Sheet1", headerRow: 1, blankRows: 0,
  rows: rows.map((row, index) => ({ row: index + 2, serial: null, name: `Test Person ${index}`, roleText: "Nurse", department: "NURSE", status: null, ...row })),
});
const plan = (sheet: StaffSheet, options: Partial<ImportOptions> = {}, world: Partial<ImportWorld> = {}) => planImport(sheet, { ...WORLD, ...world }, { ...OPTIONS, ...options });

describe("planImport", () => {
  it("13: collapses identical rows into one person", async () => {
    const result = plan(await fixture());
    expect(result.sheet).toEqual({ name: "Sheet1", headerRow: 2, dataRows: 12, blankRows: 1 });
    expect(result.people).toEqual({ kept: 11, repeatedRows: [11], inactiveInSource: 0, sameName: [], missingName: [], nameTooLong: [], noDepartment: 0 });
    expect(result.blocking).toBe(0);
    expect(result.apply).toEqual({ available: false, code: "import_needs_usernames" });
    expect(result.truncated).toBeUndefined();
    const inactive = plan(sheetOf([{ status: "Inactive" }, { status: "ACTIVE" }, {}]), { ownerRow: null, pilotDepartments: [] });
    expect(inactive.people).toMatchObject({ kept: 2, inactiveInSource: 1 });
  });

  it("14: the same name on different rows is one blocking group", async () => {
    const result = plan(await fixture(true));
    expect(result.people.sameName).toEqual([{ rows: [13, 14] }]);
    expect(result.people.kept).toBe(11);
    expect(result.blocking).toBe(1);
  });

  it("15: a missing name and a 121-character name are blocking rows", () => {
    const result = plan(sheetOf([{ name: "" }, { name: "x".repeat(121) }, { name: "y".repeat(120) }]), { ownerRow: null, pilotDepartments: [] });
    expect(result.people).toMatchObject({ kept: 1, missingName: [2], nameTooLong: [3] });
    expect(result.blocking).toBe(2);
  });

  it("16: departments match ignoring case and spaces, keep the clinic's spelling, and flag new, too long and full ones", async () => {
    expect(plan(await fixture()).departments).toEqual([
      { sheetName: "General Manager", people: 1, match: "create", pilot: false },
      { sheetName: "IT", people: 2, match: "create", pilot: false },
      { sheetName: "RECEPTION", people: 3, match: "existing", existingName: "Reception", pilot: true },
      { sheetName: "FINANCE", people: 3, match: "existing", existingName: "Finance", pilot: true },
      { sheetName: "CALL CENTER", people: 1, match: "create", pilot: false },
      { sheetName: "NURSE", people: 1, match: "create", pilot: false },
    ]);
    const spaced = plan(sheetOf([{ department: "Call  Centre" }]), { pilotDepartments: [], ownerRow: null }, { departments: ["call centre"] });
    expect(spaced.departments).toEqual([{ sheetName: "Call  Centre", people: 1, match: "existing", existingName: "call centre", pilot: false }]);
    const long = plan(sheetOf([{ department: "d".repeat(61) }, { department: "e".repeat(60) }]), { pilotDepartments: [], ownerRow: null });
    expect(long.departments.map(({ match }) => match)).toEqual(["invalid", "create"]);
    expect(long.blocking).toBe(1);
    const full = plan(sheetOf(Array.from({ length: 501 }, () => ({ department: "NURSE" }))), { pilotDepartments: [], ownerRow: null });
    expect(full.departments).toEqual([{ sheetName: "NURSE", people: 501, match: "create", pilot: false, full: true }]);
    expect(full.blocking).toBe(1);
    expect(plan(sheetOf(Array.from({ length: 500 }, () => ({}))), { pilotDepartments: [], ownerRow: null }).blocking).toBe(0);
  });

  it("17: a person's roles are the union of their cell, each counted once per person", async () => {
    const result = plan(sheetOf([{ roleText: "NurseReceptionCoordinator" }, { roleText: "Nurse" }, { roleText: "CoordinatorCoordinator" }, { roleText: "" }]), { ownerRow: null, pilotDepartments: [] });
    expect(result.roles.known).toEqual([
      { name: "Nurse", roleId: WORLD.roles[6]!.id, people: 2 },
      { name: "Reception", roleId: WORLD.roles[2]!.id, people: 1 },
      { name: "Coordinator", roleId: WORLD.roles[3]!.id, people: 2 },
    ]);
    expect(result.roles).toMatchObject({ repeatedInCell: 1, noRole: 1, unsplit: [], ambiguous: [] });
    const fixed = plan(await fixture()).roles;
    expect(fixed.known).toContainEqual({ name: "Super Admin", roleId: null, people: 1 });
    expect(fixed.unsplit).toEqual([{ text: "Store ManagerSecretary", people: 1, rows: [7] }]);
    expect(fixed).toMatchObject({ repeatedInCell: 1, noRole: 1 });
    const ambiguous = plan(sheetOf([{ roleText: "AB" }, { roleText: "AB" }, { roleText: "x".repeat(401) }]), { ownerRow: null, pilotDepartments: [], adminRoles: ["A", "B", "AB"] }).roles;
    expect(ambiguous.ambiguous).toEqual([{ text: "AB", people: 2, rows: [2, 3] }]);
    expect(ambiguous.unsplit).toEqual([{ text: `${"x".repeat(400)}…`, people: 1, rows: [4] }]);
  });

  it("18: the owner row must be a kept person's row", async () => {
    const sheet = await fixture();
    expect(plan(sheet).top.owner).toEqual({ row: 3, department: "General Manager", roles: ["Super Admin"], ownerAlreadySet: true });
    expect(plan(sheet, {}, { ownerSet: false }).top.owner!.ownerAlreadySet).toBe(false);
    for (const ownerRow of [11, 12, 2, 99]) {
      const result = plan(sheet, { ownerRow });
      expect(result.top).toMatchObject({ owner: null, ownerRowInvalid: true });
      expect(result.blocking).toBe(1);
    }
    expect(plan(sheet, { ownerRow: null }).top).toEqual({ owner: null, admins: { rows: [3, 4, 5] } });
  });

  it("19: admins are the rows holding an admin role name, the owner row excepted", async () => {
    const sheet = await fixture();
    expect(plan(sheet).top.admins).toEqual({ rows: [4, 5] });
    expect(plan(sheet, { adminRoles: ["sysadmin"] }).top.admins).toEqual({ rows: [4, 5] });
    expect(plan(sheet, { adminRoles: [] }).top.admins).toEqual({ rows: [] });
  });

  it("20: active are the pilot departments, the owner and the admins; the rest are held", async () => {
    expect(plan(await fixture()).accounts).toEqual({ existing: 2, wouldCreate: 11, active: 9, held: 2 });
    const result = plan(sheetOf([{ department: "" }, { department: "", roleText: "SysAdmin" }, { department: "RECEPTION" }]), { pilotDepartments: ["reception"], ownerRow: null });
    expect(result.people.noDepartment).toBe(2);
    expect(result.accounts).toEqual({ existing: 2, wouldCreate: 3, active: 2, held: 1 });
  });

  it("21: a pilot department the sheet does not name is refused with its name", async () => {
    const sheet = await fixture();
    expect(() => plan(sheet, { pilotDepartments: ["RECEPTION", "Radiology"] })).toThrow(ImportPlanError);
    try {
      plan(sheet, { pilotDepartments: ["Radiology"] });
    } catch (error) {
      expect(error).toMatchObject({ code: "import_unknown_department", department: "Radiology" });
    }
  });

  it("22: the plan holds no name", async () => {
    for (const sameName of [false, true]) {
      const text = JSON.stringify(plan(await fixture(sameName)));
      for (const name of STAFF_LIST_NAMES) {
        expect(text).not.toContain(name);
        expect(text.toLowerCase()).not.toContain(name.normalize("NFKC").toLowerCase());
      }
    }
  });

  it("23: row lists stop at 50 and the plan says it was cut", () => {
    const result = plan(sheetOf(Array.from({ length: 60 }, (_, index) => ({ name: "", serial: String(index) }))), { ownerRow: null, pilotDepartments: [] });
    expect(result.people.missingName).toHaveLength(50);
    expect(result.blocking).toBe(60);
    expect(result.truncated).toBe(true);
  });

  it("23: group lists stop at 50 too, and their text and a too-long department name are cut, so the reply stays small", () => {
    const rows = Array.from({ length: 60 }, (_, index) => [
      { name: `Same ${index}`, roleText: `${index}`.padEnd(3_000, "z"), department: `${index}`.padEnd(3_000, "d") },
      { name: `Same ${index}`, roleText: `Nurse${index}`, department: "NURSE" },
    ]).flat();
    const result = plan(sheetOf(rows), { ownerRow: null, pilotDepartments: [] });
    expect(result.people.sameName).toHaveLength(50);
    expect(result.roles.unsplit).toHaveLength(50);
    expect(result.roles.unsplit.every(({ text }) => text.length <= 401)).toBe(true);
    expect(result.departments.filter(({ match }) => match === "invalid")).toHaveLength(60);
    expect(result.departments.every(({ sheetName }) => sheetName.length <= 61)).toBe(true);
    expect(result.blocking, "every same-name group and invalid department still counts").toBe(120);
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(100_000);
  });
});

describe("planImport with the saved role aliases (SPEC-LEFTOVERS L8)", () => {
  const STORE = ["Store Manager Inventory", "Store Manager Pharmacy"];
  const roles = [...WORLD.roles, ...STORE.map((name, index) => ({ id: `r_store${String(index).padStart(11, "0")}`, name }))];
  const [inventory, pharmacy] = [roles.at(-2)!, roles.at(-1)!];
  const aliases = [{ name: "Store Manager", roleIds: [inventory.id, pharmacy.id] }];
  const withAliases = (sheet: StaffSheet, options: Partial<ImportOptions> = {}, world: Partial<ImportWorld> = {}) => plan(sheet, options, { roles, aliases, ...world });

  it("an alias gives every role it names, \"Store ManagerSecretary\" splits into the alias and Secretary, and the alias is counted by people, not names", async () => {
    const result = withAliases(await fixture());
    expect(result.roles.unsplit).toEqual([]);
    expect(result.roles.known).toEqual(expect.arrayContaining([
      { name: "Store Manager Inventory", roleId: inventory.id, people: 1 }, { name: "Store Manager Pharmacy", roleId: pharmacy.id, people: 1 },
      { name: "Secretary", roleId: WORLD.roles[4]!.id, people: 1 },
    ]));
    expect(result.roles.known.map(({ name }) => name)).not.toContain("Store Manager");
    expect(result.roles.aliases).toEqual([{ name: "Store Manager", people: 1 }]);
    expect(result.blocking).toBe(0);
    const glued = withAliases(sheetOf([{ roleText: "store managerStore Manager Inventory" }, { roleText: "Store Manager" }, { roleText: "Nurse" }]), { ownerRow: 2, pilotDepartments: [] });
    expect(glued.roles.known).toEqual([
      { name: "Store Manager Inventory", roleId: inventory.id, people: 2 }, { name: "Store Manager Pharmacy", roleId: pharmacy.id, people: 2 }, { name: "Nurse", roleId: WORLD.roles[6]!.id, people: 1 },
    ]);
    expect([glued.roles.aliases, glued.roles.repeatedInCell, glued.top.owner!.roles]).toEqual([[{ name: "Store Manager", people: 2 }], 0, STORE]);
    for (const name of STAFF_LIST_NAMES) expect(JSON.stringify(result)).not.toContain(name);
  });

  it("a clinic without aliases plans exactly as before", async () => {
    for (const sheet of [await fixture(), sheetOf([{ roleText: "Store Manager Inventory" }, { roleText: "AB" }])]) {
      const before = plan(sheet, { pilotDepartments: [] }, { roles });
      expect(before.roles.aliases).toBeUndefined();
      expect(plan(sheet, { pilotDepartments: [] }, { roles, aliases: [] })).toEqual(before);
    }
  });

  it("the ambiguity and full-cover rules still hold with an alias in the vocabulary", () => {
    const result = plan(sheetOf([{ roleText: "AB" }, { roleText: "ABC" }, { roleText: "Store ManagerX" }]), { ownerRow: null, pilotDepartments: [], adminRoles: [] }, {
      roles: [...roles, { id: "r_a000000000000000", name: "A" }, { id: "r_b000000000000000", name: "B" }, { id: "r_c000000000000000", name: "C" }],
      aliases: [...aliases, { name: "AB", roleIds: ["r_c000000000000000"] }],
    });
    expect(result.roles.ambiguous).toEqual([{ text: "AB", people: 1, rows: [2] }, { text: "ABC", people: 1, rows: [3] }]);
    expect(result.roles.unsplit).toEqual([{ text: "Store ManagerX", people: 1, rows: [4] }]);
    expect(result.roles.known).toEqual([]);
    expect(result.roles.aliases).toEqual([{ name: "Store Manager", people: 0 }, { name: "AB", people: 0 }]);
  });

  it("an alias whose role was deleted, or whose name a clinic role took, gives nothing and is a blocking problem", () => {
    const sheet = sheetOf([{ roleText: "Store ManagerNurse" }, { roleText: "Nurse" }]);
    const options = { ownerRow: 2, pilotDepartments: [] };
    const deleted = withAliases(sheet, options, { roles: roles.filter(({ id }) => id !== pharmacy.id) });
    expect(deleted.roles.aliases).toEqual([{ name: "Store Manager", people: 1, broken: true }]);
    expect(deleted.roles.known).toEqual([{ name: "Nurse", roleId: WORLD.roles[6]!.id, people: 2 }]);
    expect([deleted.blocking, deleted.top.owner!.roles]).toEqual([1, ["Nurse"]]);
    const taken = withAliases(sheet, options, { roles: [...roles, { id: "r_taken0000000000", name: "store  MANAGER" }] });
    expect(taken.roles.aliases).toEqual([{ name: "Store Manager", people: 1, broken: true }]);
    expect(taken.roles.known.map(({ name }) => name)).toEqual(["Nurse"]);
    expect(taken.blocking).toBe(1);
    const unused = withAliases(sheetOf([{ roleText: "Nurse" }]), { ownerRow: null, pilotDepartments: [] }, { roles: roles.filter(({ id }) => id !== inventory.id) });
    expect([unused.roles.aliases, unused.blocking], "still reported when nobody in the list uses it").toEqual([[{ name: "Store Manager", people: 0, broken: true }], 1]);
  });

  it("refuses an alias that is, or names, an admin role name, so an alias never makes an admin", () => {
    const sheet = sheetOf([{ roleText: "Store Manager" }]);
    for (const adminRoles of [[" store MANAGER "], ["Store Manager Pharmacy"], ["SysAdmin", "STORE MANAGER INVENTORY"]]) {
      expect(() => withAliases(sheet, { adminRoles, pilotDepartments: [] }), adminRoles.join()).toThrow(ImportAliasError);
      try {
        withAliases(sheet, { adminRoles, pilotDepartments: [] });
      } catch (error) {
        expect(error).toMatchObject({ code: "import_alias_admin_role", alias: "Store Manager" });
      }
    }
    expect(withAliases(sheet, { adminRoles: ["Manager"], ownerRow: null, pilotDepartments: [] }).top.admins).toEqual({ rows: [] });
  });
});
