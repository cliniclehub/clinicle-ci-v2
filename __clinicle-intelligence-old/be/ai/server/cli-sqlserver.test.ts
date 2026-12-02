import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { ConnectionCheck } from "../shared/agent-platform.ts";
import { createAudit } from "./agent-platform/audit.ts";
import { openPlatformDb, platformDbPath } from "./agent-platform/db.ts";
import { recordingDriver, unscoped } from "./agent-platform/platform.testkit.ts";
import { createSqlConnectors, vaultSecrets, type SqlDriver } from "./agent-platform/sql-connectors.ts";
import type { PasswordIo } from "./cli-password.ts";
import { runSqlServerCli } from "./cli-sqlserver.ts";
import { DataDirLeaseError } from "./data-dir-lease.ts";
import { SQLSERVER_CONNECTIONS_FILE } from "./data/sqlserver.ts";
import { LOGINS_FILE, LOGINS_KEY_FILE, LOGINS_REMOVALS_FILE, TEAM_READER, VaultStore } from "./vault-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const freshDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-sqlcli-")); dirs.push(dir); return dir; };

function io(piped = "synthetic-test-password") {
  const out: string[] = [];
  const err: string[] = [];
  const value: PasswordIo = { log: (line) => out.push(line), error: (line) => err.push(line), interactive: false, ask: async () => "", secret: async () => "", piped: async () => piped };
  return { value, out, err };
}

/** What the server would read: the registry in agent-platform.db, with the Vault behind it. */
function registryIn(dataDir: string) {
  const platform = openPlatformDb(platformDbPath(dataDir));
  const registry = createSqlConnectors({ platform, audit: createAudit(platform), secrets: vaultSecrets(new VaultStore({ dataDir })), driver: recordingDriver(), teams: () => [] });
  return { platform, registry };
}

const serverRunning = () => { throw new DataDirLeaseError("Clinicle Intelligence is already running with this data directory."); };

describe("openmausbot sqlserver", () => {
  it("saves into the same registry as Settings → Databases, the password in the Vault from stdin, never from an argument", async () => {
    const dataDir = freshDir();
    const term = io();
    expect(await runSqlServerCli(["add", "allure", "--server", "demo.database.windows.net", "--database", "Demo", "--user", "reader@example.test", "--max-rows", "800", "--timeout", "45"], { dataDir, io: term.value })).toBe(0);
    expect(term.out.join("\n")).not.toContain("synthetic-test-password");

    const { platform, registry } = registryIn(dataDir);
    // Azure SQL reads user@domain as user@server, so the server name is added.
    expect(registry.connectorBySlug("allure")).toMatchObject({ name: "allure", username: "reader@example.test@demo", database: "Demo", hasCredential: true, encrypt: true, maxRows: 800, timeoutMs: 45_000 });
    const ref = unscoped(platform).get<{ credential_ref: string }>("SELECT credential_ref FROM sql_connectors WHERE slug = 'allure'")!.credential_ref;
    expect(new VaultStore({ dataDir }).secret(ref)?.value).toBe("synthetic-test-password");
    platform.close();
    for (const name of readdirSync(dataDir)) expect(readFileSync(join(dataDir, name)).includes(Buffer.from("synthetic-test-password")), name).toBe(false);

    const listed = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: listed.value })).toBe(0);
    expect(listed.out.join("\n")).toContain("allure");
    expect(listed.out.join("\n")).not.toContain("synthetic-test-password");

    const refused = io();
    expect(await runSqlServerCli(["add", "other", "--server", "s", "--database", "d", "--user", "u", "--password", "x"], { dataDir, io: refused.value })).toBe(2);
    expect(refused.err.join("\n")).toContain("never an argument");

    const off = io();
    expect(await runSqlServerCli(["off", "allure"], { dataDir, io: off.value })).toBe(0);
    expect(registryIn(dataDir).registry.connectorBySlug("allure")?.disabled).toBe(true);

    const removed = io();
    expect(await runSqlServerCli(["remove", "allure"], { dataDir, io: removed.value })).toBe(0);
    expect(registryIn(dataDir).registry.listConnectors()).toEqual([]);
  });

  it("keeps the saved password when an edit sends none, and refuses a new connection without one", async () => {
    const dataDir = freshDir();
    await runSqlServerCli(["add", "clinic", "--server", "127.0.0.1", "--port", "51433", "--database", "ClinicDemo", "--user", "clinic_reader", "--trust-server-certificate"], { dataDir, io: io().value });
    expect(await runSqlServerCli(["add", "clinic", "--server", "127.0.0.1", "--port", "51434", "--database", "ClinicDemo", "--user", "clinic_reader"], { dataDir, io: io("").value })).toBe(0);
    const { platform, registry } = registryIn(dataDir);
    expect(registry.connectorBySlug("clinic")).toMatchObject({ port: 51434, hasCredential: true, trustServerCertificate: false });
    platform.close();
    const empty = io("");
    expect(await runSqlServerCli(["add", "fresh", "--server", "s", "--database", "d", "--user", "u"], { dataDir, io: empty.value })).toBe(2);
    expect(empty.err.join("\n")).toContain("the password is empty");
  });

  it("changes nothing while the server holds the data folder, but still lists", async () => {
    const dataDir = freshDir();
    await runSqlServerCli(["add", "clinic", "--server", "127.0.0.1", "--database", "ClinicDemo", "--user", "clinic_reader"], { dataDir, io: io().value });
    const busy = io();
    expect(await runSqlServerCli(["remove", "clinic"], { dataDir, io: busy.value, lease: serverRunning })).toBe(1);
    expect(busy.err.join("\n")).toMatch(/server is running .* Settings → Databases/);
    const listed = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: listed.value, lease: serverRunning })).toBe(0);
    expect(listed.out.join("\n")).toContain("clinic");
  });

  it("writes nothing while the server holds the data folder: test refuses before any sign-in, list only reads", async () => {
    const dataDir = freshDir();
    await runSqlServerCli(["add", "clinic", "--server", "127.0.0.1", "--database", "ClinicDemo", "--user", "clinic_reader"], { dataDir, io: io().value });
    // As a store an older server left: opening it for writing would add the column back and name the connection.
    const older = openPlatformDb(platformDbPath(dataDir));
    older.db.exec("DROP INDEX sql_connectors_slug; UPDATE sql_connectors SET slug = NULL; DROP INDEX audit_events_at");
    older.close();
    const rows = () => {
      const db = new DatabaseSync(platformDbPath(dataDir), { readOnly: true });
      try {
        return {
          schema: db.prepare("SELECT name FROM sqlite_master ORDER BY name").all(), connectors: db.prepare("SELECT * FROM sql_connectors").all(),
          audit: db.prepare("SELECT * FROM audit_events").all(),
        };
      } finally { db.close(); }
    };
    const before = rows();
    const signedIn: string[] = [];
    const driver: SqlDriver = { ...recordingDriver(), validate: async () => { signedIn.push("validate"); return []; }, discover: async () => { signedIn.push("discover"); return []; } };
    const tested = io();
    expect(await runSqlServerCli(["test", "clinic"], { dataDir, io: tested.value, driver, lease: serverRunning })).toBe(1);
    expect(tested.err.join("\n")).toMatch(/server is running .* Settings → Databases/);
    const listed = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: listed.value, lease: serverRunning })).toBe(0);
    expect(listed.out.join("\n")).toMatch(/^clinic\s+clinic_reader @ 127\.0\.0\.1:1433/);
    expect(signedIn).toEqual([]);
    expect(rows()).toEqual(before);
  });

  it("writes no Vault file while the server holds the data folder, even one with a removal still to be made", async () => {
    const dataDir = freshDir();
    const add = ["add", "clinic", "--server", "127.0.0.1", "--database", "ClinicDemo", "--user", "clinic_reader"];
    expect(await runSqlServerCli(add, { dataDir, io: io().value })).toBe(0);
    const other = new VaultStore({ dataDir }).saveSecret({ name: "other", value: "synthetic-other-9", source: "settings", bots: "all" });
    // What the server keeps when a removal came while the key file was refused.
    writeFileSync(join(dataDir, LOGINS_REMOVALS_FILE), `${JSON.stringify([{ secret: other.id }])}\n`, { mode: 0o600 });
    const files = () => [LOGINS_FILE, LOGINS_KEY_FILE, LOGINS_REMOVALS_FILE].map((name) => readFileSync(join(dataDir, name)).toString("base64"));
    const before = files();

    const listed = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: listed.value, lease: serverRunning })).toBe(0);
    expect(listed.out.join("\n")).toMatch(/^clinic\s+clinic_reader @ 127\.0\.0\.1:1433/);
    expect(listed.out.join("\n")).not.toContain("no password");
    expect(files()).toEqual(before);

    // A Vault opened to read only answers as the server will once it has made the removal, and refuses every save.
    const reader = new VaultStore({ dataDir, readOnly: true });
    expect(reader.secret(other.id)).toBeNull();
    expect(() => reader.saveSecret({ name: "new", value: "synthetic-new-9", source: "settings", bots: "all" })).toThrow(/read only/u);
    expect(() => reader.removeSecret(reader.listSecrets(TEAM_READER)[0]!.id)).toThrow(/read only/u);
    expect(files()).toEqual(before);
  });

  it("makes no store under a held data folder", async () => {
    const dataDir = freshDir();
    const term = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: term.value, lease: serverRunning })).toBe(1);
    expect(term.err.join("\n")).toContain("server is running");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it("tests a connection with the eight checks, then reads the schema", async () => {
    const dataDir = freshDir();
    await runSqlServerCli(["add", "allure", "--server", "s.example.test", "--database", "d", "--user", "u"], { dataDir, io: io().value });
    const checks: ConnectionCheck[] = [{ id: "network", status: "pass", detail: "s.example.test:1433 accepts connections." }, { id: "read_only", status: "pass", detail: "No database-wide write." }];
    const driver: SqlDriver = {
      ...recordingDriver(), validate: async () => checks,
      discover: async () => [{ name: "dbo.ci_visits", type: "view", columns: [{ name: "visit_id", type: "int" }] }, { name: "dbo.stg_ci_visits", type: "table", columns: [] }],
    };
    const term = io();
    expect(await runSqlServerCli(["test", "allure"], { dataDir, io: term.value, driver })).toBe(0);
    expect(term.out).toEqual([
      "  pass  network        s.example.test:1433 accepts connections.",
      "  pass  read_only      No database-wide write.",
      "connected to allure: 2 readable tables and views, 1 views",
      "  view  dbo.ci_visits (1 columns)",
      "  table dbo.stg_ci_visits (0 columns)",
    ]);
    const failing = io();
    expect(await runSqlServerCli(["test", "allure"], { dataDir, io: failing.value, driver: { ...driver, validate: async () => [{ id: "login", status: "fail", detail: "Login failed." }] } })).toBe(1);
    expect(failing.err).toEqual(["allure did not pass every check"]);
  });

  it("moves the old connections file into the registry when it runs with the data folder to itself", async () => {
    const dataDir = freshDir();
    writeFileSync(join(dataDir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections: [
      { name: "clinic", server: "127.0.0.1", port: 51433, database: "ClinicDemo", user: "clinic_reader", password: "synthetic-old", trustServerCertificate: true, updatedAt: 1 },
    ] }), { mode: 0o600 });
    const term = io();
    expect(await runSqlServerCli(["list"], { dataDir, io: term.value })).toBe(0);
    expect(term.out[0]).toBe("moved clinic from the old connections file; passwords are in the Vault now");
    expect(term.out[1]).toMatch(/^clinic\s+clinic_reader @ 127\.0\.0\.1:51433 \/ ClinicDemo {2}500 rows, 30 s$/);
    expect(existsSync(join(dataDir, `${SQLSERVER_CONNECTIONS_FILE}.migrated`))).toBe(true);
  });
});
