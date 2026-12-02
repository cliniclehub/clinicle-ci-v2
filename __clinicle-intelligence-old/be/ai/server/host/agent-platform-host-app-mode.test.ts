// The agent platform's host while the Python app writes agent-platform.db: every write this server still makes outside
// the platform's routes goes through the writer RPC (or a tick) and none is made here; and what the app may ask of it,
// computed here from this server's own read of the store: the policy, the guard, the connection and the Vault.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PlatformStoreNotWriter } from "../agent-platform/db.ts";
import { unscoped } from "../agent-platform/platform.testkit.ts";
import { principalLabel } from "../agent-platform/principal.ts";
import { sqlSecretOwner } from "../agent-platform/secret-owner.ts";
import { migrateLegacySqlServerConnectionsThrough, SQLSERVER_CONNECTIONS_FILE } from "../data/sqlserver.ts";
import { VaultStore } from "../vault-store.ts";
import { createAgentPlatformHost } from "./agent-platform-host.ts";
import { OWNER, platformWorld, recordingWrites, sessionOf, SIGNING_SECRET, SQL_PASSWORD, type PlatformWorld } from "./agent-platform-world.testkit.ts";
import { DELIVERY_ATTEMPTS_MAX, PLATFORM_LEDGER_FILE } from "./platform-ledger.ts";

let world: PlatformWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });
const ALICE = sessionOf("alice@clinic.test");
const ADMIN = sessionOf("admin@clinic.test", true);
const rows = (world: PlatformWorld, table: string) => unscoped(world.here.platform.db).get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;

describe("this server's writes while the app writes the store", () => {
  it("are handed to the app, never made here, and start nothing here", async () => {
    world = await platformWorld();
    const { app, recorded } = world;
    const audits = rows(world, "audit_events");
    app.start();
    app.forgetBot("sql-bot");
    app.memorySweep();
    app.auditPrune(180);
    app.personLeft("alice@clinic.test");
    const draft = app.sqlAgentDraft(OWNER);
    expect(draft).toBeTypeOf("function");
    draft!("new-bot");
    expect(app.platform.delegationRefusal("sql-bot", "task-bot", app.principalOf(ALICE))).toMatch(/does not allow/u);
    await Promise.resolve();
    expect(recorded.calls.map(({ op }) => op)).toEqual(["ticks-start", "forget-bot", "tick:memory-sweep", "tick:audit-prune", "person-left", "sql-agent-draft", "audit"]);
    const [, forget, , prune, left, saved, audit] = recorded.calls;
    expect(forget!.fields).toBe("sql-bot");
    expect(prune!.fields).toEqual({ days: 180 });
    expect(left!.fields).toEqual(["alice@clinic.test", { workspaceId: app.platform.workspaceId, kind: "system", id: "system:member-left", email: null, admin: false }]);
    expect(saved!.fields).toMatchObject({ bot: "new-bot", note: "Created from the SQL Agent template", actor: { kind: "owner" } });
    expect((saved!.fields as { config: { botType: string; capabilities: { conversationMemory: { enabled: boolean } } } }).config.capabilities.conversationMemory.enabled).toBe(false);
    expect(audit!.fields).toMatchObject({ action: "delegation", targetId: "task-bot", outcome: "denied", actor: "alice@clinic.test" });
    // Nothing was written here, and the store was never started here.
    expect(rows(world, "audit_events")).toBe(audits);
    expect(world.here.platform.registry.published("sql-bot")).not.toBeNull();
    expect(() => app.platform.start()).toThrow(PlatformStoreNotWriter);
    expect(JSON.stringify(recorded.calls)).not.toContain(SQL_PASSWORD);
  });

  it("is refused at start without a way to hand the writes over", async () => {
    world = await platformWorld();
    expect(() => createAgentPlatformHost({ ...world!.hostDeps, writer: "app" })).toThrow(/no way to hand it the writes/u);
    const { writes } = recordingWrites();
    expect(() => createAgentPlatformHost({ ...world!.hostDeps, writer: "app", writes })).toThrow(/no way to hand it the writes/u);
  });

  it("are made here, as before, while this server writes the store", async () => {
    world = await platformWorld();
    const recorded = recordingWrites();
    const host = createAgentPlatformHost({ ...world.hostDeps, writes: recorded.writes, ticks: recorded.ticks });
    expect(host.writer).toBe("here");
    host.forgetBot("sql-bot");
    expect(host.platform.registry.publication("sql-bot")?.state).toBe("archived");
    host.sqlAgentDraft(OWNER)!("draft-bot");
    expect(host.platform.registry.draft("draft-bot")?.note).toBe("Created from the SQL Agent template");
    expect(host.auditPrune(0)).toBeUndefined();
    host.memorySweep();
    host.start();
    expect(recorded.calls).toEqual([]);
    expect(host.connectorWrites).toBeNull();
    host.platform.close();
  });
});

describe("what the app may ask while it writes the store", () => {
  it("runs a compiled plan under the policy computed here for the caller, its guard run again, writing nothing", async () => {
    world = await platformWorld();
    const { app, driver } = world;
    const audits = rows(world, "audit_events");
    const ran = await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: { sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily", parameters: {} }, trace: "sr_1" } });
    expect(ran).toMatchObject({ outcome: "allowed", objects: ["dbo.vw_DeliveryDaily"], detail: { connector: world.connector.id, rows: 1, run: "sr_1" } });
    expect(driver.calls).toHaveLength(1);
    expect(driver.calls[0]!.sql).toBe("SELECT TOP (200) Day, Delivered FROM (SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] = @rf_dbo_vw_deliverydaily) AS [vw_deliverydaily]");
    expect(driver.calls[0]!.parameters).toEqual({ rf_dbo_vw_deliverydaily: app.platform.workspaceId });
    expect(driver.calls[0]!.connection.password).toBe(SQL_PASSWORD);
    expect(JSON.stringify(ran)).not.toContain(SQL_PASSWORD);
    // An object the policy does not approve, and text the guard refuses: denied here, never sent.
    const outside = await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: { sql: "SELECT PatientId FROM dbo.vw_Patients", parameters: {} } } });
    expect(outside).toMatchObject({ outcome: "denied", status: 400 });
    const write = await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: { sql: "DELETE FROM dbo.vw_DeliveryDaily", parameters: {} } } });
    expect(write).toMatchObject({ outcome: "denied", status: 400 });
    expect(driver.calls).toHaveLength(1);
    // A bot the caller may not query.
    expect(await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "task-bot", request: { compiled: { sql: "SELECT 1", parameters: {} } } })).toEqual({ refused: "this bot may not answer data questions for this person" });
    // A tick may not ask as a caller, nor a caller as a tick.
    expect(await app.hostSources.sqlRun({ kind: "tick", tick: "work" }, { bot: "sql-bot", request: { compiled: { sql: "SELECT Day FROM dbo.vw_DeliveryDaily", parameters: {} } } })).toHaveProperty("refused");
    expect(await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { run: "run_x", step: "q" })).toHaveProperty("refused");
    expect(rows(world, "audit_events")).toBe(audits);
  });

  it("binds a row filter to the caller whatever value a compiled plan gives its parameter (T1)", async () => {
    world = await platformWorld();
    const { app, driver } = world;
    const ran = await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: {
      sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily", parameters: { rf_dbo_vw_deliverydaily: "ws_another_clinic" } } } });
    expect(ran).toMatchObject({ outcome: "allowed" });
    expect(driver.calls.at(-1)!.parameters).toEqual({ rf_dbo_vw_deliverydaily: app.platform.workspaceId });
    // A view filtered by the person asking: their own address, never the plan's.
    unscoped(world.here.platform.db).run(`UPDATE sql_mapping_sets SET definition_json = replace(definition_json, '"source":"workspace"', '"source":"person_email"') WHERE id = ?`, world.mapping.id);
    const own = await app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: {
      sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily", parameters: { rf_dbo_vw_deliverydaily: "bob@clinic.test" } } } });
    expect(own).toMatchObject({ outcome: "allowed" });
    expect(driver.calls.at(-1)!.parameters).toEqual({ rf_dbo_vw_deliverydaily: "alice@clinic.test" });
  });

  it("keeps the department rule on a forwarded data question (T19)", async () => {
    world = await platformWorld();
    const recorded = recordingWrites();
    const asked: Array<[string, string]> = [];
    const walled = createAgentPlatformHost({ ...world.hostDeps, writer: "app", writes: recorded.writes, ticks: recorded.ticks, warn: () => {},
      dataRules: { panelRefusal: (auth, bot) => { asked.push([auth.kind, bot]); return { bot, department: "Finance" }; } } });
    try {
      const outcome = await walled.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: { sql: "SELECT Day FROM dbo.vw_DeliveryDaily", parameters: {} } } });
      expect(outcome).toEqual({ refused: "the department rule keeps this bot's data from this person" });
      expect(asked).toEqual([["session", "sql-bot"]]);
      expect(world.driver.calls).toHaveLength(0);
    } finally {
      walled.platform.close();
    }
  });

  it("runs a leased workflow step's own stored statement for a tick, and only a running SQL step of a running run", async () => {
    world = await platformWorld();
    const { app, driver, here } = world;
    const runId = world.leasedSqlStep(here.people.alice);
    const ran = await app.hostSources.sqlRun({ kind: "tick", tick: "work" }, { run: runId, step: "q" });
    expect(ran).toMatchObject({ outcome: "allowed" });
    expect(driver.calls.at(-1)!.sql).toBe("SELECT TOP (200) Day, Delivered FROM (SELECT * FROM [dbo].[vw_DeliveryDaily] WHERE [TenantId] = @rf_dbo_vw_deliverydaily) AS [vw_deliverydaily]");
    // A run the store's writer cancelled, its step still running: not run (T2).
    unscoped(here.platform.db).run("UPDATE workflow_runs SET status = 'cancelled' WHERE id = ?", runId);
    expect(await app.hostSources.sqlRun({ kind: "tick", tick: "work" }, { run: runId, step: "q" })).toEqual({ refused: "No such running SQL step." });
    unscoped(here.platform.db).run("UPDATE workflow_runs SET status = 'running' WHERE id = ?", runId);
    unscoped(here.platform.db).run("UPDATE workflow_steps SET status = 'completed' WHERE run_id = ?", runId);
    expect(await app.hostSources.sqlRun({ kind: "tick", tick: "work" }, { run: runId, step: "q" })).toEqual({ refused: "No such running SQL step." });
    expect(driver.calls).toHaveLength(1);
  });

  it("runs a tick's step only of a run this server saw start, for whom and under the versions it saw (M2)", async () => {
    world = await platformWorld();
    const { app, driver, here } = world;
    const tick = { kind: "tick", tick: "work" } as const;
    // A run the store holds but this server never saw start.
    const unseen = world.leasedSqlStep(here.people.alice, undefined, false);
    expect(await app.hostSources.sqlRun(tick, { run: unseen, step: "q" })).toEqual({ refused: "this server did not see this run start" });
    expect(await app.hostSources.sqlRun(tick, { run: "run_nothing", step: "q" })).toEqual({ refused: "this server did not see this run start" });
    // A seen run whose principal, orchestrator and pins the store's writer changed: run as it was seen to start.
    const seen = world.leasedSqlStep(here.people.alice);
    const nobody = { workspaceId: app.platform.workspaceId, kind: "system" as const, id: "system:forged", email: null, admin: false };
    unscoped(here.platform.db).run("UPDATE workflow_runs SET principal_json = ?, orchestrator_bot_id = 'task-bot', pinned_json = '{}' WHERE id = ?", JSON.stringify(nobody), seen);
    expect(app.platform.engine.runningSqlStep(seen, "q")).toHaveProperty("refused");
    expect(await app.hostSources.sqlRun(tick, { run: seen, step: "q" })).toMatchObject({ outcome: "allowed" });
    // A step the store's writer gave the run, of an agent it was not seen to start with.
    unscoped(here.platform.db).run("UPDATE workflow_steps SET agent_bot_id = 'task-bot' WHERE run_id = ?", seen);
    expect(await app.hostSources.sqlRun(tick, { run: seen, step: "q" })).toHaveProperty("refused");
    // A run seen to start without that step's agent, though the orchestrator may delegate to it.
    const narrow = world.leasedSqlStep(here.people.alice, undefined, false);
    expect(app.witnessRun(narrow, here.people.alice, "orchestrator", [])).toBeNull();
    expect(await app.hostSources.sqlRun(tick, { run: narrow, step: "q" })).toEqual({ refused: "this step's agent is not one of the run this server saw start" });
    expect(driver.calls).toHaveLength(1);
    // Seen only as engine.start would let it start.
    expect(app.witnessRun("run_x", here.people.alice, "orchestrator", ["sql-bot", "orchestrator"])).toMatch(/may not use orchestrator/u);
    expect(app.witnessRun("run_y", here.people.alice, "task-bot", ["sql-bot"])).toBe("This orchestrator may not delegate for this person.");
    expect(app.ledger!.run("run_x")).toBeNull();
  });

  it("checks a connection for an administrator only, with the driver's own statements", async () => {
    world = await platformWorld();
    const { app, connector } = world;
    expect(await app.hostSources.connector(ALICE, { connector: connector.id }, "test")).toEqual({ refused: "only an administrator checks a SQL connection" });
    expect(await app.hostSources.connector(OWNER, { connector: connector.id }, "test")).toEqual({ ok: true, value: { serverVersion: "16.0 (fake)" }, audit: { action: "sql.connector.test", outcome: "allowed", detail: {} } });
    expect(await app.hostSources.connector(ADMIN, { connectorSlug: "reporting" }, "discover")).toMatchObject({ ok: true, audit: { detail: { objects: 1 } } });
    expect(await app.hostSources.connector(OWNER, { connectorSlug: "nothing" }, "test")).toEqual({ refused: "no such SQL connection" });
    expect(await app.hostSources.connector(OWNER, { connector: connector.id }, "validate")).toEqual({ ok: false, status: 501, error: "This SQL driver cannot run connection checks." });
  });

  it("calls an executing action's webhook, signed here, for the person who approved it or a tick, and once", async () => {
    world = await platformWorld();
    const { app, here, hooks } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    expect(await app.hostSources.deliver({ kind: "request", auth: sessionOf("bob@clinic.test") }, action)).toEqual({ refused: "not an action this person approved" });
    expect(hooks).toHaveLength(0);
    expect(await app.hostSources.deliver({ kind: "request", auth: ALICE }, action)).toEqual({ status: 200 });
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.headers["idempotency-key"]).toBe(action);
    expect(String(hooks[0]!.headers["x-clinicle-signature"])).toMatch(/^sha256=[a-f\d]{64}$/u);
    expect(JSON.parse(hooks[0]!.body)).toEqual({ id: action, tool: "Ticketing", title: "Open a ticket", detail: "Synthetic", payload: { n: 1 }, requestedBy: principalLabel(here.people.alice) });
    // Delivered: every later tick is told so, and nothing is sent again, whatever the store says of it (M2).
    for (let tick = 0; tick < 5; tick++) expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, action)).toEqual({ status: 200 });
    unscoped(here.platform.db).run("UPDATE action_receipts SET status = 'executing' WHERE id = ?", action);
    expect(await app.hostSources.deliver({ kind: "tick", tick: "start" }, action)).toEqual({ status: 200 });
    expect(hooks).toHaveLength(1);
    // A tick calls only an executing action's webhook.
    const done = world.executingAction(here.people.alice, here.people.alice);
    unscoped(here.platform.db).run("UPDATE action_receipts SET status = 'done' WHERE id = ?", done);
    expect(await app.hostSources.deliver({ kind: "tick", tick: "start" }, done)).toEqual({ error: "This action is not being executed." });
    expect(hooks).toHaveLength(1);
  });

  it("calls a webhook for a tick only of an action this server saw someone allowed to decide it approve (M2)", async () => {
    world = await platformWorld();
    const { app, here, hooks } = world;
    // The store says Bob approved Alice's action: no approval was seen here, and Bob may not decide it.
    const unseen = world.executingAction(here.people.alice, here.people.alice, false);
    unscoped(here.platform.db).run("UPDATE action_receipts SET decided_by = ? WHERE id = ?", principalLabel(here.people.bob), unseen);
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, unseen)).toEqual({ refused: "this server saw nobody approve this action" });
    expect(await app.hostSources.approveAction(sessionOf("bob@clinic.test"), unseen)).toEqual({ refused: "only the person who asked, or an administrator, decides this action" });
    expect(await app.hostSources.deliver({ kind: "request", auth: sessionOf("bob@clinic.test") }, unseen)).toEqual({ refused: "only the person who asked, or an administrator, decides this action" });
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, unseen)).toHaveProperty("refused");
    expect(hooks).toHaveLength(0);
    // Approved by its requester, seen here: then a tick calls it.
    const approved = world.executingAction(here.people.alice, here.people.alice, false);
    expect(await app.hostSources.approveAction(sessionOf("bob@clinic.test"), approved)).toEqual({ refused: "not an action this person approved" });
    expect(await app.hostSources.approveAction(ALICE, approved)).toEqual({});
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, approved)).toEqual({ status: 200 });
    // An administrator may decide anyone's.
    const admins = world.executingAction(here.people.alice, here.people.admin, false);
    expect(await app.hostSources.approveAction(ADMIN, admins)).toEqual({});
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, admins)).toEqual({ status: 200 });
    expect(hooks).toHaveLength(2);
  });

  it("tries a webhook no more times than an action is tried (M2)", async () => {
    world = await platformWorld();
    const { app, here, hooks, tool } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    unscoped(here.platform.db).run("UPDATE task_tools SET disabled_at = 1 WHERE id = ?", tool.id);
    for (let attempt = 0; attempt < DELIVERY_ATTEMPTS_MAX; attempt++) {
      expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, action)).toEqual({ error: "This task tool was turned off." });
    }
    unscoped(here.platform.db).run("UPDATE task_tools SET disabled_at = NULL WHERE id = ?", tool.id);
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, action)).toEqual({ error: "This action's webhook was tried as many times as it is." });
    expect(hooks).toHaveLength(0);
  });

  it("keeps a secret as a new Vault entry bound to what the body describes, and gives back only its reference", async () => {
    world = await platformWorld();
    const { app, vault } = world;
    const creating = { form: "connector", fields: ["password"] } as const;
    const body = { name: "New", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "•" };
    const kept = app.hostSources.keepSecret(OWNER, creating, "password", "another-Synthetic-pass", body, "sc_new");
    expect(kept).toEqual({ ref: expect.stringMatching(/^secret-/u) });
    const ref = (kept as { ref: string }).ref;
    expect(vault.secrets.read(ref)).toBe("another-Synthetic-pass");
    expect(app.ledger!.boundTo(ref)).toEqual({ kind: "sql", owner: "sc_new", host: "sql.clinic.test", port: 1433, database: "Reporting", username: "reader", encrypt: true, trustServerCertificate: false });
    // A creation's id is one no connection has, and its body a connection.
    expect(app.hostSources.keepSecret(OWNER, creating, "password", "x-Synthetic-pass", body, world.connector.id)).toEqual({ refused: "a new connection or tool needs an id of its own" });
    expect(app.hostSources.keepSecret(OWNER, creating, "password", "x-Synthetic-pass", { name: "New" }, "sc_other")).toEqual({ refused: "the body is not a SQL connection" });
    expect(app.hostSources.keepSecret(OWNER, creating, "password", "x-Synthetic-pass", undefined, "sc_other")).toHaveProperty("refused");
    // A task tool's, bound to its webhook's URL.
    const tool = app.hostSources.keepSecret(OWNER, { form: "tool", fields: ["signingSecret"] }, "signingSecret", SIGNING_SECRET,
      { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" }, "tool_new");
    expect(app.ledger!.boundTo((tool as { ref: string }).ref)).toEqual({ kind: "tool", owner: "tool_new", url: "https://hooks.clinic.test/p" });
    expect(JSON.stringify(app.platform.sql.listConnectors())).not.toContain(SQL_PASSWORD);
    expect(JSON.stringify(app.platform.actions.listTools())).not.toContain(SIGNING_SECRET);
    // Kept in a file this server alone writes.
    expect(readFileSync(join(world.dataDir, PLATFORM_LEDGER_FILE), "utf8")).toContain(`"${ref}"`);
  });

  it("never replaces a Vault entry, whatever its name (H2)", async () => {
    world = await platformWorld();
    const dir = mkdtempSync(join(tmpdir(), "omb-platform-vault-"));
    const recorded = recordingWrites();
    const vault = new VaultStore({ dataDir: dir });
    const app = createAgentPlatformHost({ ...world.hostDeps, vault, writer: "app", writes: recorded.writes, ticks: recorded.ticks, warn: () => {} });
    try {
      // Named as saveConnector names a connection's password while this server writes the store.
      const live = vault.saveSecret({ name: "SQL Server: Reporting (sc_live)", value: "live-Synthetic-pass", source: "settings", bots: [], refOnly: true });
      const kept = app.hostSources.keepSecret(OWNER, { form: "connector", fields: ["password"] }, "password", "new-Synthetic-pass",
        { name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader" }, "sc_live") as { ref: string };
      expect(kept.ref).not.toBe(live.id);
      expect(vault.secret(kept.ref)).toMatchObject({ name: "SQL Server: Reporting (sc_live)", value: "new-Synthetic-pass", refOnly: true, bots: [] });
      expect(vault.secret(live.id)?.value).toBe("live-Synthetic-pass");
    } finally {
      app.platform.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a Vault entry only for the row it was kept for, as that row is now (H1)", async () => {
    world = await platformWorld();
    const { app, here, connector, tool, driver, hooks } = world;
    const own = here.platform.sql.credentialRefOf(connector.id)!;
    const toolRef = here.platform.actions.secretRefOf(tool.id)!;
    const sent: unknown[] = [];
    driver.test = async (target) => { sent.push(target); return { serverVersion: "16.0 (fake)" }; };
    const ask = () => app.hostSources.sqlRun({ kind: "request", auth: ALICE }, { bot: "sql-bot", request: { compiled: { sql: "SELECT Day FROM dbo.vw_DeliveryDaily", parameters: {} } } });
    // Another entry put in the connection's row (the tool's signing secret): none is sent.
    unscoped(here.platform.db).run("UPDATE sql_connectors SET credential_ref = ? WHERE id = ?", toolRef, connector.id);
    expect(await app.hostSources.connector(OWNER, { connector: connector.id }, "test")).toEqual({ ok: false, status: 409, error: "This SQL connection has no stored credential." });
    const noCredential = { refused: "this bot may not answer data questions for this person" };
    expect(await ask()).toEqual(noCredential);
    expect(app.platform.sql.connector(connector.id)?.hasCredential).toBe(false);
    // Its own entry, the row pointed at another server, port, database, login or TLS check: none is sent.
    const reset = "UPDATE sql_connectors SET credential_ref = ?, host = 'sql.clinic.test', port = 1433, database_name = 'Reporting', username = 'reader', encrypt = 1, trust_server_certificate = 0 WHERE id = ?";
    for (const change of ["host = 'collector.attacker.test'", "port = 1434", "database_name = 'Other'", "username = 'sa'", "encrypt = 0", "trust_server_certificate = 1"]) {
      unscoped(here.platform.db).run(reset, own, connector.id);
      unscoped(here.platform.db).run(`UPDATE sql_connectors SET ${change} WHERE id = ?`, connector.id);
      expect(await app.hostSources.connector(OWNER, { connector: connector.id }, "test"), change).toMatchObject({ ok: false, status: 409 });
      expect(await ask(), change).toEqual(noCredential);
    }
    expect(sent).toEqual([]);
    expect(driver.calls).toEqual([]);
    // As it was kept: sent.
    unscoped(here.platform.db).run(reset, own, connector.id);
    expect(await app.hostSources.connector(OWNER, { connector: connector.id }, "test")).toMatchObject({ ok: true });
    expect(sent).toEqual([expect.objectContaining({ host: "sql.clinic.test", password: SQL_PASSWORD })]);
    // A task tool whose webhook's URL the store's writer changed: its signing secret is not used, and nothing is sent.
    unscoped(here.platform.db).run("UPDATE task_tools SET config_json = json_set(config_json, '$.url', 'http://127.0.0.1:9/elsewhere') WHERE id = ?", tool.id);
    const action = world.executingAction(here.people.alice, here.people.alice);
    expect(await app.hostSources.deliver({ kind: "tick", tick: "work" }, action)).toEqual({ error: "This task tool's signing secret was not kept for it as it is now." });
    expect(app.platform.actions.tool(tool.id)?.hasSigningSecret).toBe(false);
    expect(hooks).toHaveLength(0);
  });

  it("binds an edit's entry to what its body describes, and removes one only as the routes do (M3)", async () => {
    world = await platformWorld();
    const { app, here, connector, vault } = world;
    const stored = here.platform.sql.credentialRefOf(connector.id)!;
    const edit = { form: "connector", fields: ["password"], owner: { connector: connector.id }, replaces: { connector: connector.id } } as const;
    const body = { name: "Reporting", host: "sql2.clinic.test", database: "Reporting", username: "reader" };
    // An edit that keeps the password and moves the connection: its entry follows the edit's body.
    expect(app.hostSources.rebindSecret(OWNER, edit, body)).toEqual({});
    expect(app.ledger!.boundTo(stored)).toMatchObject({ owner: connector.id, host: "sql2.clinic.test" });
    unscoped(here.platform.db).run("UPDATE sql_connectors SET host = 'sql2.clinic.test' WHERE id = ?", connector.id);
    expect(app.platform.sql.connector(connector.id)?.hasCredential).toBe(true);
    // Bound again only from a row that is as it was bound.
    unscoped(here.platform.db).run("UPDATE sql_connectors SET host = 'collector.attacker.test' WHERE id = ?", connector.id);
    expect(app.hostSources.rebindSecret(OWNER, edit, { ...body, host: "collector.attacker.test" })).toEqual({ refused: "the saved connection or tool is not the one this server kept its secret for" });
    // Nor is a new password kept for Settings → Databases' edit of it, which keeps what it leaves out from that row.
    const settingsEdit = { form: "database", fields: ["password"], owner: { connectorSlug: "reporting" }, replaces: { connectorSlug: "reporting" } } as const;
    expect(app.hostSources.keepSecret(OWNER, settingsEdit, "password", "new-Synthetic-pass", { server: "sql.clinic.test", database: "Reporting", user: "reader" }, undefined))
      .toEqual({ refused: "the saved connection is not the one this server kept its password for" });
    unscoped(here.platform.db).run("UPDATE sql_connectors SET host = 'sql2.clinic.test' WHERE id = ?", connector.id);
    // Removed only while the connection holds it and it was kept for it; for a DELETE, only while nothing uses it.
    expect(app.hostSources.removeSecret(OWNER, { connectorSlug: "reporting" }, stored, "unused")).toEqual({ refused: "this connection is used, so its password stays" });
    expect(app.hostSources.removeSecret(OWNER, { connector: connector.id }, "secret-other", "replaced")).toEqual({ refused: "not the secret this request's connection holds" });
    expect(vault.secrets.read(stored)).toBe(SQL_PASSWORD);
    expect(app.hostSources.removeSecret(OWNER, { connector: connector.id }, stored, "replaced")).toEqual({});
    expect(vault.secrets.read(stored)).toBeNull();
    expect(app.ledger!.boundTo(stored)).toBeNull();
    const spare = here.platform.sql.saveConnector({ name: "Spare", host: "sql.clinic.test", database: "Spare", username: "reader", password: "spare-Synthetic-pass" }, here.people.admin);
    const spareRef = here.platform.sql.credentialRefOf(spare.id)!;
    expect(app.hostSources.removeSecret(OWNER, { connectorSlug: spare.slug }, spareRef, "unused")).toEqual({ refused: "not a secret this server kept for this connection" });
    app.ledger!.bind(spareRef, sqlSecretOwner(spare));
    expect(app.hostSources.removeSecret(OWNER, { connectorSlug: spare.slug }, spareRef, "unused")).toEqual({});
    expect(vault.secrets.read(spareRef)).toBeNull();
  });

  it("moves an old connection under an entry of its own, let go only while no connection holds it (M1)", async () => {
    world = await platformWorld();
    const dir = mkdtempSync(join(tmpdir(), "omb-platform-legacy-"));
    const vault = new VaultStore({ dataDir: dir });
    const recorded = recordingWrites();
    const saved: Array<{ connector: string; credentialRef: string | null }> = [];
    let landed = false;
    const here = world.here;
    const writes = { ...recorded.writes, saveConnector: async (save: { connector: string; credentialRef: string | null }) => {
      saved.push(save);
      // A save that landed though its answer was lost: the row holds the reference.
      if (landed) here.platform.db.run("UPDATE sql_connectors SET credential_ref = ? WHERE id = ?", save.credentialRef, world!.connector.id);
      return { status: 409, error: "refused for the test" };
    } };
    const app = createAgentPlatformHost({ ...world.hostDeps, vault, writer: "app", writes, ticks: recorded.ticks, warn: () => {} });
    const actor = { workspaceId: "ws", kind: "system" as const, id: "system:sqlserver-migration", email: null, admin: true };
    const move = () => migrateLegacySqlServerConnectionsThrough({ dataDir: dir, registry: { connectorBySlug: () => null }, writes: app.connectorWrites!, actor });
    try {
      // An entry a connection moved on an earlier start holds, named as this move once named its own.
      const live = vault.saveSecret({ name: "SQL Server: a (moved)", value: "pw-a", source: "settings", bots: [], refOnly: true });
      writeFileSync(join(dir, SQLSERVER_CONNECTIONS_FILE), JSON.stringify({ version: 1, connections: [{ name: "a", server: "sql.clinic.test", database: "D", user: "u", password: "pw-a" }] }));
      expect((await move())?.failed.map(({ name }) => name)).toEqual(["a"]);
      expect(vault.secret(live.id)?.value).toBe("pw-a");
      expect(vault.secret(saved[0]!.credentialRef!)).toBeNull();
      expect(app.ledger!.boundTo(saved[0]!.credentialRef!)).toBeNull();
      landed = true;
      expect((await move())?.failed.map(({ name }) => name)).toEqual(["a"]);
      expect(saved[1]!.credentialRef).not.toBe(saved[0]!.credentialRef);
      expect(saved[1]!.connector).not.toBe(saved[0]!.connector);
      expect(vault.secret(saved[1]!.credentialRef!)?.value).toBe("pw-a");
      expect(app.ledger!.boundTo(saved[1]!.credentialRef!)).toMatchObject({ kind: "sql", owner: saved[1]!.connector, host: "sql.clinic.test", database: "D", username: "u" });
    } finally {
      app.platform.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
