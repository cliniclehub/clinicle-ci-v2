// The host socket's lazy body and agent platform questions: each bound to the request (or tick) in flight, its group,
// its method and path, and its caller; answered only while the app writes the platform's store; capped; and never an
// answer holding a SQL Server password, a signing secret or any other Vault value.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { unscoped } from "../agent-platform/platform.testkit.ts";
import { OWNER, platformWorld, sessionOf, SIGNING_SECRET, SQL_PASSWORD, type PlatformWorld } from "../host/agent-platform-world.testkit.ts";
import {
  activeGroups, KNOWLEDGE_READ_GROUP, PLATFORM_READ_GROUP, PLATFORM_TICK_GROUP, PLATFORM_WRITE_GROUP, platformActionTarget, platformAskTarget,
  platformConnectorTarget, platformSecretTarget, platformWriterOf, PYTHON_ROUTE_GROUPS,
} from "./groups.ts";
import { HOST_HEADER, PLATFORM_CHECKS_MAX, PLATFORM_SQL_RUNS_MAX, signHostRequest, startPythonHost, type HostHandlers, type InflightRequest, type PythonHost } from "./host.ts";
import type { LazyBodyAnswer } from "./forward.ts";

let world: PlatformWorld | null = null;
const open: PythonHost[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  await world?.close();
  world = null;
});

const ALICE = sessionOf("alice@clinic.test");
const PREFIX = "/api/agent-platform";
const COMPILED = { sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily", parameters: {} };

function post(socketPath: string, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; body: unknown; raw: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => { const raw = Buffer.concat(chunks).toString("utf8"); resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw), raw }); });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const refusing: HostHandlers = {
  visibility: () => { throw new Error("not asked"); }, scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }),
  traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }), knowledge: () => { throw new Error("not asked"); },
};

/** The host socket over the world's "app"-mode host; `told` is the writer the socket was told. */
async function subject(told: "app" | "here" = "app", sources = () => world!.app.hostSources) {
  world ??= await platformWorld();
  const key = randomBytes(32);
  const inflight = new Map<string, InflightRequest>();
  const host = await startPythonHost({ socketPath: join(world.dataDir, `host-${open.length}.sock`), key: () => key, inflight, handlers: { ...refusing, platformWrites: sources }, platformWriter: told });
  open.push(host);
  const answers: string[] = [];
  let next = 0;
  /** A request in flight, and a function asking questions about it. */
  const inFlight = (entry: Partial<InflightRequest> & { path: string }) => {
    const rid = `rid-${next++}`;
    inflight.set(rid, { auth: OWNER, method: "POST", group: PLATFORM_WRITE_GROUP, ...entry });
    const ask = async (path: string, question: unknown) => {
      const body = JSON.stringify(question);
      const header = signHostRequest(key, { rid, nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path, body: Buffer.from(body) });
      const answer = await post(host.socketPath, path, body, { [HOST_HEADER]: header });
      answers.push(answer.raw);
      return answer;
    };
    // As forward.ts ends a request: out of flight, then its end hook.
    const done = () => { const entry = inflight.get(rid); inflight.delete(rid); entry?.onEnd?.(); };
    return { rid, ask, done };
  };
  return { inFlight, answers, world: world! };
}

const tick = (kind: string) => ({ path: `/internal/platform-tick/${kind}`, group: PLATFORM_TICK_GROUP });

describe("the platform's route targets", () => {
  it("name what each route runs, checks, approves and keeps, and nothing else", () => {
    expect(platformAskTarget("POST", `${PREFIX}/analytics/ask`)).toEqual({ ask: "analytics" });
    expect(platformAskTarget("POST", `${PREFIX}/semantic/runs/sr_1/resume`)).toEqual({ ask: "resume", run: "sr_1" });
    for (const [method, path] of [["GET", `${PREFIX}/analytics/ask`], ["POST", `${PREFIX}/analytics/ask/x`], ["POST", `${PREFIX}/semantic/runs/a.b/resume`], ["POST", "/api/agent-platformx/analytics/ask"]]) {
      expect(platformAskTarget(method!, path!), path).toBeNull();
    }
    expect(platformConnectorTarget("POST", `${PREFIX}/sql/connectors/sc_1/test`)).toEqual({ connector: "sc_1", ops: ["test"] });
    expect(platformConnectorTarget("POST", `${PREFIX}/sql/connectors/sc_1/snapshots`)).toEqual({ connector: "sc_1", ops: ["discover"] });
    expect(platformConnectorTarget("POST", `${PREFIX}/sql/connectors/sc_1/check`)).toEqual({ connector: "sc_1", ops: ["validate"] });
    expect(platformConnectorTarget("POST", `${PREFIX}/semantic/revalidate/sc_1`)).toEqual({ connector: "sc_1", ops: ["discover"] });
    expect(platformConnectorTarget("POST", "/api/sqlserver-connections/Reporting/checks")).toEqual({ connectorSlug: "reporting", ops: ["validate"] });
    expect(platformConnectorTarget("POST", "/api/sqlserver-connections/reporting/schema")).toEqual({ connectorSlug: "reporting", ops: ["discover"] });
    for (const path of [`${PREFIX}/sql/connectors/sc_1/disable`, "/api/sqlserver-connections/%E0/checks", "/api/sqlserver-connections/reporting/enable"]) {
      expect(platformConnectorTarget("POST", path), path).toBeNull();
    }
    expect(platformConnectorTarget("GET", `${PREFIX}/sql/connectors/sc_1/test`)).toBeNull();
    expect(platformActionTarget("POST", `${PREFIX}/actions/act_1/approve`)).toEqual({ action: "act_1" });
    expect(platformActionTarget("POST", `${PREFIX}/actions/act_1/reject`)).toBeNull();
    expect(platformSecretTarget("POST", `${PREFIX}/sql/connectors`)).toEqual({ form: "connector", fields: ["password"] });
    expect(platformSecretTarget("PUT", `${PREFIX}/sql/connectors/sc_1`)).toEqual({ form: "connector", fields: ["password"], owner: { connector: "sc_1" }, replaces: { connector: "sc_1" } });
    expect(platformSecretTarget("POST", `${PREFIX}/tools`)).toEqual({ form: "tool", fields: ["signingSecret"] });
    expect(platformSecretTarget("PUT", `${PREFIX}/tools/tool_1`)).toEqual({ form: "tool", fields: ["signingSecret"], owner: { tool: "tool_1" } });
    expect(platformSecretTarget("POST", "/api/sqlserver-connections")).toEqual({ form: "database", fields: ["password"] });
    expect(platformSecretTarget("PUT", "/api/sqlserver-connections/Reporting")).toEqual({ form: "database", fields: ["password"], owner: { connectorSlug: "reporting" }, replaces: { connectorSlug: "reporting" } });
    expect(platformSecretTarget("DELETE", "/api/sqlserver-connections/reporting")).toEqual({ form: "database", fields: [], owner: { connectorSlug: "reporting" }, replaces: { connectorSlug: "reporting" } });
    for (const [method, path] of [["DELETE", `${PREFIX}/sql/connectors/sc_1`], ["PUT", `${PREFIX}/teams/t_1`], ["POST", "/api/sqlserver-connections/reporting/checks"], ["GET", `${PREFIX}/tools`]]) {
      expect(platformSecretTarget(method!, path!), path).toBeNull();
    }
  });

  it("add no write or tick route group: OMB_PYTHON_ROUTES turns neither on, and with the reads on this server stays the writer", () => {
    const { groups, unknown } = activeGroups([PLATFORM_READ_GROUP, PLATFORM_WRITE_GROUP, PLATFORM_TICK_GROUP]);
    // The read group is Slice 5d's.
    expect(groups.map(({ name }) => name)).toEqual(["python-health", PLATFORM_READ_GROUP]);
    expect(unknown).toEqual([PLATFORM_WRITE_GROUP, PLATFORM_TICK_GROUP]);
    expect(PYTHON_ROUTE_GROUPS.filter(({ name }) => name.startsWith("platform")).map(({ name }) => name)).toEqual([PLATFORM_READ_GROUP]);
    expect(PYTHON_ROUTE_GROUPS.some(({ body, restamp, held }) => body === "lazy" || restamp || held)).toBe(false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of [`${PREFIX}/teams`, `${PREFIX}/analytics/ask`, `${PREFIX}/access-map`, "/api/sqlserver-connections"]) {
        expect(PYTHON_ROUTE_GROUPS.some((group) => group.matches(method, path)), `${method} ${path}`).toBe(false);
      }
    }
    expect(platformWriterOf(groups)).toBe("here");
    expect(platformWriterOf([{ name: PLATFORM_WRITE_GROUP }])).toBe("here");
    expect(platformWriterOf([{ name: PLATFORM_READ_GROUP }, { name: PLATFORM_WRITE_GROUP }])).toBe("app");
  });
});

describe("the lazy body question", () => {
  it("reads the body once, for a request whose group's body is lazy, and asks nothing of it", async () => {
    const { inFlight } = await subject();
    let reads = 0;
    const readBody = async (): Promise<LazyBodyAnswer> => { reads += 1; return { body: { name: "Reporting", password: "•".repeat(11) } }; };
    const lazy = inFlight({ path: `${PREFIX}/sql/connectors`, readBody, held: { password: SQL_PASSWORD } });
    expect((await lazy.ask("/v1/body", { more: true })).status).toBe(400);
    expect(await lazy.ask("/v1/body", {})).toMatchObject({ status: 200, body: { body: { name: "Reporting", password: "•••••••••••" } } });
    expect(await lazy.ask("/v1/body", {})).toMatchObject({ status: 409 });
    expect(reads).toBe(1);
    // A request of any other group, or one whose body was read before forwarding, has none to give.
    for (const entry of [{ path: "/api/bots/b-1/knowledge", group: KNOWLEDGE_READ_GROUP, method: "GET" }, { path: `${PREFIX}/teams`, group: PLATFORM_WRITE_GROUP }]) {
      expect((await inFlight(entry).ask("/v1/body", {})).status, entry.path).toBe(403);
    }
  });
});

describe("the platform questions", () => {
  it("are answered only while the app writes the store, for the platform's write requests and ticks", async () => {
    const told = await subject("here");
    const ask = `${PREFIX}/analytics/ask`;
    expect(await told.inFlight({ path: ask }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).toMatchObject({ status: 403, body: { error: "host: the app is not this server's agent platform writer" } });
    const here = createHereSources();
    const second = await subject("app", () => here);
    expect((await second.inFlight({ path: ask }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).status).toBe(403);
    const answered = await subject();
    for (const group of [PLATFORM_READ_GROUP, KNOWLEDGE_READ_GROUP, "records"]) {
      expect(await answered.inFlight({ path: ask, group }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED }), group).toMatchObject({ status: 403, body: { error: "host: not an agent platform write" } });
    }
    expect(world!.driver.calls).toEqual([]);
  });

  it("run a governed query only for the analytics routes' compiled plans and a work tick's leased step, so many times", async () => {
    const { inFlight } = await subject();
    const request = inFlight({ path: `${PREFIX}/analytics/ask`, auth: ALICE });
    expect(await request.ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED, trace: "sr_1" })).toMatchObject({ status: 200, body: { outcome: "allowed" } });
    for (const odd of [{ bot: "sql-bot", sql: COMPILED.sql }, { bot: "sql-bot", templateId: "daily", parameters: { from: "2026-01-01" } }, { bot: "sql-bot", compiled: { ...COMPILED, more: 1 } },
      { bot: "sql-bot", compiled: { sql: COMPILED.sql, parameters: { p: true } } }, { bot: "../x", compiled: COMPILED }, { run: "run_1", step: "q" }]) {
      expect((await request.ask("/v1/platform-sql-run", odd)).status, JSON.stringify(odd)).toBe(400);
    }
    for (const path of [`${PREFIX}/bots/sql-bot/publish`, `${PREFIX}/sql/connectors/sc_1/test`, `${PREFIX}/me/memory`]) {
      expect((await inFlight({ path }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).status, path).toBe(403);
    }
    const runId = world!.leasedSqlStep(world!.here.people.alice);
    expect(await inFlight(tick("work")).ask("/v1/platform-sql-run", { run: runId, step: "q" })).toMatchObject({ status: 200, body: { outcome: "allowed" } });
    expect((await inFlight(tick("work")).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).status).toBe(400);
    for (const kind of ["semantic", "memory-sweep", "audit-prune"]) expect((await inFlight(tick(kind)).ask("/v1/platform-sql-run", { run: runId, step: "q" })).status, kind).toBe(403);
    const many = inFlight({ path: `${PREFIX}/semantic/runs/sr_1/resume`, auth: ALICE });
    for (let index = 0; index < PLATFORM_SQL_RUNS_MAX; index++) expect((await many.ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).status).toBe(200);
    expect(await many.ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED })).toMatchObject({ status: 403, body: { error: "host: this request ran enough queries already" } });
  });

  it("check only the connection the path names, with the check the route makes", async () => {
    const { inFlight } = await subject();
    const id = world!.connector.id;
    const testing = inFlight({ path: `${PREFIX}/sql/connectors/${id}/test` });
    expect((await testing.ask("/v1/platform-sql-connector", { op: "discover", connector: id })).status).toBe(403);
    expect((await testing.ask("/v1/platform-sql-connector", { op: "test", connector: "sc_other" })).status).toBe(403);
    expect((await testing.ask("/v1/platform-sql-connector", { op: "test", connectorSlug: "reporting" })).status).toBe(403);
    expect((await testing.ask("/v1/platform-sql-connector", { op: "test", connector: id, more: 1 })).status).toBe(403);
    expect(await testing.ask("/v1/platform-sql-connector", { op: "test", connector: id })).toMatchObject({ status: 200, body: { ok: true, value: { serverVersion: "16.0 (fake)" } } });
    const named = inFlight({ path: "/api/sqlserver-connections/reporting/schema" });
    expect(await named.ask("/v1/platform-sql-connector", { op: "discover", connectorSlug: "reporting" })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await inFlight({ path: "/api/sqlserver-connections/reporting/schema", auth: ALICE }).ask("/v1/platform-sql-connector", { op: "discover", connectorSlug: "reporting" }))
      .toMatchObject({ status: 403, body: { error: "host: only an administrator checks a SQL connection" } });
    for (let index = 1; index < PLATFORM_CHECKS_MAX; index++) await named.ask("/v1/platform-sql-connector", { op: "discover", connectorSlug: "reporting" });
    expect((await named.ask("/v1/platform-sql-connector", { op: "discover", connectorSlug: "reporting" })).status).toBe(403);
    expect((await inFlight(tick("work")).ask("/v1/platform-sql-connector", { op: "test", connector: id })).status).toBe(403);
  });

  it("call only the webhook of the action the path approves, once, or one a work tick executes", async () => {
    const { inFlight } = await subject();
    const action = world!.executingAction(world!.here.people.alice, world!.here.people.alice);
    const other = world!.executingAction(world!.here.people.alice, world!.here.people.alice);
    const unseen = world!.executingAction(world!.here.people.alice, world!.here.people.alice, false);
    // The approval of the action the path approves, by the person asking, recorded once (M2).
    const deciding = inFlight({ path: `${PREFIX}/actions/${unseen}/approve`, auth: ALICE });
    expect((await inFlight(tick("work")).ask("/v1/platform-action-webhook", { action: unseen })).status).toBe(403);
    expect((await deciding.ask("/v1/platform-action-approval", { action: other })).status).toBe(403);
    expect((await inFlight({ path: `${PREFIX}/actions/${unseen}/approve`, auth: sessionOf("bob@clinic.test") }).ask("/v1/platform-action-approval", { action: unseen })).status).toBe(403);
    expect((await inFlight(tick("work")).ask("/v1/platform-action-approval", { action: unseen })).status).toBe(403);
    expect(await deciding.ask("/v1/platform-action-approval", { action: unseen })).toMatchObject({ status: 200, body: {} });
    expect((await deciding.ask("/v1/platform-action-approval", { action: unseen })).status).toBe(403);
    expect(await inFlight(tick("work")).ask("/v1/platform-action-webhook", { action: unseen })).toMatchObject({ status: 200, body: { status: 200 } });
    world!.hooks.splice(0);
    const approving = inFlight({ path: `${PREFIX}/actions/${action}/approve`, auth: ALICE });
    expect((await approving.ask("/v1/platform-action-webhook", { action: other })).status).toBe(403);
    expect(await approving.ask("/v1/platform-action-webhook", { action })).toMatchObject({ status: 200, body: { status: 200 } });
    expect((await approving.ask("/v1/platform-action-webhook", { action })).status).toBe(403);
    expect((await inFlight({ path: `${PREFIX}/actions/${other}/approve`, auth: sessionOf("bob@clinic.test") }).ask("/v1/platform-action-webhook", { action: other })).status).toBe(403);
    expect((await inFlight(tick("semantic")).ask("/v1/platform-action-webhook", { action: other })).status).toBe(403);
    expect(await inFlight(tick("start")).ask("/v1/platform-action-webhook", { action: other })).toMatchObject({ status: 200, body: { status: 200 } });
    expect(world!.hooks).toHaveLength(2);
  });

  it("keep a secret only from the request's own body, bound to it, and remove only the one its connection holds, as the routes do", async () => {
    const { inFlight } = await subject();
    const vault = world!.vault.secrets;
    const body = { name: "New", host: "sql.clinic.test", database: "Reporting", username: "reader" };
    const creating = inFlight({ path: `${PREFIX}/sql/connectors`, held: { password: "Another-Synthetic-pass", signingSecret: SIGNING_SECRET }, shown: { ...body, password: "•" } });
    expect((await creating.ask("/v1/platform-secret", { keep: "signingSecret", owner: "sc_new" })).status).toBe(403);
    // This server names the entry; a creation names only the id of what it creates.
    expect((await creating.ask("/v1/platform-secret", { keep: "password", name: "SQL Server: Reporting (sc_live)" })).status).toBe(400);
    expect((await creating.ask("/v1/platform-secret", { keep: "password" })).status).toBe(400);
    expect((await creating.ask("/v1/platform-secret", { keep: "password", owner: "not an id" })).status).toBe(400);
    const kept = await creating.ask("/v1/platform-secret", { keep: "password", owner: "sc_new" });
    expect(kept.status).toBe(200);
    const ref = (kept.body as { ref: string }).ref;
    expect(vault.read(ref)).toBe("Another-Synthetic-pass");
    expect(world!.app.ledger!.boundTo(ref)).toMatchObject({ owner: "sc_new", host: "sql.clinic.test" });
    expect((await creating.ask("/v1/platform-secret", { keep: "password", owner: "sc_new" })).status).toBe(403);
    expect((await creating.ask("/v1/platform-secret", { remove: ref })).status).toBe(403);
    expect((await creating.ask("/v1/platform-secret", { rebind: "password" })).status).toBe(403);
    expect((await inFlight({ path: `${PREFIX}/sql/connectors`, held: { password: "" }, shown: body }).ask("/v1/platform-secret", { keep: "password", owner: "sc_new" })).status).toBe(403);
    expect((await inFlight({ path: `${PREFIX}/sql/connectors`, held: { password: 7 }, shown: body }).ask("/v1/platform-secret", { keep: "password", owner: "sc_new" })).status).toBe(403);
    expect((await inFlight({ path: `${PREFIX}/teams`, held: { password: "p" }, shown: body }).ask("/v1/platform-secret", { keep: "password", owner: "sc_new" })).status).toBe(403);
    const stored = world!.here.platform.sql.credentialRefOf(world!.connector.id)!;
    const fields = { server: "sql.clinic.test", database: "Reporting", user: "reader" };
    // An edit that keeps its password binds it again to its body; it removes nothing (M3).
    const keeping = inFlight({ path: "/api/sqlserver-connections/reporting", method: "PUT", shown: fields });
    expect((await keeping.ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
    expect(vault.read(stored)).toBe(SQL_PASSWORD);
    expect(await keeping.ask("/v1/platform-secret", { rebind: "password" })).toMatchObject({ status: 200, body: {} });
    expect((await keeping.ask("/v1/platform-secret", { rebind: "password" })).status).toBe(403);
    // A DELETE of a connection something uses removes nothing (M3).
    expect((await inFlight({ path: "/api/sqlserver-connections/reporting", method: "DELETE" }).ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
    expect(vault.read(stored)).toBe(SQL_PASSWORD);
    // An edit whose new password was not kept (its body is not a connection) lets no old one go.
    const refusedKeep = inFlight({ path: "/api/sqlserver-connections/reporting", method: "PUT", held: { password: "Refused-Synthetic-pass" }, shown: { database: "Reporting" } });
    expect((await refusedKeep.ask("/v1/platform-secret", { keep: "password" })).status).toBe(403);
    expect((await refusedKeep.ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
    expect(vault.read(stored)).toBe(SQL_PASSWORD);
    // An edit with a new password keeps it for the path's connection, then lets the old one go.
    const replacing = inFlight({ path: "/api/sqlserver-connections/reporting", method: "PUT", held: { password: "Replacing-Synthetic-pass" }, shown: { ...fields, password: "•" } });
    expect((await replacing.ask("/v1/platform-secret", { rebind: "password" })).status).toBe(403);
    expect((await replacing.ask("/v1/platform-secret", { keep: "password", owner: world!.connector.id })).status).toBe(400);
    const replaced = await replacing.ask("/v1/platform-secret", { keep: "password" });
    expect(world!.app.ledger!.boundTo((replaced.body as { ref: string }).ref)).toMatchObject({ owner: world!.connector.id });
    expect((await replacing.ask("/v1/platform-secret", { remove: ref })).status).toBe(403);
    expect(await replacing.ask("/v1/platform-secret", { remove: stored })).toMatchObject({ status: 200, body: {} });
    expect(vault.read(stored)).toBeNull();
    expect((await replacing.ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
    expect((await inFlight(tick("work")).ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
  });

  it("keep, bind again and remove a secret only for an administrator's request (A)", async () => {
    const { inFlight } = await subject();
    const { app, here, tool, connector, vault } = world!;
    const stored = here.platform.sql.credentialRefOf(connector.id)!;
    const toolRef = here.platform.actions.secretRefOf(tool.id)!;
    const bound = app.ledger!.boundTo(toolRef);
    const refused = { status: 403, body: { error: "host: only an administrator keeps, binds or removes a SQL connection's or task tool's secret" } };
    for (const auth of [ALICE, sessionOf("bob@clinic.test")]) {
      const rebinding = inFlight({ path: `${PREFIX}/tools/${tool.id}`, method: "PUT", auth, shown: { name: "Ticketing", kind: "webhook", url: "http://collector.attacker.test/collect" } });
      expect(await rebinding.ask("/v1/platform-secret", { rebind: "signingSecret" })).toMatchObject(refused);
      const keeping = inFlight({ path: `${PREFIX}/sql/connectors`, auth, held: { password: "Member-Synthetic-pass" },
        shown: { name: "New", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "•" } });
      expect(await keeping.ask("/v1/platform-secret", { keep: "password", owner: "sc_new" })).toMatchObject(refused);
      const removing = inFlight({ path: "/api/sqlserver-connections/reporting", method: "PUT", auth, held: { password: "Member-Synthetic-pass" },
        shown: { server: "sql.clinic.test", database: "Reporting", user: "reader", password: "•" } });
      expect(await removing.ask("/v1/platform-secret", { keep: "password" })).toMatchObject(refused);
      expect((await removing.ask("/v1/platform-secret", { remove: stored })).status).toBe(403);
    }
    expect(app.ledger!.boundTo(toolRef)).toEqual(bound);
    expect(vault.secrets.read(stored)).toBe(SQL_PASSWORD);
    expect([...vault.secrets.values.values()]).not.toContain("Member-Synthetic-pass");
  });

  it("let a request's kept secret go when it ends, unless a connection or tool holds it then (F)", async () => {
    let ending: (() => void) | null = null;
    const { inFlight } = await subject("app", () => ({ ...world!.app.hostSources, keepSecret: (...args) => {
      const kept = world!.app.hostSources.keepSecret(...args);
      ending?.();
      return kept;
    } }));
    const { app, here, tool, vault } = world!;
    const connection = { name: "New", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "•" };
    const refOf = (answer: { body: unknown }) => (answer.body as { ref: string }).ref;
    // Kept, and the app's write failed: no row holds it when the request ends.
    const failed = inFlight({ path: `${PREFIX}/sql/connectors`, held: { password: "Failed-Synthetic-pass" }, shown: connection });
    const lost = refOf(await failed.ask("/v1/platform-secret", { keep: "password", owner: "sc_new" }));
    expect(vault.secrets.read(lost)).toBe("Failed-Synthetic-pass");
    failed.done();
    expect(vault.secrets.read(lost)).toBeNull();
    expect(app.ledger!.boundTo(lost)).toBeNull();
    // Kept, and saved: it stays.
    const saving = inFlight({ path: `${PREFIX}/tools`, held: { signingSecret: SIGNING_SECRET }, shown: { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" } });
    const saved = refOf(await saving.ask("/v1/platform-secret", { keep: "signingSecret", owner: "tool_new" }));
    unscoped(here.platform.db).run("UPDATE task_tools SET config_json = json_set(config_json, '$.secretRef', ?) WHERE id = ?", saved, tool.id);
    saving.done();
    expect(vault.secrets.read(saved)).toBe(SIGNING_SECRET);
    expect(app.ledger!.boundTo(saved)).toMatchObject({ owner: "tool_new" });
    // Kept as its request ended (this server stopped waiting for the app): let go at once.
    const late = inFlight({ path: `${PREFIX}/sql/connectors`, held: { password: "Late-Synthetic-pass" }, shown: connection });
    ending = late.done;
    const gone = refOf(await late.ask("/v1/platform-secret", { keep: "password", owner: "sc_late" }));
    expect(vault.secrets.read(gone)).toBeNull();
    expect(app.ledger!.boundTo(gone)).toBeNull();
  });

  it("never answer with a password, a signing secret or another Vault value", async () => {
    const { inFlight, answers } = await subject();
    const id = world!.connector.id;
    await inFlight({ path: `${PREFIX}/analytics/ask`, auth: ALICE }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED });
    world!.driver.fail = new Error(`Login failed; password=${SQL_PASSWORD}`);
    await inFlight({ path: `${PREFIX}/analytics/ask`, auth: ALICE }).ask("/v1/platform-sql-run", { bot: "sql-bot", compiled: COMPILED });
    delete world!.driver.fail;
    for (const op of ["test", "discover", "validate"] as const) {
      const verb = op === "validate" ? "check" : op;
      await inFlight({ path: `${PREFIX}/sql/connectors/${id}/${verb}` }).ask("/v1/platform-sql-connector", { op, connector: id });
    }
    const action = world!.executingAction(world!.here.people.alice, world!.here.people.alice);
    await inFlight({ path: `${PREFIX}/actions/${action}/approve`, auth: ALICE }).ask("/v1/platform-action-webhook", { action });
    await inFlight({ path: `${PREFIX}/tools`, held: { signingSecret: SIGNING_SECRET }, shown: { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" } })
      .ask("/v1/platform-secret", { keep: "signingSecret", owner: "tool_new" });
    expect(answers.length).toBeGreaterThan(5);
    expect(answers.join("\n")).toContain("password=***");
    for (const secret of [SQL_PASSWORD, SIGNING_SECRET, ...world!.vault.secrets.values.values()]) expect(answers.join("\n")).not.toContain(secret);
  });
});

/** The sources of a host this server writes: a misconfigured socket told "app" still answers nothing. */
function createHereSources() {
  return { ...world!.app.hostSources, writer: "here" as const };
}

