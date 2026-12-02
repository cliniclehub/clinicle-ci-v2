// The SQL Server path against a real, disposable SQL Server (devops/docs/agent-app/agent-platform/deployment.md,
// "Testing against SQL Server"). Skipped unless OMB_TEST_MSSQL names one; never point it at a shared server.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";

import { createSqlServerSource, duckTypeFor } from "../data/sqlserver.ts";
import { mssqlDriver } from "./mssql-driver.ts";
import { platformFixture } from "./platform.testkit.ts";
import { PlatformError } from "./principal.ts";
import type { SqlConnection } from "./sql-connectors.ts";

interface Target { host: string; port: number; database: string; adminUser: string; adminPassword: string; readerUser: string; readerPassword: string }
const target = process.env.OMB_TEST_MSSQL ? JSON.parse(process.env.OMB_TEST_MSSQL) as Target : null;

const connection = (user: "admin" | "reader"): SqlConnection => ({
  host: target!.host, port: target!.port, database: target!.database, encrypt: true, trustServerCertificate: true,
  username: user === "admin" ? target!.adminUser : target!.readerUser, password: user === "admin" ? target!.adminPassword : target!.readerPassword,
});
const limits = { maxRows: 100, timeoutMs: 15_000 };
/** One statement by the admin login, straight through tedious: the driver reads nothing with a login that can write. */
async function adminScalar(sql: string): Promise<unknown> {
  const { Connection, Request } = await import("tedious");
  const to = connection("admin");
  const admin = new Connection({
    server: to.host, authentication: { type: "default", options: { userName: to.username, password: to.password } },
    options: { port: to.port, database: to.database, encrypt: true, trustServerCertificate: true },
  });
  await new Promise<void>((resolve, reject) => admin.connect((error) => error ? reject(error) : resolve()));
  try {
    return await new Promise((resolve, reject) => {
      let value: unknown;
      const request = new Request(sql, (error) => error ? reject(error) : resolve(value));
      request.on("row", (cells: Array<{ value: unknown }>) => { value = cells[0]!.value; });
      admin.execSql(request);
    });
  } finally {
    admin.close();
  }
}
const statsCount = async () => Number(await adminScalar("SELECT COUNT(*) AS n FROM dbo.DeliveryStats"));

function governed() {
  const fixture = platformFixture({ sqlDriver: mssqlDriver, workspaceId: "ws_test" });
  const connector = fixture.platform.sql.saveConnector({
    name: "Disposable SQL Server", host: target!.host, port: target!.port, database: target!.database,
    username: target!.readerUser, password: target!.readerPassword, encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutMs: 15_000,
  }, fixture.people.admin);
  const draft = fixture.platform.sql.saveMappingSet({
    connectorId: connector.id, name: "Delivery", audience: { everyone: true, teams: [], people: [] },
    definition: {
      domain: "Messaging",
      objects: [{ name: "dbo.vw_DeliveryDaily", description: "", columns: [{ name: "Day", description: "" }, { name: "Delivered", description: "" }, { name: "Failed", description: "" }],
        rowFilter: { column: "TenantId", source: "workspace" } }],
      templates: [{ id: "since", title: "Since a day", sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily WHERE Day >= @from ORDER BY Day", parameters: ["from"] }],
    },
  }, fixture.people.admin);
  const mapping = fixture.platform.sql.approveMappingSet(draft.id, fixture.people.admin);
  const policy = { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"], maxRows: 200, timeoutMs: 15_000 };
  return { fixture, connector, policy, run: (request: Parameters<typeof fixture.platform.sql.run>[3], over: Partial<typeof policy> = {}) =>
    fixture.platform.sql.run(fixture.people.alice, "sql-bot", { ...policy, ...over }, request) };
}

describe.skipIf(!target)("SQL Server through the governed path", () => {
  it("connects and reads the server version", async () => {
    expect((await mssqlDriver.test(connection("reader"), 15_000)).serverVersion).toMatch(/^1[6-9]\./);
  });

  it("discovers only what the read-only login may see", async () => {
    const names = (await mssqlDriver.discover(connection("reader"), 15_000)).map(({ name }) => name);
    expect(names).toContain("dbo.vw_DeliveryDaily");
    expect(names).not.toContain("dbo.Patients");
    expect(names).not.toContain("dbo.DeliveryStats");
  });

  it("returns only this workspace's rows: the injected row filter holds on the real server", async () => {
    const { run, connector } = governed();
    const result = await run({ sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily ORDER BY Day" });
    expect(result.columns).toEqual(["Day", "Delivered"]);
    expect(result.rows).toEqual([["2026-11-01T00:00:00.000Z", 97], ["2026-11-02T00:00:00.000Z", 98], ["2026-11-03T00:00:00.000Z", 95]]);
    expect(JSON.stringify(result.rows)).not.toContain("999");
    expect(connector.hasCredential).toBe(true);
  });

  it("runs an approved template with a bound parameter, and aggregates", async () => {
    const { run } = governed();
    expect((await run({ templateId: "since", parameters: { from: "2026-11-02" } })).rows).toEqual([["2026-11-02T00:00:00.000Z", 98], ["2026-11-03T00:00:00.000Z", 95]]);
    const totals = await run({ sql: "SELECT SUM(d.Delivered) AS delivered, SUM(d.Failed) AS failed FROM dbo.vw_DeliveryDaily AS d" });
    expect(totals.rows).toEqual([[290, 10]]);
  });

  it("caps rows with TOP from the policy, and the driver stops reading at its own limit", async () => {
    const { run } = governed();
    expect((await run({ sql: "SELECT Day FROM dbo.vw_DeliveryDaily ORDER BY Day" }, { maxRows: 2 })).rows).toHaveLength(2);
    const capped = await mssqlDriver.query(connection("reader"), "SELECT Day FROM dbo.vw_DeliveryDaily", {}, { maxRows: 1, timeoutMs: 15_000 });
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.rows).toHaveLength(1);
  });

  it("refuses writes in the guard before anything reaches the server", async () => {
    const { run, fixture } = governed();
    const before = await statsCount();
    for (const sql of ["DELETE FROM dbo.vw_DeliveryDaily", "SELECT Day FROM dbo.vw_DeliveryDaily; DROP TABLE dbo.DeliveryStats", "SELECT PatientId FROM dbo.Patients"]) {
      await expect(run({ sql })).rejects.toThrow(PlatformError);
    }
    expect(await statsCount()).toBe(before);
    expect(fixture.platform.audit.list({ action: "sql.query" }).every(({ outcome }) => outcome === "denied")).toBe(true);
  });

  it("refuses a privileged login before its statement is sent, so a write the guard never saw changes nothing", async () => {
    const before = await statsCount();
    await expect(mssqlDriver.query(connection("admin"),
      "INSERT INTO dbo.DeliveryStats (TenantId, Day, Delivered, Failed) VALUES (N'ws_test', '2026-12-01', 1, 0); SELECT COUNT(*) AS n FROM dbo.DeliveryStats", {}, limits))
      .rejects.toThrow(/can change data or schema/);
    await expect(mssqlDriver.discover(connection("admin"), 15_000)).rejects.toThrow(/can change data or schema/);
    expect(await statsCount()).toBe(before);
  });

  it("rolls back a write the guard never saw, by a login that may insert into one table", async () => {
    // A grant on a single object is not one of the rights the driver asks about, so this login is read with.
    const name = `omb_writer_${randomUUID().slice(0, 8)}`;
    const writer = { ...connection("reader"), username: name, password: `Aa1!${randomUUID()}` };
    await adminScalar(`CREATE LOGIN [${name}] WITH PASSWORD = '${writer.password}'; CREATE USER [${name}] FOR LOGIN [${name}]; GRANT SELECT, INSERT ON dbo.DeliveryStats TO [${name}]`);
    try {
      const before = await statsCount();
      const inside = await mssqlDriver.query(writer,
        "INSERT INTO dbo.DeliveryStats (TenantId, Day, Delivered, Failed) VALUES (N'ws_test', '2026-12-01', 1, 0); SELECT COUNT(*) AS n FROM dbo.DeliveryStats", {}, limits);
      expect(Number(inside.rows[0]![0])).toBe(before + 1);
      expect(await statsCount()).toBe(before);
    } finally {
      // The server can still be closing the login's session, which refuses the drop; the server is disposable.
      await adminScalar(`DROP USER [${name}]; DROP LOGIN [${name}]`).catch(() => {});
    }
  });

  it("keeps the read-only login out of tables it was never granted, even without the guard", async () => {
    await expect(mssqlDriver.query(connection("reader"), "SELECT PatientName FROM dbo.Patients", {}, limits)).rejects.toThrow(/permission was denied/i);
    await expect(mssqlDriver.query(connection("reader"), "UPDATE dbo.DeliveryStats SET Delivered = 0", {}, limits)).rejects.toThrow(/permission was denied/i);
  });

  it("gives up after the timeout", async () => {
    const started = Date.now();
    await expect(mssqlDriver.query(connection("reader"), "WAITFOR DELAY '00:00:10'; SELECT 1 AS one", {}, { maxRows: 1, timeoutMs: 1_500 })).rejects.toThrow(/timeout/i);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});

// Settings → Databases and `sqlserver://` loads against a real server, with only a read-only login: nothing here writes,
// so it may point at the local ClinicDemo (demo/sql-agent/setup-sqlserver.sh). Skipped unless OMB_TEST_MSSQL_READER is
// {"host","port","database","readerUser","readerPassword"}; the login must read dbo.ci_visits, ci_clinics, ci_doctors and
// ci_patients only.
interface ReaderTarget { host: string; port: number; database: string; readerUser: string; readerPassword: string }
const clinic = process.env.OMB_TEST_MSSQL_READER ? JSON.parse(process.env.OMB_TEST_MSSQL_READER) as ReaderTarget : null;

describe.skipIf(!clinic)("a read-only login on SQL Server: the connection checks, the schema and governed sqlserver:// loads", () => {
  const login = (): SqlConnection => ({ host: clinic!.host, port: clinic!.port, database: clinic!.database, username: clinic!.readerUser, password: clinic!.readerPassword, encrypt: true, trustServerCertificate: true });
  /** A workspace named for a clinic city, so the workspace row filter on clinic_city keeps that city's visits only. */
  function setup(workspaceId = "Amman") {
    const fixture = platformFixture({ sqlDriver: mssqlDriver, workspaceId });
    const connector = fixture.platform.sql.saveConnector({
      name: "Clinic demo", slug: "clinic", host: clinic!.host, port: clinic!.port, database: clinic!.database, username: clinic!.readerUser,
      password: clinic!.readerPassword, encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutMs: 15_000,
    }, fixture.people.admin);
    const draft = fixture.platform.sql.saveMappingSet({
      connectorId: connector.id, name: "Clinic", audience: { everyone: true, teams: [], people: [] },
      definition: { objects: [
        { name: "dbo.ci_visits", columns: [{ name: "visit_id" }, { name: "visit_date" }, { name: "clinic" }, { name: "amount_jod" }, { name: "paid" }], rowFilter: { column: "clinic_city", source: "workspace" } },
        { name: "dbo.ci_clinics", columns: [{ name: "clinic_id" }, { name: "clinic" }, { name: "city" }] },
      ] },
    }, fixture.people.admin);
    const mapping = fixture.platform.sql.approveMappingSet(draft.id, fixture.people.admin);
    const policy = { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.ci_visits", "dbo.ci_clinics"], maxRows: 200, timeoutMs: 15_000 };
    return { fixture, connector, policy };
  }

  it("connects and reads the server version", async () => {
    expect((await mssqlDriver.test(login(), 15_000)).serverVersion).toMatch(/^1[6-9]\./);
  });

  it("reads the schema: the views this login was granted, never the tables behind them", async () => {
    const names = (await mssqlDriver.discover(login(), 15_000)).map(({ name }) => name).sort();
    expect(names).toEqual(["dbo.ci_clinics", "dbo.ci_doctors", "dbo.ci_patients", "dbo.ci_visits"]);
  });

  it("passes V1's eight connection checks, warning only that the self-signed certificate is trusted", async () => {
    const { fixture, connector } = setup();
    const checks = await fixture.platform.sql.checkConnection(connector.id, fixture.people.admin);
    expect(checks.map(({ id, status }) => `${id}:${status}`)).toEqual([
      "network:pass", "login:pass", "tls:warn", "database:pass", "metadata:pass", "read_only:pass", "approved_views:pass", "query:pass",
    ]);
  });

  it("copies only approved columns of approved views, with the row filter and the row cap, into files DuckDB reads", async () => {
    const { fixture, policy } = setup();
    const tempRoot = mkdtempSync(join(tmpdir(), "omb-sqlserver-live-"));
    const source = createSqlServerSource({ registry: fixture.platform.sql, tempRoot, gate: { authorize: () => ({ ok: true, policy, principal: fixture.people.alice }) } })
      .forTurn({ botId: "sql-bot", threadId: "t", generation: "g" });
    try {
      const objects = await source.objects("clinic");
      expect(objects.map(({ name }) => name)).toEqual(["ci_clinics", "ci_visits"]);
      const { tables, cleanup } = await source.snapshot("clinic", objects, { maxRows: 50 });
      const visits = tables.find(({ object }) => object.name === "ci_visits")!;
      const clinics = tables.find(({ object }) => object.name === "ci_clinics")!;
      expect(visits).toMatchObject({ rowCount: 50, truncated: true });
      expect(visits.columns).toEqual([
        { name: "visit_id", type: "int", precision: 10, scale: 0 }, { name: "visit_date", type: "date", precision: 10, scale: 0 },
        { name: "clinic", type: "nvarchar", precision: 0, scale: 0 }, { name: "amount_jod", type: "decimal", precision: 8, scale: 2 },
        { name: "paid", type: "bit", precision: 1, scale: 0 },
      ]);
      expect(clinics).toMatchObject({ rowCount: 4, truncated: false });
      const rows = readFileSync(visits.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows.every((row) => Object.keys(row).join() === "visit_id,visit_date,clinic,amount_jod,paid")).toBe(true);
      expect(new Set(rows.map(({ clinic: name }) => name))).toEqual(new Set(["Amman Central Clinic"]));

      const columns = visits.columns.map((column) => `'${column.name}': '${duckTypeFor(column)}'`).join(", ");
      const db = await DuckDBInstance.create(":memory:");
      const duck = await db.connect();
      const read = await duck.runAndReadAll(`SELECT count(*) AS n, min(visit_date)::VARCHAR AS first, typeof(any_value(amount_jod)) AS amount FROM read_json('${visits.file}', format='newline_delimited', columns={${columns}})`);
      expect(read.getRowObjectsJson()[0]).toMatchObject({ n: "50", amount: "DECIMAL(8,2)" });
      duck.closeSync();
      cleanup();
      expect(fixture.platform.audit.list({ action: "sql.snapshot" }).map(({ outcome }) => outcome)).toEqual(["allowed", "allowed"]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("answers a governed query for one workspace only, and refuses a view no mapping set approves", async () => {
    const { fixture, policy } = setup("Irbid");
    const result = await fixture.platform.sql.run(fixture.people.alice, "sql-bot", policy, { sql: "SELECT v.clinic, COUNT(*) AS visits FROM dbo.ci_visits AS v GROUP BY v.clinic" });
    expect(result.rows.map(([name]) => name)).toEqual(["Irbid North Clinic"]);
    await expect(fixture.platform.sql.run(fixture.people.alice, "sql-bot", policy, { sql: "SELECT patient_code FROM dbo.ci_patients" })).rejects.toThrow(PlatformError);
  });

  it("keeps the login out of tables it was never granted, and gives up after the timeout", async () => {
    await expect(mssqlDriver.query(login(), "SELECT patient_code FROM dbo.patients", {}, limits)).rejects.toThrow(/permission was denied/i);
    const started = Date.now();
    await expect(mssqlDriver.query(login(), "WAITFOR DELAY '00:00:10'; SELECT 1 AS one", {}, { maxRows: 1, timeoutMs: 1_500 })).rejects.toThrow(/timeout/i);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});
