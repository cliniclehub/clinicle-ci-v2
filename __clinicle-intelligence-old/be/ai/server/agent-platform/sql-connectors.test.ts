// What this port adds to V1's connector registry: the name agents use, removal of an unused connection, the Azure
// login rule at sign-in, and the Vault handoff. V1's own behaviour is covered by platform.test.ts.
import { describe, expect, it } from "vitest";

import { defaultCapabilityConfig } from "../../shared/agent-platform.ts";
import { openPlatformDb } from "./db.ts";
import { createAudit } from "./audit.ts";
import { memorySecrets, platformFixture, recordingDriver, unscoped } from "./platform.testkit.ts";
import { PlatformError } from "./principal.ts";
import { connectorSlug, createSqlConnectors } from "./sql-connectors.ts";

const input = (name: string, extra: Record<string, unknown> = {}) => ({ name, host: "sql.clinic.test", database: "Reporting", username: "reader", password: "synthetic-pass", ...extra });

describe("connector names agents use", () => {
  it("derives a free name from the display name, or takes one given, and keeps it through V1's edits", () => {
    const { platform, people } = platformFixture();
    const first = platform.sql.saveConnector(input("Clinic Reporting"), people.admin);
    const second = platform.sql.saveConnector(input("Clinic Reporting"), people.admin);
    const arabic = platform.sql.saveConnector(input("تقارير العيادة"), people.admin);
    const given = platform.sql.saveConnector(input("Demo", { slug: "Clinic" }), people.admin);
    expect([first.slug, second.slug, arabic.slug, given.slug]).toEqual(["clinic-reporting", "clinic-reporting-2", "sql", "clinic"]);
    expect(() => platform.sql.saveConnector(input("Again", { slug: "clinic" }), people.admin)).toThrow(/already named clinic/);
    // V1's Bot Builder sends no slug: a rename of the display name keeps the name agents use.
    const { password: _password, ...v1 } = input("Renamed in Bot Builder");
    expect(platform.sql.saveConnector(v1, people.admin, given.id)).toMatchObject({ name: "Renamed in Bot Builder", slug: "clinic", hasCredential: true });
    expect(platform.sql.connectorBySlug("CLINIC")?.id).toBe(given.id);
    expect(platform.sql.connectorBySlug("nope")).toBeNull();
    expect(connectorSlug("  --Weird__Name!! 2026 ")).toBe("weird__name-2026");
  });

  it("gives V1 rows saved before the name existed one, once", () => {
    const db = openPlatformDb(":memory:", { workspaceId: "ws_test" });
    unscoped(db).run(`INSERT INTO sql_connectors (id, workspace_id, name, host, port, database_name, username, credential_ref, encrypt, trust_server_certificate, max_rows, timeout_ms,
      created_by, created_at, updated_at) VALUES ('sc_old', 'ws_test', 'Reporting', 'h', 1433, 'd', 'u', NULL, 1, 0, 500, 30000, 'admin', 1, 1)`);
    const registry = createSqlConnectors({ platform: db, audit: createAudit(db), secrets: memorySecrets(), driver: recordingDriver(), teams: () => [] });
    expect(registry.connector("sc_old")?.slug).toBe("reporting");
    expect(unscoped(db).get<{ slug: string }>("SELECT slug FROM sql_connectors WHERE id = 'sc_old'")?.slug).toBe("reporting");
    createSqlConnectors({ platform: db, audit: createAudit(db), secrets: memorySecrets(), driver: recordingDriver(), teams: () => [] });
    expect(registry.listConnectors().map(({ slug }) => slug)).toEqual(["reporting"]);
  });
});

describe("removing a connection", () => {
  it("removes one nothing uses, with its Vault secret", () => {
    const { platform, people, secrets } = platformFixture();
    const connector = platform.sql.saveConnector(input("Spare"), people.admin);
    expect(secrets.values.size).toBe(1);
    platform.sql.removeConnector(connector.id, people.admin);
    expect(platform.sql.connector(connector.id)).toBeNull();
    expect(secrets.values.size).toBe(0);
    expect(platform.audit.list({ action: "sql.connector.remove" })).toHaveLength(1);
  });

  it("refuses one a mapping set or a bot uses, and says to turn it off instead", () => {
    const fixture = platformFixture();
    const { connector, mapping } = fixture.sqlSetup();
    let refusal: unknown;
    try { fixture.platform.sql.removeConnector(connector.id, fixture.people.admin); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(PlatformError);
    expect((refusal as PlatformError).status).toBe(409);
    expect((refusal as PlatformError).message).toBe("This connection is used by 1 mapping set, so it can't be removed. Turn it off instead: no agent can use it then.");

    const spare = fixture.platform.sql.saveConnector(input("Spare"), fixture.people.admin);
    fixture.addBot("bot-1");
    fixture.platform.registry.saveDraft("bot-1", draftWith(spare.id, mapping.id), fixture.people.admin);
    expect(fixture.platform.sql.connectorUsage(spare.id)).toEqual({ mappingSets: 0, snapshots: 0, bots: ["bot-1"] });
    expect(() => fixture.platform.sql.removeConnector(spare.id, fixture.people.admin)).toThrow(/used by 1 bot/);
    fixture.platform.sql.setConnectorDisabled(spare.id, true, fixture.people.admin);
    expect(fixture.platform.sql.connector(spare.id)?.disabled).toBe(true);
  });
});

describe("signing in", () => {
  it("adds @server to an Azure SQL login saved without it, and never returns the password", async () => {
    const { platform, people, driver } = platformFixture();
    const azure = platform.sql.saveConnector(input("Allure", { host: "allure.database.windows.net", username: "reader@clinic.example" }), people.admin);
    await platform.sql.test(azure.id, people.admin);
    await platform.sql.readTrusted(azure.id, "SELECT 1", {}, { maxRows: 1, timeoutMs: 1000 });
    expect(driver.calls[0]!.connection.username).toBe("reader@clinic.example@allure");
    expect(platform.sql.connector(azure.id)?.username).toBe("reader@clinic.example");
    expect(JSON.stringify(platform.sql.listConnectors())).not.toContain("synthetic-pass");
  });
});

function draftWith(connectorId: string, mappingSetId: string) {
  const config = defaultCapabilityConfig("custom");
  Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId, mappingSetIds: [mappingSetId], allowedObjects: ["dbo.vw_DeliveryDaily"] });
  return config;
}
