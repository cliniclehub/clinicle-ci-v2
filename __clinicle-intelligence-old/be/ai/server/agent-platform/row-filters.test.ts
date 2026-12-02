// Rows by department or by clinic role (SPEC-P34 P4 §3.2 R3, S34-4, S34-5; §4 tests 17 and 19-22): a mapping set maps each
// department or clinic role to the database values its people may see. The server binds a fixed number of parameters per
// view, the person's values first and NULL for the rest; the owner and the keys in `allRows` see every row; nobody, a room
// and a person with no mapped key are refused with sentences that name no other department. Profiling never samples such
// a view's rows.
import { describe, expect, it } from "vitest";

import { platformFixture } from "./platform.testkit.ts";
import type { Principal } from "./principal.ts";
import { mappingDefinitionSchema } from "./schemas.ts";
import type { SqlPolicy } from "./sql-connectors.ts";

type RowScope = { owner: boolean; departments: string[]; roles: string[] };
const BY_DEPARTMENT = { column: "ClinicCode", source: "department", values: { Reception: ["C-101"], Finance: ["C-202", "C-203"], Ops: ["C-404"] }, allRows: ["Board"] } as const;
const NO_PERSON = "dbo.vw_DeliveryDaily shows rows by department, and no person is behind this request.";
const NOT_MAPPED = "dbo.vw_DeliveryDaily shows rows by department, and none of this person's departments is given rows here. An admin can change it in the mapping set.";

function setup(rowFilter: Record<string, unknown> = BY_DEPARTMENT, scopes: Record<string, RowScope> = {}) {
  const fixture = platformFixture({ dataRules: { rowScope: (principal) => (principal.email ? scopes[principal.email] ?? null : null) } });
  const { platform, people } = fixture;
  const connector = platform.sql.saveConnector({ name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "s3cret-pass" }, people.admin);
  const draft = platform.sql.saveMappingSet({
    connectorId: connector.id, name: "Visits", audience: { everyone: true, teams: [], people: [] },
    definition: {
      objects: [{ name: "dbo.vw_DeliveryDaily", columns: [{ name: "Day" }, { name: "Delivered" }], rowFilter }],
      templates: [{ id: "since", title: "Since a day", sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily WHERE Day >= @from", parameters: ["from"] }],
    },
  }, people.admin);
  const set = platform.sql.approveMappingSet(draft.id, people.admin);
  const policy: SqlPolicy = { connectorId: connector.id, mappingSetIds: [set.id], allowedObjects: ["dbo.vw_DeliveryDaily"], maxRows: 100, timeoutMs: 5000 };
  return { ...fixture, connector, set, policy };
}

const scope = (departments: string[], extra: Partial<RowScope> = {}): RowScope => ({ owner: false, departments, roles: [], ...extra });
const FENCE = "(SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [ClinicCode] IN (@rf_dbo_vw_deliverydaily_0, @rf_dbo_vw_deliverydaily_1, @rf_dbo_vw_deliverydaily_2, @rf_dbo_vw_deliverydaily_3)) AS [vw_deliverydaily]";
const PARAMETERS = ["rf_dbo_vw_deliverydaily_0", "rf_dbo_vw_deliverydaily_1", "rf_dbo_vw_deliverydaily_2", "rf_dbo_vw_deliverydaily_3"];
const bound = (parameters: Record<string, unknown>) => PARAMETERS.map((name) => parameters[name]);

describe("the row filter's shape (§4 test 17)", () => {
  const object = (rowFilter: unknown, columns: Array<Record<string, string>> = [{ name: "Day" }]) =>
    mappingDefinitionSchema.safeParse({ objects: [{ name: "dbo.v", columns, rowFilter }] });

  it("needs values for a department or a clinic role, at most 50 distinct values, and parses the two old sources unchanged", () => {
    expect(object({ column: "ClinicCode", source: "department" }).success).toBe(false);
    expect(object({ column: "ClinicCode", source: "clinic_role", values: {} }).success).toBe(true);
    const parsed = object({ column: "ClinicCode", source: "clinic_role", values: { "r_aaaaaaaaaaaaaaaa": ["1"] } });
    expect(parsed.success && parsed.data.objects[0]!.rowFilter).toEqual({ column: "ClinicCode", source: "clinic_role", values: { "r_aaaaaaaaaaaaaaaa": ["1"] }, allRows: [] });
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, at) => [`D${at}`, [`v${at}`]]));
    expect(object({ column: "ClinicCode", source: "department", values: many }).success).toBe(false);
    expect(object({ column: "ClinicCode", source: "department", values: { A: Array.from({ length: 30 }, (_, at) => `v${at}`), B: Array.from({ length: 30 }, (_, at) => `v${at}`) } }).success).toBe(true);
    for (const old of [{ column: "TenantId", source: "workspace" }, { column: "Email", source: "person_email" }]) {
      const kept = object(old);
      expect(kept.success && kept.data.objects[0]!.rowFilter).toEqual(old);
    }
    expect(object({ column: "TenantId", source: "workspace", values: { A: ["1"] } }).success).toBe(false);
  });

  it("refuses words for a numeric column when the set is saved", () => {
    const { platform, people, connector } = setup();
    const save = (values: Record<string, string[]>) => platform.sql.saveMappingSet({
      connectorId: connector.id, name: "Numbers", audience: { everyone: true, teams: [], people: [] },
      definition: { objects: [{ name: "dbo.v", columns: [{ name: "Day" }, { name: "ClinicId", type: "int" }], rowFilter: { column: "ClinicId", source: "department", values } }] },
    }, people.admin);
    expect(() => save({ A: ["12", "x"] })).toThrow(expect.objectContaining({ status: 400, issues: [expect.objectContaining({ message: "The row filter's values must be numbers: ClinicId is numeric." })] }));
    expect(save({ A: ["12", "-3.5"] }).status).toBe("draft");
  });
});

describe("a query's bindings (§4 tests 19 and 21)", () => {
  it("binds the person's values first and NULL for the rest, the same for a template, which is saved with the fence", async () => {
    const { platform, driver, people, policy } = setup(BY_DEPARTMENT, { "alice@clinic.test": scope(["Reception", "Finance", "Nursing"]) });
    await platform.sql.run(people.alice, "desk", policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" });
    expect(driver.calls.at(-1)!.sql).toBe(`SELECT TOP (100) Day FROM ${FENCE}`);
    expect(bound(driver.calls.at(-1)!.parameters)).toEqual(["C-101", "C-202", "C-203", null]);
    await platform.sql.run(people.alice, "desk", policy, { templateId: "since", parameters: { from: "2026-11-01" } });
    expect(driver.calls.at(-1)!.sql).toBe(`SELECT TOP (100) Day, Delivered FROM ${FENCE} WHERE Day >= @from`);
    expect(driver.calls.at(-1)!.parameters).toEqual({ from: "2026-11-01", rf_dbo_vw_deliverydaily_0: "C-101", rf_dbo_vw_deliverydaily_1: "C-202", rf_dbo_vw_deliverydaily_2: "C-203", rf_dbo_vw_deliverydaily_3: null });
  });

  it("refuses nobody, a room and a person with no mapped department in words that name no other department, and audits no value", async () => {
    const { platform, driver, people, policy } = setup(BY_DEPARTMENT, { "alice@clinic.test": scope(["Reception"]), "bob@clinic.test": scope(["Nursing"]) });
    const room: Principal = { ...people.alice, room: true };
    for (const [principal, words] of [[people.routine, NO_PERSON], [people.carol, NO_PERSON], [room, NO_PERSON], [people.bob, NOT_MAPPED]] as const) {
      await expect(platform.sql.run(principal, "desk", policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" })).rejects.toThrow(expect.objectContaining({ status: 403, message: words }));
    }
    expect(driver.calls).toEqual([]);
    await platform.sql.run(people.alice, "desk", policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" });
    const rows = JSON.stringify(platform.audit.list({ action: "sql.query" }));
    expect(rows).not.toMatch(/C-\d|Finance|Ops|Board|Nursing/u);
  });

  it("puts no fence for a key in allRows or for the owner, and asks about clinic roles by role id", async () => {
    const { platform, driver, people, policy } = setup(BY_DEPARTMENT, { "alice@clinic.test": scope(["Reception", "Board"]), "bob@clinic.test": scope([], { owner: true }) });
    for (const principal of [people.alice, people.bob]) {
      await platform.sql.run(principal, "desk", policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" });
      expect(driver.calls.at(-1)!.sql).toBe("SELECT TOP (100) Day FROM [dbo].[vw_DeliveryDaily] AS [vw_deliverydaily]");
      expect(driver.calls.at(-1)!.parameters).toEqual({});
    }
    const roles = setup({ column: "ClinicCode", source: "clinic_role", values: { "r_finance00000000a": ["C-202"] } },
      { "alice@clinic.test": scope(["Finance"], { roles: ["r_finance00000000a"] }), "bob@clinic.test": scope(["Finance"]) });
    await roles.platform.sql.run(people.alice, "desk", roles.policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" });
    expect(roles.driver.calls.at(-1)!.parameters).toEqual({ rf_dbo_vw_deliverydaily_0: "C-202" });
    await expect(roles.platform.sql.run(people.bob, "desk", roles.policy, { sql: "SELECT Day FROM dbo.vw_DeliveryDaily" })).rejects
      .toThrow("dbo.vw_DeliveryDaily shows rows by clinic role, and none of this person's clinic roles is given rows here. An admin can change it in the mapping set.");
  });
});

describe("row-filter parameter names that two objects would share", () => {
  const LONG = "dbo.vw_PatientAppointmentsByDepartmentAndDoctorAndClinic";
  const object = (name: string, rowFilter: Record<string, unknown>) => ({ name, columns: [{ name: "Day" }], rowFilter });

  it("refuses a mapping set whose objects' fences take the same parameter names", () => {
    const { platform, people, connector } = setup();
    const save = (objects: unknown[]) => () => platform.sql.saveMappingSet({ connectorId: connector.id, name: "Clash", audience: { everyone: true, teams: [], people: [] }, definition: { objects } }, people.admin);
    const clash = "row filter parameter";
    expect(save([object("dbo.vw_x", BY_DEPARTMENT), object("dbo.vw_x_0", { column: "TenantId", source: "workspace" })])).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining(clash) }));
    expect(save([object(`${LONG}_Current`, BY_DEPARTMENT), object(`${LONG}_Archive`, { column: "DeptId", source: "department", values: { Reception: ["7"] } })]))
      .toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining(clash) }));
  });

  it("refuses a query over two approved sets whose objects' fences take the same names, rather than bind one with the other's values", async () => {
    const { platform, driver, people, connector, policy } = setup(BY_DEPARTMENT, { "alice@clinic.test": scope(["Reception"]) });
    const other = platform.sql.saveMappingSet({ connectorId: connector.id, name: "Other", audience: { everyone: true, teams: [], people: [] },
      definition: { objects: [object("dbo.vw_DeliveryDaily_0", { column: "TenantId", source: "workspace" })] } }, people.admin);
    platform.sql.approveMappingSet(other.id, people.admin);
    const both: SqlPolicy = { ...policy, mappingSetIds: [...policy.mappingSetIds, other.id], allowedObjects: ["dbo.vw_DeliveryDaily", "dbo.vw_DeliveryDaily_0"] };
    await expect(platform.sql.run(people.alice, "desk", both, { sql: "SELECT d.Day FROM dbo.vw_DeliveryDaily d JOIN dbo.vw_DeliveryDaily_0 z ON z.Day = d.Day" }))
      .rejects.toThrow(expect.objectContaining({ status: 403, message: expect.stringContaining("row filter parameter") }));
    expect(driver.calls).toEqual([]);
  });
});

describe("a sqlserver:// copy and a compiled plan take the same bindings (§4 test 20)", () => {
  it("fences the copy and the compiled statement with the person's values", async () => {
    const { platform, driver, people, policy } = setup(BY_DEPARTMENT, { "alice@clinic.test": scope(["Ops"]) });
    await platform.sql.copyApproved(people.alice, "desk", policy, ["dbo.vw_DeliveryDaily"], () => {});
    expect(driver.calls.at(-1)!.sql).toContain("WHERE [ClinicCode] IN (@rf_dbo_vw_deliverydaily_0, @rf_dbo_vw_deliverydaily_1, @rf_dbo_vw_deliverydaily_2, @rf_dbo_vw_deliverydaily_3)");
    expect(bound(driver.calls.at(-1)!.parameters)).toEqual(["C-404", null, null, null]);
    await platform.sql.run(people.alice, "desk", policy, { compiled: { sql: "SELECT COUNT(*) AS n FROM dbo.vw_DeliveryDaily", parameters: {} } });
    expect(driver.calls.at(-1)!.sql).toBe(`SELECT TOP (100) COUNT (*) AS n FROM ${FENCE}`);
    expect(bound(driver.calls.at(-1)!.parameters)).toEqual(["C-404", null, null, null]);
    await expect(platform.sql.copyApproved(people.routine, "desk", policy, ["dbo.vw_DeliveryDaily"], () => {})).rejects.toThrow(NO_PERSON);
  });
});

describe("profiling a view whose rows differ by department or role (S34-4, §4 test 22)", () => {
  it("is structure only for every column, keeps no value, and reads none of its rows' values", async () => {
    const { platform, driver, people, connector } = setup({ column: "TenantId", source: "department", values: { Reception: ["C-101"] } });
    const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
    driver.calls.length = 0;
    const profiles = await platform.profiler.profile(snapshot.id, "dbo.vw_DeliveryDaily", { sampleRows: 1000, topValues: 10, timeoutMs: 5000, classifications: { TenantId: "internal" } }, people.admin);
    expect(profiles.map(({ strategy, reason }) => [strategy, reason])).toEqual(Array.from({ length: 3 }, () => ["schema_only", "rows differ by department or role: structure only"]));
    expect(profiles.some((profile) => profile.topValues?.length)).toBe(false);
    expect(driver.calls.filter(({ sql }) => /\[(?:Day|Delivered|TenantId)\]/u.test(sql)).map(({ sql }) => sql)).toEqual([]);
  });

  it("serves no value profiled before a department filter was set on the object", async () => {
    const fixture = setup({ column: "Email", source: "person_email" });
    const { platform, people, connector } = fixture;
    const { snapshot } = await platform.discovery.snapshot(connector.id, people.admin);
    platform.db.run(`INSERT INTO column_profiles (snapshot_id, object_name, column_name, workspace_id, strategy, profile_json, sample_method, profiled_by, profiled_at)
      VALUES (?, 'dbo.vw_DeliveryDaily', 'Day', ?, 'categorical', ?, 'top', 'admin', 1)`, snapshot.id, fixture.workspaceId,
    JSON.stringify({ column: "Day", type: "nvarchar", strategy: "categorical", reason: "a short text code", sampled: 3, topValues: [{ value: "C-202", count: 2 }], min: "C-101", max: "C-404", nullFraction: 0 }));
    expect(platform.profiler.get(snapshot.id, "dbo.vw_DeliveryDaily")[0]!.topValues, "a person_email filter keeps the profile").toHaveLength(1);
    const later = platform.sql.saveMappingSet({ connectorId: connector.id, name: "By department", audience: { everyone: true, teams: [], people: [] },
      definition: { objects: [{ name: "dbo.vw_DeliveryDaily", columns: [{ name: "Day" }], rowFilter: BY_DEPARTMENT }] } }, people.admin);
    platform.sql.approveMappingSet(later.id, people.admin);
    const read = platform.profiler.get(snapshot.id, "dbo.vw_DeliveryDaily");
    expect(JSON.stringify(read)).not.toMatch(/C-\d/u);
    expect(read[0]).toMatchObject({ sampled: 3, nullFraction: 0, note: "Values are not kept: rows differ by department or role." });
  });
});
