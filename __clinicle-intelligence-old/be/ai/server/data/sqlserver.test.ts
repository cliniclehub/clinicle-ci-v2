import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterEach, describe, expect, it } from "vitest";

import { createAudit } from "../agent-platform/audit.ts";
import { openPlatformDb, platformDbPath } from "../agent-platform/db.ts";
import { platformFixture, recordingDriver, unscoped, type DriverCall } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { createSqlConnectors, vaultSecrets, type SqlPolicy, type SqlQueryResult } from "../agent-platform/sql-connectors.ts";
import { VaultStore } from "../vault-store.ts";
import {
  chooseSqlServerObjects, createSqlServerSource, duckTypeFor, migrateLegacySqlServerConnections, parseSqlServerSource, quoteSqlServer,
  SQLSERVER_CONNECTIONS_FILE, sqlServerLogin, SqlServerRefusal, sqlServerSourceHasCredentials, type SqlServerGate, type SqlServerObject,
} from "./sqlserver.ts";

const dirs: string[] = [];
const freshDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-sqlserver-test-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("sqlserver:// sources", () => {
  it("names a saved connection and an optional object", () => {
    expect(parseSqlServerSource("sqlserver://Demo")).toEqual({ name: "demo" });
    expect(parseSqlServerSource("mssql://demo/dbo.ci_patients")).toEqual({ name: "demo", object: "dbo.ci_patients" });
    expect(parseSqlServerSource("postgres://demo")).toBeNull();
  });

  it("refuses a host, user or password inline, so none ever reaches a chat", () => {
    expect(sqlServerSourceHasCredentials("sqlserver://user:secret@host/db")).toBe(true);
    expect(sqlServerSourceHasCredentials("sqlserver://host;Password=x")).toBe(true);
    expect(sqlServerSourceHasCredentials("sqlserver://demo")).toBe(false);
    expect(sqlServerSourceHasCredentials("sqlserver://demo/dbo.ci_%")).toBe(false);
  });

  it("maps SQL Server types to DuckDB types, keeping decimal precision", () => {
    expect(duckTypeFor({ type: "nvarchar" })).toBe("VARCHAR");
    expect(duckTypeFor({ type: "decimal", precision: 18, scale: 2 })).toBe("DECIMAL(18,2)");
    expect(duckTypeFor({ type: "datetime2" })).toBe("TIMESTAMP");
    expect(duckTypeFor({ type: "date" })).toBe("DATE");
    expect(duckTypeFor({ type: "bit" })).toBe("BOOLEAN");
    expect(duckTypeFor({ type: "varbinary" })).toBe("VARCHAR");
  });

  it("chooses every view by default, or names, comma lists and LIKE patterns", () => {
    const all: SqlServerObject[] = [
      { schema: "dbo", name: "ci_patients", kind: "view" },
      { schema: "dbo", name: "ci_visits", kind: "view" },
      { schema: "dbo", name: "stg_ci_patients", kind: "table" },
      { schema: "sales", name: "orders", kind: "table" },
    ];
    expect(chooseSqlServerObjects(all, undefined).map((o) => o.name)).toEqual(["ci_patients", "ci_visits"]);
    expect(chooseSqlServerObjects(all, "dbo.stg_ci_patients").map((o) => o.name)).toEqual(["stg_ci_patients"]);
    expect(chooseSqlServerObjects(all, "orders, ci_visits").map((o) => o.name)).toEqual(["ci_visits", "orders"]);
    expect(chooseSqlServerObjects(all, "dbo.%patients").map((o) => o.name)).toEqual(["ci_patients", "stg_ci_patients"]);
  });

  it("quotes identifiers, and adds @server to an Azure SQL login that has an @", () => {
    expect(quoteSqlServer("odd]name")).toBe("[odd]]name]");
    expect(sqlServerLogin("allure.database.windows.net", "reader@clinic.example")).toBe("reader@clinic.example@allure");
    expect(sqlServerLogin("allure.database.windows.net", "reader@clinic.example@allure")).toBe("reader@clinic.example@allure");
    expect(sqlServerLogin("sql.clinic.test", "reader@clinic.example")).toBe("reader@clinic.example");
  });
});

/** The registry over files in `dataDir`, as the server and the CLI open it: agent-platform.db and the Vault. */
function diskRegistry(dataDir: string) {
  const platform = openPlatformDb(platformDbPath(dataDir));
  const vault = new VaultStore({ dataDir });
  const registry = createSqlConnectors({ platform, audit: createAudit(platform), secrets: vaultSecrets(vault), driver: recordingDriver(), teams: () => [] });
  const actor: Principal = { workspaceId: platform.workspaceId, kind: "system", id: "system:sqlserver-migration", email: null, admin: true };
  return { platform, vault, registry, actor };
}

const OLD_PASSWORDS = ["synthetic-old-password-1", "synthetic-old-password-2"];
function writeOldFile(dataDir: string, connections: Array<Record<string, unknown>>) {
  const file = join(dataDir, SQLSERVER_CONNECTIONS_FILE);
  writeFileSync(file, JSON.stringify({ version: 1, connections }), { mode: 0o600 });
  return file;
}
const oldClinic = { name: "clinic", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader", password: OLD_PASSWORDS[0], trustServerCertificate: true, updatedAt: 1 };
const oldAzure = { name: "allure", server: "allure.database.windows.net", port: 1433, database: "Demo", user: "reader@clinic.example", password: OLD_PASSWORDS[1], trustServerCertificate: false, updatedAt: 2 };

describe("moving the old connections file into the registry", () => {
  it("moves each connection with its password into the Vault, never in plain text, then renames the file .migrated (0600)", () => {
    const dataDir = freshDir();
    const file = writeOldFile(dataDir, [oldClinic, oldAzure]);
    const { platform, registry, actor } = diskRegistry(dataDir);

    const result = migrateLegacySqlServerConnections({ dataDir, registry, actor });
    expect(result).toEqual({ migrated: ["clinic", "allure"], skipped: [], failed: [], renamedTo: `${file}.migrated` });
    expect(registry.connectorBySlug("clinic")).toMatchObject({
      name: "clinic", slug: "clinic", host: "127.0.0.1", port: 51433, database: "ClinicDemo", username: "clinic_reader",
      hasCredential: true, encrypt: true, trustServerCertificate: true, maxRows: 500, timeoutMs: 30_000, disabled: false,
    });
    expect(registry.connectorBySlug("allure")?.username).toBe("reader@clinic.example@allure");
    expect(JSON.stringify(registry.listConnectors())).not.toMatch(/synthetic-old-password/);

    // The Vault holds each password, reference-only and granted to no bot; the registry row holds only its id.
    const vault = new VaultStore({ dataDir });
    const refs = unscoped(platform).all<{ credential_ref: string }>("SELECT credential_ref FROM sql_connectors ORDER BY slug");
    expect(refs.map(({ credential_ref }) => vault.secret(credential_ref)?.value).sort()).toEqual([...OLD_PASSWORDS].sort());
    expect(refs.every(({ credential_ref }) => vault.secret(credential_ref)?.refOnly === true && vault.secret(credential_ref)?.bots.length === 0)).toBe(true);
    platform.close();

    // No file but the renamed old one has a password in plain text: not agent-platform.db, its WAL, nor the Vault file.
    expect(existsSync(file)).toBe(false);
    expect((statSync(`${file}.migrated`).mode & 0o777).toString(8)).toBe("600");
    for (const name of readdirSync(dataDir).filter((entry) => entry !== `${SQLSERVER_CONNECTIONS_FILE}.migrated`)) {
      const bytes = readFileSync(join(dataDir, name));
      for (const password of OLD_PASSWORDS) expect(bytes.includes(Buffer.from(password)), `${name} holds a password`).toBe(false);
    }

    // A second start finds no file and changes nothing.
    const again = diskRegistry(dataDir);
    expect(migrateLegacySqlServerConnections({ dataDir, registry: again.registry, actor: again.actor })).toBeNull();
    expect(again.registry.listConnectors().map(({ slug }) => slug)).toEqual(["allure", "clinic"]);
    again.platform.close();
  });

  it("leaves a name the registry already has, and keeps the old file while any connection cannot move", () => {
    const dataDir = freshDir();
    const file = writeOldFile(dataDir, [oldClinic, { ...oldAzure, name: "broken", server: "two words" }]);
    const { platform, registry, actor } = diskRegistry(dataDir);
    registry.saveConnector({ name: "Clinic", slug: "clinic", host: "sql.clinic.test", database: "Other", username: "kept", password: "synthetic-kept" }, actor);

    const result = migrateLegacySqlServerConnections({ dataDir, registry, actor })!;
    expect(result.migrated).toEqual([]);
    expect(result.skipped).toEqual(["clinic"]);
    expect(result.failed).toEqual([{ name: "broken", reason: expect.stringMatching(/host: Use a host name or IP address/) }]);
    expect(result.renamedTo).toBeUndefined();
    expect(existsSync(file)).toBe(true);
    expect(registry.connectorBySlug("clinic")).toMatchObject({ host: "sql.clinic.test", username: "kept" });
    platform.close();
  });
});

// ---- Governed loads: a fake gate decides, the real registry builds and fences each statement. ----

const COLUMNS: Record<string, Array<[string, string, number | null, number | null]>> = {
  "dbo.ci_visits": [["visit_id", "int", 10, 0], ["patient_id", "int", 10, 0], ["visit_date", "date", 10, 0], ["clinic", "nvarchar", 0, 0],
    ["clinic_city", "nvarchar", 0, 0], ["amount_jod", "decimal", 8, 2]],
  "dbo.ci_clinics": [["clinic_id", "int", 10, 0], ["clinic", "nvarchar", 0, 0], ["city", "nvarchar", 0, 0]],
  "dbo.ci_patients": [["patient_id", "int", 10, 0], ["patient_code", "char", 0, 0]],
};
const VISITS = [1, 2, 3, 4, 5].map((n) => [n, `Clinic ${n}`, 12.5 * n, "2026-11-17T00:00:00.000Z"]);

/** A stand-in SQL Server: answers the column metadata, and returns at most `maxRows` rows of a table, saying when it cut. */
function fakeServer(call: DriverCall): SqlQueryResult {
  if (call.sql.includes("sys.columns")) {
    const wanted = Object.values(call.parameters).map((name) => String(name).replace(/[[\]]/g, "").toLowerCase());
    return { columns: ["schema", "table", "name", "type", "precision", "scale"], truncated: false,
      rows: wanted.flatMap((name) => (COLUMNS[name] ?? []).map(([column, type, precision, scale]) => [name.split(".")[0], name.split(".")[1], column, type, precision, scale])) };
  }
  const select = /^SELECT TOP \(\d+\) (.*?) FROM /.exec(call.sql)![1]!.split(", ").map((column) => column.replace(/[[\]]/g, ""));
  const rows = call.sql.includes("ci_visits") ? VISITS : [[1, "Amman Central Clinic", "Amman"]];
  return { columns: select, rows: rows.slice(0, call.limits.maxRows), truncated: rows.length > call.limits.maxRows };
}

function governed(options: { connectorRows?: number } = {}) {
  const fixture = platformFixture({ answer: fakeServer });
  const { platform, people } = fixture;
  const connector = platform.sql.saveConnector({ name: "Clinic demo", slug: "clinic", host: "127.0.0.1", port: 51433, database: "ClinicDemo",
    username: "clinic_reader", password: "synthetic-reader-password", trustServerCertificate: true, maxRows: options.connectorRows ?? 500 }, people.admin);
  const draft = platform.sql.saveMappingSet({
    connectorId: connector.id, name: "Clinic", audience: { everyone: true, teams: [], people: [] },
    definition: {
      objects: [
        { name: "dbo.ci_visits", columns: [{ name: "visit_id" }, { name: "clinic" }, { name: "amount_jod" }, { name: "visit_date" }], rowFilter: { column: "clinic_city", source: "person_email" } },
        { name: "dbo.ci_clinics", columns: [{ name: "clinic_id" }, { name: "clinic" }, { name: "city" }] },
      ],
    },
  }, people.admin);
  const mapping = platform.sql.approveMappingSet(draft.id, people.admin);
  const policy: SqlPolicy = { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.ci_visits", "dbo.ci_clinics"], maxRows: 200, timeoutMs: 15_000 };
  const gate = { allow: true as boolean, principal: people.alice, asked: [] as Array<{ connectorId: string; botId: string }> };
  const fakeGate: SqlServerGate = {
    authorize(connectorId, turn) {
      gate.asked.push({ connectorId, botId: turn.botId });
      return gate.allow ? { ok: true, policy, principal: gate.principal } : { ok: false, reason: "This bot is not granted this SQL Server connection." };
    },
  };
  const source = createSqlServerSource({ registry: platform.sql, gate: fakeGate, tempRoot: freshDir() }).forTurn({ botId: "sql-bot", threadId: "thread-1", generation: "gen-1" });
  return { fixture, connector, mapping, policy, gate, source };
}

const visits: SqlServerObject = { schema: "dbo", name: "ci_visits", kind: "view" };
const dataCalls = (calls: DriverCall[]) => calls.filter(({ sql }) => !sql.includes("sys.columns"));

describe("governed sqlserver:// loads", () => {
  it("refuses a bot the gate does not grant, and nothing reaches SQL Server", async () => {
    const { source, gate, fixture, connector } = governed();
    gate.allow = false;
    await expect(source.objects("clinic")).rejects.toThrow(new SqlServerRefusal("This bot is not granted this SQL Server connection."));
    await expect(source.snapshot("clinic", [visits], {})).rejects.toBeInstanceOf(SqlServerRefusal);
    expect(gate.asked).toEqual([{ connectorId: connector.id, botId: "sql-bot" }, { connectorId: connector.id, botId: "sql-bot" }]);
    expect(fixture.driver.calls).toEqual([]);
  });

  it("refuses a name that is not saved, or a connection that is turned off, before asking the gate", async () => {
    const { source, gate, fixture, connector } = governed();
    await expect(source.objects("missing")).rejects.toThrow(/No SQL Server connection named missing .* Settings → Databases/);
    fixture.platform.sql.setConnectorDisabled(connector.id, true, fixture.people.admin);
    await expect(source.snapshot("clinic", [visits], {})).rejects.toThrow(/turned off/);
    expect(gate.asked).toEqual([]);
    expect(fixture.driver.calls).toEqual([]);
  });

  it("lists only the approved views, and asks the gate again at every call", async () => {
    const { source, gate } = governed();
    expect(await source.objects("clinic")).toEqual([
      { schema: "dbo", name: "ci_clinics", kind: "view" },
      { schema: "dbo", name: "ci_visits", kind: "view" },
    ]);
    gate.allow = false;
    await expect(source.snapshot("clinic", [visits], {})).rejects.toBeInstanceOf(SqlServerRefusal);
    expect(gate.asked).toHaveLength(2);
  });

  it("copies only approved columns, applies the row filter for the asking person, and caps rows at the connection's limit", async () => {
    const { source, fixture } = governed({ connectorRows: 3 });
    const { tables, cleanup } = await source.snapshot("clinic", await source.objects("clinic"), {});
    const [clinicsCall, visitsCall] = dataCalls(fixture.driver.calls);

    // Each statement names the approved columns only (never patient_id or clinic_city), behind the guard's row filter.
    expect(visitsCall!.sql).toBe("SELECT TOP (4) [visit_id], [clinic], [amount_jod], [visit_date] FROM (SELECT * FROM [dbo].[ci_visits] WHERE [clinic_city] = @rf_dbo_ci_visits) AS [ci_visits]");
    expect(visitsCall!.parameters).toEqual({ rf_dbo_ci_visits: "alice@clinic.test" });
    expect(clinicsCall!.sql).toBe("SELECT TOP (4) [clinic_id], [clinic], [city] FROM [dbo].[ci_clinics] AS [ci_clinics]");
    expect(clinicsCall!.parameters).toEqual({});
    // min(bot policy 200, connection 3) rows and min(15 s, 30 s); the connection signs in with the Vault's password.
    expect(visitsCall!.limits).toEqual({ maxRows: 3, timeoutMs: 15_000 });
    expect(visitsCall!.connection).toMatchObject({ username: "clinic_reader", password: "synthetic-reader-password", encrypt: true, trustServerCertificate: true });
    expect(fixture.driver.calls.every(({ sql }) => !/ci_patients|INSERT|UPDATE|DELETE/i.test(sql))).toBe(true);

    const copied = tables.find(({ object }) => object.name === "ci_visits")!;
    expect(copied).toMatchObject({ rowCount: 3, truncated: true, object: visits });
    expect(copied.columns.map(({ name }) => name)).toEqual(["visit_id", "clinic", "amount_jod", "visit_date"]);
    expect((statSync(copied.file).mode & 0o777).toString(8)).toBe("600");
    const lines = readFileSync(copied.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => Object.keys(line).join() === "visit_id,clinic,amount_jod,visit_date")).toBe(true);

    // DuckDB reads it with the server's own types: decimal(8,2) stays a decimal, a date a date.
    const columns = copied.columns.map((column) => `'${column.name}': '${duckTypeFor(column)}'`).join(", ");
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    const read = await connection.runAndReadAll(`SELECT * FROM read_json('${copied.file}', format='newline_delimited', columns={${columns}}) ORDER BY visit_id`);
    expect(read.getRowObjectsJson()[1]).toEqual({ visit_id: 2, clinic: "Clinic 2", amount_jod: "25.00", visit_date: "2026-11-17" });
    connection.closeSync();

    // Audited per object with counts and a hash, never a row.
    const audits = fixture.platform.audit.list({ action: "sql.snapshot" });
    expect(audits.map(({ outcome, detail }) => [outcome, detail.object, detail.rows, detail.truncated])).toEqual(
      expect.arrayContaining([["allowed", "dbo.ci_visits", 3, true], ["allowed", "dbo.ci_clinics", 1, false]]));
    expect(JSON.stringify(audits)).not.toMatch(/Clinic 2|Amman Central/);

    const folder = join(copied.file, "..");
    cleanup();
    expect(existsSync(folder)).toBe(false);
  });

  it("binds a workspace filter to the workspace, and honours a smaller cap the load asks for", async () => {
    const { source, fixture, mapping, policy, gate } = governed();
    const definition = fixture.platform.sql.mappingSet(mapping.id)!.definition;
    definition.objects[0]!.rowFilter = { column: "clinic_city", source: "workspace" };
    fixture.platform.sql.saveMappingSet({ connectorId: policy.connectorId, name: "Clinic", audience: { everyone: true, teams: [], people: [] }, definition }, fixture.people.admin, mapping.id);
    fixture.platform.sql.approveMappingSet(mapping.id, fixture.people.admin);
    gate.principal = fixture.people.routine;
    await source.snapshot("clinic", [visits], { maxRows: 2 });
    const [call] = dataCalls(fixture.driver.calls);
    expect(call!.parameters).toEqual({ rf_dbo_ci_visits: fixture.workspaceId });
    expect(call!.sql).toMatch(/^SELECT TOP \(3\) /);
    expect(call!.limits.maxRows).toBe(2);
  });

  it("refuses a view that is not approved, and a person-filtered view when the turn has no person", async () => {
    const { source, fixture, gate } = governed();
    await expect(source.snapshot("clinic", [{ schema: "dbo", name: "ci_patients", kind: "view" }], {})).rejects.toThrow(new SqlServerRefusal("dbo.ci_patients is not an approved view for this agent."));
    gate.principal = fixture.people.routine;
    await expect(source.snapshot("clinic", [visits], {})).rejects.toThrow(/filtered by the person asking/);
    expect(fixture.driver.calls).toEqual([]);
    expect(fixture.platform.audit.list({ action: "sql.snapshot" }).every(({ outcome }) => outcome === "denied")).toBe(true);
  });
});
