import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { sqlServerSourceFor } from "../data/deps.ts";
import { createSqlServerSource, SQLSERVER_CONNECTIONS_FILE, SqlServerRefusal } from "../data/sqlserver.ts";
import { platformFixture, turnOf } from "./platform.testkit.ts";
import type { Principal } from "./principal.ts";
import { createSqlSnapshotGate } from "./sql-snapshot-gate.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const EVERYONE = { everyone: true, teams: [], people: [] };

/** The spec's SQL setup: a Reporting connection, an approved Delivery set for everyone, a SQL bot and a bot without SQL. */
function setup() {
  const fixture = platformFixture({
    answer: (call) => call.sql.includes("sys.columns")
      ? { columns: [], rows: [["dbo", "vw_DeliveryDaily", "Day", "date", 10, 0], ["dbo", "vw_DeliveryDaily", "Delivered", "int", 10, 0], ["dbo", "vw_DeliveryDaily", "Failed", "int", 10, 0]], truncated: false }
      : { columns: ["Day", "Delivered", "Failed"], rows: [["2026-11-01T00:00:00.000Z", 97, 3]], truncated: false },
  });
  const { connector, mapping } = fixture.sqlSetup();
  fixture.publish("sql-bot", (config) => {
    Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    config.access = EVERYONE;
  });
  fixture.publish("doc-bot", (config) => { config.capabilities.sqlExecution.enabled = false; config.access = EVERYONE; });
  let principal: Principal = fixture.people.alice;
  const gate = createSqlSnapshotGate({
    registry: fixture.platform.registry, authorizer: fixture.platform.authorizer, audit: fixture.platform.audit, principal: () => principal,
  });
  return { fixture, connector, mapping, gate, as: (next: Principal) => { principal = next; } };
}

describe("the sqlserver:// gate", () => {
  it("grants a bot whose published configuration has Live SQL queries on this connection, with that policy", () => {
    const { gate, connector, mapping, fixture } = setup();
    expect(gate.authorize(connector.id, turnOf("sql-bot"))).toEqual({
      ok: true, principal: fixture.people.alice,
      policy: { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"], maxRows: 200, timeoutMs: 15_000 },
    });
  });

  it("S34-1: asks the host's role-data rule with the policy before a copy, and refuses with its words (SPEC-P34 P4 §4 test 35)", () => {
    const { fixture, connector, mapping } = setup();
    const asked: unknown[] = [];
    let refusal: string | null = null;
    const gate = createSqlSnapshotGate({
      registry: fixture.platform.registry, authorizer: fixture.platform.authorizer, audit: fixture.platform.audit, principal: () => fixture.people.alice,
      roleData: (turn, principal, policy) => { asked.push([turn.botId, principal.email, policy.mappingSetIds]); return refusal; },
    });
    expect(gate.authorize(connector.id, turnOf("sql-bot"))).toMatchObject({ ok: true });
    refusal = "This conversation holds data that not everyone who can read it may see.";
    expect(gate.authorize(connector.id, turnOf("sql-bot"))).toEqual({ ok: false, reason: refusal });
    expect(asked).toEqual([["sql-bot", "alice@clinic.test", [mapping.id]], ["sql-bot", "alice@clinic.test", [mapping.id]]]);
    expect(fixture.platform.audit.list({ action: "sql.snapshot" }).map(({ outcome, detail }) => [outcome, detail])).toEqual([["denied", { connector: connector.id, reason: refusal }]]);
  });

  it("refuses a bot without the grant, an unpublished bot, and another connection, with what an admin must do", () => {
    const { gate, connector, fixture } = setup();
    const refused = gate.authorize(connector.id, turnOf("doc-bot"));
    expect(refused).toEqual({ ok: false, reason: expect.stringMatching(/^This bot is not granted SQL Server data \(Turned off in this bot's configuration\)\. An admin grants it in Settings → Bot Builder/) });
    expect(gate.authorize(connector.id, turnOf("draft-only"))).toMatchObject({ ok: false, reason: expect.stringMatching(/no published configuration/) });
    const other = fixture.platform.sql.saveConnector({ name: "Other", host: "other.clinic.test", database: "Other", username: "reader", password: "synthetic-other" }, fixture.people.admin);
    expect(gate.authorize(other.id, turnOf("sql-bot"))).toMatchObject({ ok: false, reason: expect.stringMatching(/not granted this SQL Server connection/) });
    const denied = fixture.platform.audit.list({ action: "sql.snapshot" });
    expect(denied).toHaveLength(3);
    expect(denied.every(({ outcome }) => outcome === "denied")).toBe(true);
  });

  it("refuses a person the mapping set does not reach, as the platform's own sql_query does", () => {
    const { gate, connector, mapping, fixture, as } = setup();
    const ops = fixture.platform.teams.save({ name: "Operations", members: ["alice@clinic.test"] }, fixture.people.admin);
    fixture.platform.sql.saveMappingSet({ connectorId: connector.id, name: "Delivery", definition: mapping.definition, audience: { everyone: false, teams: [ops.id], people: [] } }, fixture.people.admin, mapping.id);
    fixture.platform.sql.approveMappingSet(mapping.id, fixture.people.admin);
    expect(gate.authorize(connector.id, turnOf("sql-bot", "gen-alice")).ok).toBe(true);
    as(fixture.people.bob);
    expect(gate.authorize(connector.id, turnOf("sql-bot", "gen-bob"))).toMatchObject({ ok: false, reason: expect.stringMatching(/No approved view is available to this person/) });
  });

  it("keeps the version a turn started with: a later publish never widens it", () => {
    const { gate, connector, mapping, fixture } = setup();
    fixture.publish("late-bot", (config) => { config.capabilities.sqlExecution.enabled = false; config.access = EVERYONE; });
    expect(gate.authorize(connector.id, turnOf("late-bot", "gen-1")).ok).toBe(false);
    fixture.publish("late-bot", (config) => {
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
      config.access = EVERYONE;
    });
    expect(gate.authorize(connector.id, turnOf("late-bot", "gen-1")).ok).toBe(false);
    expect(gate.authorize(connector.id, turnOf("late-bot", "gen-2")).ok).toBe(true);
  });

  it("is what data/deps.ts wires: it moves the old connections file at start, then gates loads; a bare data dir refuses all", async () => {
    const fixture = platformFixture();
    writeFileSync(join(fixture.dataDir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections: [
      { name: "clinic", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader", password: "synthetic-old", trustServerCertificate: true, updatedAt: 1 },
    ] }), { mode: 0o600 });
    const lines: string[] = [];
    const sqlServer = sqlServerSourceFor({ dataDir: fixture.dataDir, platform: fixture.platform, turnPrincipal: () => fixture.people.alice, log: (line) => lines.push(line) });
    expect(sqlServer.migration?.migrated).toEqual(["clinic"]);
    expect(lines[1]).toMatch(/still holds the old passwords: delete it/);
    expect(fixture.platform.sql.connectorBySlug("clinic")?.hasCredential).toBe(true);
    await expect(sqlServer.forTurn(turnOf("nobody")).objects("clinic")).rejects.toThrow(/no published configuration/);
    rmSync(fixture.dataDir, { recursive: true, force: true });
  });

  it("lets a granted bot load its approved view, and refuses the bot next to it", async () => {
    const { gate, fixture } = setup();
    const tempRoot = mkdtempSync(join(tmpdir(), "omb-sql-gate-"));
    dirs.push(tempRoot);
    const sqlServer = createSqlServerSource({ registry: fixture.platform.sql, gate, tempRoot });
    const granted = sqlServer.forTurn(turnOf("sql-bot"));
    const objects = await granted.objects("reporting");
    expect(objects).toEqual([{ schema: "dbo", name: "vw_DeliveryDaily", kind: "view" }]);
    const { tables, cleanup } = await granted.snapshot("reporting", objects, {});
    expect(tables[0]).toMatchObject({ rowCount: 1, truncated: false, columns: [{ name: "Day", type: "date" }, { name: "Delivered", type: "int" }, { name: "Failed", type: "int" }] });
    cleanup();
    const sql = fixture.driver.calls.filter(({ sql: text }) => !text.includes("sys.columns")).map(({ sql: text }) => text);
    expect(sql).toEqual(["SELECT TOP (201) [Day], [Delivered], [Failed] FROM (SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] = @rf_dbo_vw_deliverydaily) AS [vw_deliverydaily]"]);
    await expect(sqlServer.forTurn(turnOf("doc-bot")).objects("reporting")).rejects.toBeInstanceOf(SqlServerRefusal);
  });
});
