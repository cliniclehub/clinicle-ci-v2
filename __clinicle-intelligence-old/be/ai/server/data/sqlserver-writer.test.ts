// Moving the old connections file while the Python app writes agent-platform.db: each password is kept in this server's
// Vault as an entry of its own, bound to the connection under the id this server gives it, and only its reference handed
// to the app with the connection; a connection the app refuses lets its password go again, unless a saved connection
// holds it; and the file is renamed only once every connection moved.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { memorySecrets } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { sqlServerSourceFor } from "./deps.ts";
import { migrateLegacySqlServerConnectionsThrough, SQLSERVER_CONNECTIONS_FILE, SQLSERVER_MIGRATED_SUFFIX, type SqlServerConnectorWrites } from "./sqlserver.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ACTOR: Principal = { workspaceId: "ws_1", kind: "system", id: "system:sqlserver-migration", email: null, admin: true };
const PASSWORDS = ["synthetic-old-password-1", "synthetic-old-password-2", "synthetic-old-password-3"];

function folder(connections: Array<Record<string, unknown>>) {
  const dir = mkdtempSync(join(tmpdir(), "omb-sqlserver-writer-"));
  dirs.push(dir);
  writeFileSync(join(dir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections }), { mode: 0o600 });
  return dir;
}
const connection = (name: string, password: string) => ({ name, server: "sql.clinic.test", database: "Reporting", user: "reader", password });

function writes(refuse: (name: string) => boolean = () => false, ready = true) {
  const secrets = memorySecrets();
  const saved: Array<{ connector: string }> = [];
  const kept: Array<{ connector: string; input: Record<string, unknown> }> = [];
  const through: SqlServerConnectorWrites = {
    keep: (connector, input, password) => { kept.push({ connector, input }); return secrets.save(String(input.name), password); },
    letGo: (ref) => secrets.remove(ref),
    save: async (save) => {
      saved.push(save);
      return refuse(String(save.input.name)) ? { status: 409, error: "Another connection is already named it.", issues: [{ path: "slug", message: "taken" }] } : null;
    },
    ready: async () => ready,
  };
  return { through, secrets, saved, kept };
}

describe("the old connections file, moved through the app", () => {
  it("keeps each password here and hands the app only its reference, then renames the file", async () => {
    const dir = folder([connection("clinic", PASSWORDS[0]!), connection("lab", PASSWORDS[1]!), connection("kept", PASSWORDS[2]!)]);
    const { through, secrets, saved, kept } = writes();
    const registry = { connectorBySlug: (slug: string) => (slug === "kept" ? { id: "sc_kept" } as never : null) };
    const result = await migrateLegacySqlServerConnectionsThrough({ dataDir: dir, registry, writes: through, actor: ACTOR });
    expect(result).toMatchObject({ migrated: ["clinic", "lab"], skipped: ["kept"], failed: [] });
    expect(result!.renamedTo).toBe(join(dir, `${SQLSERVER_CONNECTIONS_FILE}${SQLSERVER_MIGRATED_SUFFIX}`));
    expect(saved).toEqual([
      { connector: expect.stringMatching(/^sc_[\da-f-]{12}$/u), input: { name: "clinic", slug: "clinic", host: "sql.clinic.test", port: 1433, database: "Reporting", username: "reader", encrypt: true, trustServerCertificate: false, maxRows: 500, timeoutMs: 30_000 }, credentialRef: "secret-1", actor: ACTOR },
      expect.objectContaining({ input: expect.objectContaining({ name: "lab" }), credentialRef: "secret-2" }),
    ]);
    // Each entry is kept for the connection and the id the app is then given, a new id each time.
    expect(kept.map(({ connector }) => connector)).toEqual(saved.map(({ connector }) => connector));
    expect(new Set(kept.map(({ connector }) => connector)).size).toBe(2);
    expect(kept[0]!.input).toEqual((saved[0] as unknown as { input: unknown }).input);
    expect([...secrets.values.values()]).toEqual(PASSWORDS.slice(0, 2));
    for (const secret of PASSWORDS) expect(JSON.stringify(saved)).not.toContain(secret);
  });

  it("lets a refused connection's password go, and keeps the file while anything could not move", async () => {
    const dir = folder([connection("clinic", PASSWORDS[0]!), connection("lab", PASSWORDS[1]!)]);
    const { through, secrets } = writes((name) => name === "lab");
    const result = await migrateLegacySqlServerConnectionsThrough({ dataDir: dir, registry: { connectorBySlug: () => null }, writes: through, actor: ACTOR });
    expect(result).toMatchObject({ migrated: ["clinic"], failed: [{ name: "lab", reason: "Another connection is already named it. (slug: taken)" }] });
    expect(result!.renamedTo).toBeUndefined();
    expect(existsSync(join(dir, SQLSERVER_CONNECTIONS_FILE))).toBe(true);
    expect([...secrets.values.values()]).toEqual([PASSWORDS[0]]);
  });

  it("moves nothing while no app is ready, and keeps the file for the next start", async () => {
    const dir = folder([connection("clinic", PASSWORDS[0]!)]);
    const { through, secrets, saved } = writes(() => false, false);
    const result = await migrateLegacySqlServerConnectionsThrough({ dataDir: dir, registry: { connectorBySlug: () => null }, writes: through, actor: ACTOR });
    expect(result).toMatchObject({ migrated: [], failed: [{ name: "clinic" }] });
    expect(saved).toEqual([]);
    expect(secrets.values.size).toBe(0);
    expect(existsSync(join(dir, SQLSERVER_CONNECTIONS_FILE))).toBe(true);
  });

  it("reads the file as the server's own move does: none, or one that is not valid", async () => {
    const empty = mkdtempSync(join(tmpdir(), "omb-sqlserver-writer-"));
    dirs.push(empty);
    expect(await migrateLegacySqlServerConnectionsThrough({ dataDir: empty, registry: { connectorBySlug: () => null }, writes: writes().through, actor: ACTOR })).toBeNull();
    writeFileSync(join(empty, SQLSERVER_CONNECTIONS_FILE), "{ torn");
    expect(await migrateLegacySqlServerConnectionsThrough({ dataDir: empty, registry: { connectorBySlug: () => null }, writes: writes().through, actor: ACTOR }))
      .toEqual({ migrated: [], skipped: [], failed: [{ name: SQLSERVER_CONNECTIONS_FILE, reason: "The file is not a valid SQL Server connections file." }] });
  });

  it("runs once the app is ready, from the server's own source of SQL Server loads, and never as this server's own move", async () => {
    const dir = folder([connection("clinic", PASSWORDS[0]!)]);
    const { through, saved } = writes();
    const lines: string[] = [];
    const saveConnector = () => { throw new Error("this server saves no connection while the app writes the store"); };
    const platform = { writer: "app" as const, workspaceId: "ws_1", sql: { connectorBySlug: () => null, saveConnector }, registry: {}, authorizer: {}, audit: {} } as never;
    const data = sqlServerSourceFor({ dataDir: dir, platform, turnPrincipal: () => ACTOR, log: (line) => lines.push(line), writes: through });
    expect(data.migration).toBeNull();
    await expect.poll(() => data.migration, { timeout: 5_000 }).toMatchObject({ migrated: ["clinic"] });
    expect(saved).toHaveLength(1);
    expect(lines[0]).toMatch(/moved clinic/u);
    const untouched = folder([connection("lab", PASSWORDS[1]!)]);
    expect(sqlServerSourceFor({ dataDir: untouched, platform, turnPrincipal: () => ACTOR }).migration).toBeNull();
    await new Promise((done) => setTimeout(done, 20));
    expect(existsSync(join(untouched, SQLSERVER_CONNECTIONS_FILE))).toBe(true);
  });
});
