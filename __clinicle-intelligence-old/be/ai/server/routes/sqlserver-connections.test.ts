import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { ConnectionCheck } from "../../shared/agent-platform.ts";
import { platformFixture, recordingDriver, unscoped } from "../agent-platform/platform.testkit.ts";
import type { SqlDriver } from "../agent-platform/sql-connectors.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createSqlServerConnectionRoutes } from "./sqlserver-connections.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const CLIENT: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

const CHECKS: ConnectionCheck[] = [
  { id: "network", status: "pass", detail: "sql.example.test:1433 accepts connections." },
  { id: "login", status: "pass", detail: "Signed in as app.reader." },
  { id: "tls", status: "warn", detail: "Encrypted, but the server certificate is not verified (Trust any)." },
  { id: "database", status: "pass", detail: "Connected to Reporting." },
  { id: "metadata", status: "pass", detail: "4 views or tables are visible to this login." },
  { id: "read_only", status: "pass", detail: "No database-wide write, DDL or EXECUTE permission. Object-level grants are not checked here." },
  { id: "approved_views", status: "skip", detail: "No approved mapping set names a view on this connection yet." },
  { id: "query", status: "pass", detail: "A read-only query runs." },
];

async function serve(options: { auth?: RequestAuth; migrationFailed?: string[]; misplaced?: (botId: string) => boolean } = {}) {
  const recording = recordingDriver();
  const driver: SqlDriver & { discoverFails?: boolean } = {
    test: recording.test, query: recording.query,
    async validate() { return CHECKS; },
    async discover() {
      if (driver.discoverFails) throw new Error("Login failed for user 'app.reader'.");
      return [
        { name: "dbo.ci_visits", type: "view", columns: [{ name: "visit_id", type: "int" }, { name: "clinic", type: "nvarchar" }] },
        { name: "dbo.patients", type: "table", columns: [{ name: "id", type: "int" }] },
      ];
    },
  };
  const fixture = platformFixture({ sqlDriver: driver, ...(options.misplaced ? { dataRules: { misplaced: options.misplaced } } : {}) });
  const routes = [createSqlServerConnectionRoutes({
    registry: fixture.platform.sql, principalOf: () => fixture.people.admin,
    migration: () => options.migrationFailed ? { migrated: [], skipped: [], failed: options.migrationFailed.map((name) => ({ name, reason: "bad host" })) } : null,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: options.auth ?? ADMIN, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sqlserver-connections`;
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the fields it asserts
    return [response.status, await response.json() as any] as const;
  };
  return { call, fixture, driver };
}

const reporting = { name: "Reporting", server: "sql.example.test", database: "Reporting", user: "app.reader", password: "s3cret-first" };

describe("/api/sqlserver-connections and the clinic data tier (merge E2, the S2/S3 contract)", () => {
  it("creates with a tier, changes it on PUT, keeps it when a PUT leaves it out, and answers it on every connection", async () => {
    const { call, fixture } = await serve();
    const [created, body] = await call("", "POST", { ...reporting, tier: "finance" });
    expect([created, body.connection.tier]).toEqual([201, "finance"]);
    expect(fixture.platform.sql.connectorBySlug("reporting")?.tier).toBe("finance");
    const { password: _password, ...edit } = reporting;
    expect((await call("/reporting", "PUT", { ...edit, maxRows: 400 }))[1].connection).toMatchObject({ tier: "finance", maxRows: 400 });
    expect((await call("/reporting", "PUT", { ...edit, tier: "restricted" }))[1].connection.tier).toBe("restricted");
    await call("", "POST", { ...reporting, name: "weller" });
    expect((await call(""))[1].connections.map(({ name, tier }: { name: string; tier: string }) => [name, tier])).toEqual([["reporting", "restricted"], ["weller", "general"]]);
    expect(await call("/weller", "PUT", { ...edit, name: "weller", tier: "secret" })).toEqual([400, { error: "Choose general, finance or restricted.", field: "tier" }]);
    expect((await call("", "POST", { ...reporting, name: "other", tier: "Finance" }))[0]).toBe(400);
  });

  it("refuses, in the app's words, a tier that would lock a bot published outside a department", async () => {
    const { call, fixture } = await serve({ misplaced: () => true });
    const [, body] = await call("", "POST", reporting);
    const set = fixture.platform.sql.approveMappingSet(fixture.platform.sql.saveMappingSet({ connectorId: body.connection.id, name: "Visits", audience: { everyone: true, teams: [], people: [] },
      definition: { domain: "Clinic", objects: [{ name: "dbo.ci_visits", description: "", columns: [{ name: "visit_id", description: "" }] }], definitions: [], templates: [] } }, fixture.people.admin).id, fixture.people.admin);
    fixture.publish("front", (config) => {
      config.capabilities.sqlKnowledge = { enabled: true, mappingSetIds: [set.id] };
      Object.assign(config.capabilities.sqlExecution, { enabled: true, connectorId: body.connection.id, mappingSetIds: [set.id], allowedObjects: ["dbo.ci_visits"] });
    }, "analytics");
    const { password: _password, ...edit } = reporting;
    expect(await call("/reporting", "PUT", { ...edit, tier: "finance" })).toEqual([409, {
      error: "Finance and restricted data can be given only to a bot in a department, never to a clinic-wide bot or a Chief of Staff.",
      errorKey: "serverError.data.grantNeedsDepartment", code: "data_grant_department", field: "tier",
    }]);
    expect(fixture.platform.sql.connectorBySlug("reporting")?.tier).toBe("general");
  });
});

describe("/api/sqlserver-connections", () => {
  it("is admin-only by the server's default rule and by its own check", async () => {
    expect(requiredScope("GET", "/api/sqlserver-connections")).toBe("admin");
    expect(requiredScope("POST", "/api/sqlserver-connections/x/checks")).toBe("admin");
    const { call } = await serve({ auth: CLIENT });
    expect((await call(""))[0]).toBe(403);
    expect((await call("", "POST", reporting))[0]).toBe(403);
  });

  it("saves into the platform's registry with V1's defaults, the password in the Vault, and never answers with it", async () => {
    const { call, fixture } = await serve();
    expect(await call("")).toEqual([200, { connections: [] }]);
    const [status, body] = await call("", "POST", reporting);
    expect(status).toBe(201);
    expect(body.connection).toEqual({
      id: expect.stringMatching(/^sc_/), name: "reporting", displayName: "reporting", server: "sql.example.test", port: 1433, database: "Reporting",
      user: "app.reader", hasPassword: true, encrypt: true, trustServerCertificate: false, maxRows: 500, timeoutSeconds: 30, disabled: false, tier: "general",
      usedBy: { mappingSets: 0, snapshots: 0, bots: 0 },
    });
    expect(JSON.stringify(body)).not.toContain("s3cret");
    expect(JSON.stringify((await call(""))[1])).not.toContain("s3cret");
    // One list: Settings → Bot Builder sees the same row, and the database holds only the Vault's reference.
    expect(fixture.platform.sql.listConnectors()).toEqual([expect.objectContaining({ id: body.connection.id, slug: "reporting", host: "sql.example.test", username: "app.reader" })]);
    expect([...fixture.secrets.values.values()]).toEqual(["s3cret-first"]);
    expect(JSON.stringify(unscoped(fixture.platform.db).all("SELECT * FROM sql_connectors"))).not.toContain("s3cret");
  });

  it("takes V1's settings: display name, row limit, timeout, encryption and a self-signed certificate, within V1's bounds", async () => {
    const { call } = await serve();
    const [, body] = await call("", "POST", { ...reporting, displayName: "Clinic reporting", maxRows: 5000, timeoutSeconds: 120, encrypt: false, trustServerCertificate: true });
    expect(body.connection).toMatchObject({ name: "reporting", displayName: "Clinic reporting", maxRows: 5000, timeoutSeconds: 120, encrypt: false, trustServerCertificate: true });
    expect(await call("/reporting", "PUT", { ...reporting, maxRows: 5001 })).toEqual([400, { error: "The row limit is a number from 1 to 5000.", field: "maxRows" }]);
    expect(await call("/reporting", "PUT", { ...reporting, timeoutSeconds: 0 })).toEqual([400, { error: "The timeout is 1 to 120 seconds.", field: "timeoutSeconds" }]);
  });

  it("asks for a password for a new connection, refuses a taken name, and keeps the saved password when an edit leaves it empty", async () => {
    const { call, fixture } = await serve();
    const { password: _password, ...withoutPassword } = reporting;
    expect(await call("", "POST", withoutPassword)).toEqual([400, { error: "Enter the password for this login.", field: "password" }]);
    await call("", "POST", reporting);
    expect((await call("", "POST", reporting))[0]).toBe(409);
    const [status, body] = await call("/reporting", "PUT", { ...withoutPassword, port: 14330, password: "" });
    expect(status).toBe(200);
    expect(body.connection).toMatchObject({ port: 14330, hasPassword: true, maxRows: 500 });
    expect([...fixture.secrets.values.values()]).toEqual(["s3cret-first"]);
    await call("/reporting", "PUT", { ...reporting, password: "s3cret-second" });
    expect([...fixture.secrets.values.values()]).toEqual(["s3cret-second"]);
  });

  it("refuses a bad name or a host with a login in it, and adds @server to an Azure login that has an @", async () => {
    const { call } = await serve();
    expect((await call("", "POST", { ...reporting, name: "no spaces" }))[1]).toMatchObject({ field: "name" });
    expect((await call("", "POST", { ...reporting, server: "reader@sql.example.test" }))[1]).toMatchObject({ field: "server" });
    expect((await call("", "POST", { ...reporting, extra: true }))[0]).toBe(400);
    const [, body] = await call("", "POST", { ...reporting, name: "azure", server: "allure.database.windows.net", user: "reader@clinic.example" });
    expect(body.connection.user).toBe("reader@clinic.example@allure");
  });

  it("runs V1's eight checks and reads the schema; a failure is an answer, not an error", async () => {
    const { call, driver } = await serve();
    expect((await call("/reporting/checks", "POST"))[0]).toBe(404);
    await call("", "POST", reporting);
    expect(await call("/reporting/checks", "POST")).toEqual([200, { ok: true, checks: CHECKS }]);
    const [, schema] = await call("/reporting/schema", "POST");
    expect(schema).toEqual({ ok: true, total: 2, views: 1, objects: [
      { name: "dbo.ci_visits", type: "view", columns: [{ name: "visit_id", type: "int" }, { name: "clinic", type: "nvarchar" }] },
      { name: "dbo.patients", type: "table", columns: [{ name: "id", type: "int" }] },
    ] });
    driver.discoverFails = true;
    expect(await call("/reporting/schema", "POST")).toEqual([200, { ok: false, error: "Schema discovery failed: Login failed for user 'app.reader'." }]);
  });

  it("turns a connection off and on; while off it is not tested", async () => {
    const { call, fixture } = await serve();
    await call("", "POST", reporting);
    const [, off] = await call("/reporting/disable", "POST");
    expect(off.connection.disabled).toBe(true);
    expect(fixture.platform.sql.connectorBySlug("reporting")?.disabled).toBe(true);
    expect((await call("/reporting/checks", "POST"))[0]).toBe(409);
    expect((await call("/reporting/enable", "POST"))[1].connection.disabled).toBe(false);
  });

  it("removes a connection nothing uses, refuses one a mapping set uses, and leaves other paths to the next handler", async () => {
    const { call, fixture } = await serve();
    await call("", "POST", reporting);
    expect(await call("/reporting", "DELETE")).toEqual([200, { removed: "reporting" }]);
    expect(await call("/reporting", "DELETE")).toEqual([404, { error: "No connection named reporting." }]);
    expect(fixture.secrets.values.size).toBe(0);

    const { connector } = fixture.sqlSetup();
    const [, listed] = await call("");
    expect(listed.connections).toEqual([expect.objectContaining({ id: connector.id, name: "reporting", displayName: "Reporting", usedBy: { mappingSets: 1, snapshots: 0, bots: 0 } })]);
    const [status, refused] = await call("/reporting", "DELETE");
    expect(status).toBe(409);
    expect(refused.error).toMatch(/Turn it off instead/);
    expect(await call("/reporting/tables")).toEqual([404, { from: "inline routes" }]);
  });

  it("answers a name with a broken % escape as a name nothing has", async () => {
    const { call } = await serve();
    for (const [path, method] of [["/%zz", "DELETE"], ["/%E0%A4%A", "PUT"], ["/50%", "DELETE"], ["/%/checks", "POST"]] as const) {
      expect(await call(path, method, method === "PUT" ? reporting : undefined), path).toEqual([404, { error: "No connection named that." }]);
    }
  });

  it("names connections the old file could not move", async () => {
    const { call } = await serve({ migrationFailed: ["broken"] });
    expect(await call("")).toEqual([200, { connections: [], notMigrated: ["broken"] }]);
  });
});
