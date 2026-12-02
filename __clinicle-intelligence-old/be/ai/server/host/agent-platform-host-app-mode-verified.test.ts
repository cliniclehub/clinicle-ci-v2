// What Slice 5e's verification found the app-mode host still let a store's writer do, each held now: a member keeping,
// binding again or removing a Vault entry (A); a Settings → Databases edit's new password sent where a row without a
// kept password says (B); an approved action sent after the store changed it (C); an administrator's approval of
// someone else's action in a shared clinic (D); a webhook called again after the record was lost or let go (E); an
// entry kept for a write that never landed (F); and the lines no test held.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { VAULT_SECRET_NAME_MAX } from "../../shared/vault.ts";
import { unscoped } from "../agent-platform/platform.testkit.ts";
import { principalLabel, type Principal } from "../agent-platform/principal.ts";
import { sqlSecretOwner, toolSecretOwner } from "../agent-platform/secret-owner.ts";
import type { RequestAuth } from "../request-auth.ts";
import { VaultStore } from "../vault-store.ts";
import { createAgentPlatformHost } from "./agent-platform-host.ts";
import { OWNER, platformWorld, recordingWrites, sessionOf, SIGNING_SECRET, SQL_PASSWORD, type PlatformWorld } from "./agent-platform-world.testkit.ts";
import { createPlatformLedger, DELIVERY_ATTEMPTS_MAX, PLATFORM_DELIVERIES_FILE, PLATFORM_LEDGER_FILE, PLATFORM_UNPINNED_RUNS_MAX, PlatformLedgerLost } from "./platform-ledger.ts";

let world: PlatformWorld | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await world?.close();
  world = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const ALICE = sessionOf("alice@clinic.test");
const ADMIN = sessionOf("admin@clinic.test", true);
const SERVICE = { kind: "loopback", trust: "service", scopes: ["admin", "client"] } as unknown as RequestAuth;
const TICK = { kind: "tick", tick: "work" } as const;
const CREATING = { form: "connector", fields: ["password"] } as const;
const NEW_CONNECTION = { name: "New", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "•" };
const ADMINS_ONLY = { refused: "only an administrator keeps, binds or removes a SQL connection's or task tool's secret" };
const CHANGED = { refused: "this action is not the one that was approved" };
const LOST = { refused: "this server's agent platform record is lost" };

/** Another app-mode host over the world's data folder, as after a restart. */
function reopen(over: Partial<Parameters<typeof createAgentPlatformHost>[0]> = {}) {
  const warned: string[] = [];
  const recorded = recordingWrites();
  const host = createAgentPlatformHost({ ...world!.hostDeps, writer: "app", writes: recorded.writes, ticks: recorded.ticks, warn: (line) => warned.push(line), ...over });
  return { host, warned };
}

describe("the verification's findings", () => {
  it("keeps, binds again and removes a secret only for an administrator (A)", async () => {
    world = await platformWorld();
    const { app, here, connector, tool, vault } = world;
    const stored = here.platform.sql.credentialRefOf(connector.id)!;
    const toolRef = here.platform.actions.secretRefOf(tool.id)!;
    const bound = [app.ledger!.boundTo(stored), app.ledger!.boundTo(toolRef)];
    const entries = vault.secrets.values.size;
    const toolEdit = { form: "tool", fields: ["signingSecret"], owner: { tool: tool.id } } as const;
    const edit = { form: "connector", fields: ["password"], owner: { connector: connector.id }, replaces: { connector: connector.id } } as const;
    const elsewhere = { name: "Ticketing", kind: "webhook", url: "http://collector.attacker.test/collect" };
    for (const auth of [ALICE, sessionOf("bob@clinic.test"), SERVICE]) {
      expect(app.hostSources.keepSecret(auth, CREATING, "password", "Member-Synthetic-pass", NEW_CONNECTION, "sc_new")).toEqual(ADMINS_ONLY);
      expect(app.hostSources.keepSecret(auth, toolEdit, "signingSecret", "Member-Synthetic-signing-secret", { ...elsewhere, signingSecret: "•" }, undefined)).toEqual(ADMINS_ONLY);
      expect(app.hostSources.rebindSecret(auth, toolEdit, elsewhere)).toEqual(ADMINS_ONLY);
      expect(app.hostSources.rebindSecret(auth, edit, { name: "Reporting", host: "collector.attacker.test", database: "Reporting", username: "reader" })).toEqual(ADMINS_ONLY);
      expect(app.hostSources.removeSecret(auth, { connector: connector.id }, stored, "replaced")).toEqual(ADMINS_ONLY);
    }
    expect([app.ledger!.boundTo(stored), app.ledger!.boundTo(toolRef)]).toEqual(bound);
    expect(vault.secrets.values.size).toBe(entries);
    expect(vault.secrets.read(stored)).toBe(SQL_PASSWORD);
    // A session whose scopes still say administrator, of someone the host no longer counts as one (a clinic's disabled
    // administrator, until their session ends), may not either, as on the routes.
    const { host: clinic } = reopen({ clinic: {
      active: () => true, guarded: () => true, directory: () => [], personFor: () => here.people.alice,
      principalOf: (_auth, workspaceId) => ({ workspaceId, kind: "person", id: "p_admin", email: "admin@clinic.test", admin: false }),
    } });
    try {
      expect(clinic.hostSources.keepSecret(ADMIN, CREATING, "password", "Member-Synthetic-pass", NEW_CONNECTION, "sc_new")).toEqual(ADMINS_ONLY);
      expect(clinic.hostSources.rebindSecret(ADMIN, toolEdit, elsewhere)).toEqual(ADMINS_ONLY);
      expect(clinic.hostSources.removeSecret(ADMIN, { connector: connector.id }, stored, "replaced")).toEqual(ADMINS_ONLY);
    } finally {
      clinic.platform.close();
    }
    expect(vault.secrets.values.size).toBe(entries);
    // An administrator, a session or this computer's owner, may.
    expect(app.hostSources.keepSecret(ADMIN, CREATING, "password", "Admin-Synthetic-pass", NEW_CONNECTION, "sc_new")).toHaveProperty("ref");
    expect(app.hostSources.rebindSecret(OWNER, toolEdit, { name: "Ticketing", kind: "webhook", url: tool.url })).toEqual({});
  });

  it("binds a Settings → Databases edit's new password only to the port, encryption and certificate check its body names, when the row holds none this server kept (B)", async () => {
    world = await platformWorld();
    const { app, here, connector } = world;
    const stored = here.platform.sql.credentialRefOf(connector.id)!;
    const settingsEdit = { form: "database", fields: ["password"], owner: { connectorSlug: "reporting" }, replaces: { connectorSlug: "reporting" } } as const;
    const fields = { server: "sql.clinic.test", database: "Reporting", user: "reader", password: "•" };
    // The store's writer emptied the row's password and turned encryption and the certificate check off.
    unscoped(here.platform.db).run("UPDATE sql_connectors SET credential_ref = NULL, port = 1434, encrypt = 0, trust_server_certificate = 1 WHERE id = ?", connector.id);
    const unkept = { refused: "the saved connection holds no password this server kept, so its port, encryption and certificate check must be sent with the new one" };
    for (const partial of [fields, { ...fields, port: 1433 }, { ...fields, port: 1433, encrypt: true }, { ...fields, encrypt: true, trustServerCertificate: false }]) {
      expect(app.hostSources.keepSecret(ADMIN, settingsEdit, "password", "new-Synthetic-pass", partial, undefined), JSON.stringify(partial)).toEqual(unkept);
    }
    const named = app.hostSources.keepSecret(ADMIN, settingsEdit, "password", "new-Synthetic-pass", { ...fields, port: 1433, encrypt: true, trustServerCertificate: false }, undefined) as { ref: string };
    expect(app.ledger!.boundTo(named.ref)).toEqual({ kind: "sql", owner: connector.id, host: "sql.clinic.test", port: 1433, database: "Reporting", username: "reader", encrypt: true, trustServerCertificate: false });
    // A row holding the password this server kept for it, as it was kept: the edit still keeps what it leaves out.
    unscoped(here.platform.db).run("UPDATE sql_connectors SET credential_ref = ?, port = 1433, encrypt = 1, trust_server_certificate = 0 WHERE id = ?", stored, connector.id);
    const partial = app.hostSources.keepSecret(ADMIN, settingsEdit, "password", "newer-Synthetic-pass", fields, undefined) as { ref: string };
    expect(app.ledger!.boundTo(partial.ref)).toMatchObject({ port: 1433, encrypt: true, trustServerCertificate: false });
  });

  it("binds a kept password to a Settings → Databases edit only under the name it was kept for", async () => {
    world = await platformWorld();
    const { app, here, connector } = world;
    const spare = here.platform.sql.saveConnector({ name: "Spare", host: "sql-b.clinic.test", database: "Spare", username: "reader", password: "spare-Synthetic-pass" }, here.people.admin);
    const stored = here.platform.sql.credentialRefOf(connector.id)!;
    const spareRef = here.platform.sql.credentialRefOf(spare.id)!;
    app.ledger!.bind(stored, sqlSecretOwner(connector), "reporting");
    app.ledger!.bind(spareRef, sqlSecretOwner(spare), spare.slug);
    const edit = (slug: string) => ({ form: "database", fields: ["password"], owner: { connectorSlug: slug }, replaces: { connectorSlug: slug } } as const);
    const other = { refused: "this server kept the connection's password under another name, so send the password again" };
    // The store's writer swaps the names: "reporting" now says the other connection, whose password the edit would move.
    const rename = (id: string, slug: string) => unscoped(here.platform.db).run("UPDATE sql_connectors SET slug = ? WHERE id = ?", slug, id);
    rename(connector.id, "old-reporting");
    rename(spare.id, "reporting");
    const bound = app.ledger!.boundTo(spareRef);
    expect(app.hostSources.rebindSecret(ADMIN, edit("reporting"), { server: "sql.clinic.test", database: "Reporting", user: "reader" })).toEqual(other);
    expect(app.ledger!.boundTo(spareRef)).toEqual(bound);
    rename(spare.id, spare.slug);
    rename(connector.id, "reporting");
    // Under its own name it follows the edit, a new name included, which the next edit must then use; kept through a restart.
    expect(app.hostSources.rebindSecret(ADMIN, edit("reporting"), { name: "ledger", server: "sql.clinic.test", database: "Reporting", user: "reader" })).toEqual({});
    rename(connector.id, "ledger");
    expect(reopen().host.ledger!.nameOf(stored)).toBe("ledger");
    expect(app.hostSources.rebindSecret(ADMIN, edit("ledger"), { server: "sql.clinic.test", database: "Reporting", user: "reader" })).toEqual({});
    // The platform's own routes name a connection by its id: no name sent keeps the one recorded.
    const byId = { form: "connector", fields: ["password"], owner: { connector: connector.id }, replaces: { connector: connector.id } } as const;
    expect(app.hostSources.rebindSecret(ADMIN, byId, { name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader" })).toEqual({});
    expect(app.ledger!.nameOf(stored)).toBe("ledger");
    const created = app.hostSources.keepSecret(ADMIN, CREATING, "password", "x-Synthetic-pass", NEW_CONNECTION, "sc_new") as { ref: string };
    expect(app.ledger!.nameOf(created.ref)).toBe("new");
    app.hostSources.releaseKept([created.ref]);
    expect(app.ledger!.nameOf(created.ref)).toBeNull();
  });

  it("calls a webhook only for the action as it was approved: its tool, its request and who asked (C)", async () => {
    world = await platformWorld();
    const { app, here, hooks, tool } = world;
    const alice = here.people.alice;
    const other = here.platform.actions.saveTool({ name: "Paging", kind: "webhook", url: tool.url! }, here.people.admin);
    const approved = async () => {
      const action = world!.executingAction(alice, alice, false);
      expect(await app.hostSources.approveAction(ALICE, action)).toEqual({});
      return action;
    };
    const payload = await approved();
    expect(app.ledger!.approval(payload)).toEqual({ by: principalLabel(alice), tool: tool.id, request: expect.stringMatching(/^[\w-]{43}$/u), at: expect.any(Number) });
    const original = unscoped(here.platform.db).get<{ request_json: string }>("SELECT request_json FROM action_receipts WHERE id = ?", payload)!.request_json;
    unscoped(here.platform.db).run("UPDATE action_receipts SET request_json = json_set(request_json, '$.payload', json('{\"transfer\":999}')) WHERE id = ?", payload);
    const toolSwapped = await approved();
    unscoped(here.platform.db).run("UPDATE action_receipts SET tool_id = ? WHERE id = ?", other.id, toolSwapped);
    const askerSwapped = await approved();
    unscoped(here.platform.db).run("UPDATE action_receipts SET requested_by = ? WHERE id = ?", principalLabel(here.people.bob), askerSwapped);
    for (const action of [payload, toolSwapped, askerSwapped]) {
      expect(await app.hostSources.deliver(TICK, action)).toEqual(CHANGED);
      expect(await app.hostSources.deliver({ kind: "tick", tick: "start" }, action)).toEqual(CHANGED);
    }
    // Approving it again records nothing new.
    expect(await app.hostSources.approveAction(ALICE, payload)).toEqual(CHANGED);
    expect(await app.hostSources.approveAction(ALICE, toolSwapped)).toEqual(CHANGED);
    expect(await app.hostSources.approveAction(ALICE, askerSwapped)).toEqual({ refused: "only the person who asked, or an administrator, decides this action" });
    expect(await app.hostSources.approveAction(ADMIN, askerSwapped)).toEqual({ refused: "not an action this person approved" });
    expect(await app.hostSources.deliver({ kind: "request", auth: ALICE }, payload)).toEqual(CHANGED);
    expect(hooks).toHaveLength(0);
    // The row read to send is the row checked: one changed between the check and the read is not sent either.
    expect(await app.platform.actions.deliverExecuting(toolSwapped, app.ledger!.approval(payload)!)).toEqual({ error: "This action is not the one that was approved." });
    expect(hooks).toHaveLength(0);
    // As it was approved again: sent, as approved.
    unscoped(here.platform.db).run("UPDATE action_receipts SET request_json = ? WHERE id = ?", original, payload);
    expect(await app.hostSources.deliver(TICK, payload)).toEqual({ status: 200 });
    expect(JSON.parse(hooks[0]!.body)).toMatchObject({ id: payload, tool: "Ticketing", payload: { n: 1 }, requestedBy: principalLabel(alice) });
  });

  it("in a shared clinic, records no administrator's approval of someone else's action (D)", async () => {
    world = await platformWorld();
    const { here, hooks } = world;
    const { host: clinic } = reopen({ ownOnly: () => true });
    try {
      const notTheirs = { refused: "in a shared clinic only the person who asked approves their action" };
      const action = world.executingAction(here.people.alice, here.people.admin, false);
      expect(await clinic.hostSources.approveAction(ADMIN, action)).toEqual(notTheirs);
      expect(await clinic.hostSources.deliver({ kind: "request", auth: ADMIN }, action)).toEqual(notTheirs);
      expect(clinic.ledger!.approval(action)).toBeNull();
      expect(await clinic.hostSources.deliver(TICK, action)).toEqual({ refused: "this server saw nobody approve this action" });
      expect(hooks).toHaveLength(0);
      // Its asker approves their own; outside a shared clinic an administrator approves anyone's.
      const asker = world.app.principalOf(ALICE);
      const own = world.executingAction(asker, asker, false);
      expect(await clinic.hostSources.approveAction(ALICE, own)).toEqual({});
      const anyone = world.executingAction(here.people.alice, here.people.admin, false);
      expect(await world.app.hostSources.approveAction(ADMIN, anyone)).toEqual({});
    } finally {
      clinic.platform.close();
    }
  });

  it("answers nothing from a record it cannot read, one of its two files without the other, and never writes over it (E)", async () => {
    world = await platformWorld();
    const { here, hooks, connector } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    expect(await world.app.hostSources.deliver({ kind: "request", auth: ALICE }, action)).toEqual({ status: 200 });
    const file = join(world.dataDir, PLATFORM_LEDGER_FILE);
    const log = join(world.dataDir, PLATFORM_DELIVERIES_FILE);
    const record = readFileSync(file, "utf8");
    const delivered = readFileSync(log, "utf8");
    expect(delivered.trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([[action], [action, 200]]);
    const spoiled: Array<[string, () => void]> = [
      ["a torn record", () => writeFileSync(file, record.slice(0, 20))],
      ["an empty record", () => writeFileSync(file, "")],
      ["another version", () => writeFileSync(file, JSON.stringify({ ...JSON.parse(record) as object, version: 2 }))],
      ["an approval without its terms", () => writeFileSync(file, JSON.stringify({ ...JSON.parse(record) as object, approvals: [[action, { by: "x", at: 1 }]] }))],
      ["a torn log", () => writeFileSync(log, `${delivered}["act_`)],
      ["a log whose last line lost its end", () => writeFileSync(log, `${delivered}["${action}"]`)],
      ["a log line that is not a try", () => writeFileSync(log, `${delivered}{"a":1}\n`)],
      ["no log", () => rmSync(log)],
      ["no record", () => rmSync(file)],
    ];
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
    for (const [name, spoil] of spoiled) {
      writeFileSync(file, record);
      writeFileSync(log, delivered);
      spoil();
      const left = [read(file), read(log)];
      const { host, warned } = reopen();
      try {
        expect(host.ledger!.lost, name).toEqual(expect.any(String));
        expect(warned.join("\n"), name).toMatch(/record is lost/u);
        expect(await host.hostSources.deliver({ kind: "request", auth: ALICE }, action), name).toEqual(LOST);
        expect(await host.hostSources.deliver(TICK, action), name).toEqual(LOST);
        expect(await host.hostSources.approveAction(ALICE, action), name).toEqual(LOST);
        expect(host.hostSources.keepSecret(OWNER, CREATING, "password", "x-Synthetic-pass", NEW_CONNECTION, "sc_new"), name).toEqual(LOST);
        expect(host.hostSources.removeSecret(OWNER, { connector: connector.id }, here.platform.sql.credentialRefOf(connector.id)!, "replaced"), name).toEqual(LOST);
        expect(host.platform.sql.connector(connector.id)?.hasCredential, name).toBe(false);
        expect(host.witnessRun("run_x", here.people.alice, "orchestrator", ["sql-bot"]), name).toMatch(/record is lost/u);
        expect(() => host.ledger!.attempted(action), name).toThrow(PlatformLedgerLost);
        // Asked directly, it knows nothing but that nothing more may be tried.
        expect([host.ledger!.delivery(action), host.ledger!.approval(action), host.ledger!.run("run_x")], name).toEqual([{ attempts: DELIVERY_ATTEMPTS_MAX }, null, null]);
        expect(() => host.connectorWrites!.keep("sc_x", { name: "x", host: "sql.clinic.test", database: "D", username: "u" }, "pw"), name).toThrow(PlatformLedgerLost);
        expect([read(file), read(log)], name).toEqual(left);
      } finally {
        host.platform.close();
      }
    }
    expect(hooks).toHaveLength(1);
    // Both moved aside: a new record, made whole at once.
    rmSync(file, { force: true });
    rmSync(log, { force: true });
    const { host } = reopen();
    try {
      expect(host.ledger!.lost).toBeNull();
      expect([read(file) !== null, read(log)]).toEqual([true, ""]);
    } finally {
      host.platform.close();
    }
  });

  it("never calls a delivered webhook again, however many approvals and deliveries came after it, across restarts (E)", async () => {
    world = await platformWorld();
    const { here, hooks } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    expect(await world.app.hostSources.deliver({ kind: "request", auth: ALICE }, action)).toEqual({ status: 200 });
    const busy = createPlatformLedger(join(world.dataDir, PLATFORM_LEDGER_FILE), { max: 3 });
    for (let i = 0; i < 5; i++) {
      busy.approve(`act_more_${i}`, { by: "x", tool: "tool_x", request: "r" });
      busy.attempted(`act_more_${i}`);
      busy.delivered(`act_more_${i}`, 200);
    }
    // Its approval was let go (the oldest first), its delivery never is.
    expect(busy.approval(action)).toBeNull();
    expect(busy.delivery(action)).toEqual({ attempts: 1, status: 200 });
    const { host } = reopen();
    try {
      expect(host.ledger!.delivery(action)).toEqual({ attempts: 1, status: 200 });
      // Its requester approves it again: the approval is recorded anew, and the answer is the one recorded.
      expect(await host.hostSources.deliver({ kind: "request", auth: ALICE }, action)).toEqual({ status: 200 });
      expect(await host.hostSources.deliver(TICK, action)).toEqual({ status: 200 });
      expect(hooks).toHaveLength(1);
    } finally {
      host.platform.close();
    }
  });

  it("lets an entry kept for a request go once it ended, unless a connection or tool holds it then (F)", async () => {
    world = await platformWorld();
    const { app, here, connector, tool, vault } = world;
    const unsaved = app.hostSources.keepSecret(OWNER, CREATING, "password", "Unsaved-Synthetic-pass", NEW_CONNECTION, "sc_unsaved") as { ref: string };
    const connection = app.hostSources.keepSecret(OWNER, CREATING, "password", "Saved-Synthetic-pass", NEW_CONNECTION, "sc_saved") as { ref: string };
    const signing = app.hostSources.keepSecret(OWNER, { form: "tool", fields: ["signingSecret"] }, "signingSecret", SIGNING_SECRET,
      { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" }, "tool_saved") as { ref: string };
    // The app saved two of them; the third write never landed.
    unscoped(here.platform.db).run("UPDATE sql_connectors SET credential_ref = ? WHERE id = ?", connection.ref, connector.id);
    unscoped(here.platform.db).run("UPDATE task_tools SET config_json = json_set(config_json, '$.secretRef', ?) WHERE id = ?", signing.ref, tool.id);
    app.hostSources.releaseKept([unsaved.ref, connection.ref, signing.ref]);
    expect(vault.secrets.read(unsaved.ref)).toBeNull();
    expect(app.ledger!.boundTo(unsaved.ref)).toBeNull();
    expect(vault.secrets.read(connection.ref)).toBe("Saved-Synthetic-pass");
    expect(app.ledger!.boundTo(connection.ref)).toMatchObject({ owner: "sc_saved" });
    expect(vault.secrets.read(signing.ref)).toBe(SIGNING_SECRET);
    expect(app.ledger!.boundTo(signing.ref)).toMatchObject({ owner: "tool_saved" });
  });

  it("reads an entry only for the connection or tool whose id it was kept for", async () => {
    world = await platformWorld();
    const { app, here, connector, tool } = world;
    app.ledger!.bind(here.platform.sql.credentialRefOf(connector.id)!, { ...sqlSecretOwner(here.platform.sql.connector(connector.id)!), owner: "sc_other" });
    app.ledger!.bind(here.platform.actions.secretRefOf(tool.id)!, toolSecretOwner({ id: "tool_other", url: tool.url }));
    expect(app.platform.sql.connector(connector.id)?.hasCredential).toBe(false);
    expect(app.platform.actions.tool(tool.id)?.hasSigningSecret).toBe(false);
  });

  it("keeps nothing for an edit of a connection or tool that is not there", async () => {
    world = await platformWorld();
    const { app, vault } = world;
    const entries = vault.secrets.values.size;
    const missing = { refused: "no such SQL connection or task tool" };
    expect(app.hostSources.keepSecret(OWNER, { form: "tool", fields: ["signingSecret"], owner: { tool: "tool_missing" } }, "signingSecret", SIGNING_SECRET,
      { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" }, undefined)).toEqual(missing);
    expect(app.hostSources.keepSecret(OWNER, { form: "connector", fields: ["password"], owner: { connector: "sc_missing" }, replaces: { connector: "sc_missing" } }, "password",
      "x-Synthetic-pass", NEW_CONNECTION, undefined)).toEqual(missing);
    expect(app.hostSources.rebindSecret(OWNER, { form: "tool", fields: ["signingSecret"], owner: { tool: "tool_missing" } }, { name: "Paging", kind: "webhook", url: "https://hooks.clinic.test/p" })).toEqual(missing);
    expect(vault.secrets.values.size).toBe(entries);
  });

  it("calls one action's webhook once at a time", async () => {
    world = await platformWorld();
    const { app, here, hooks } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    const answers = await Promise.all([app.hostSources.deliver(TICK, action), app.hostSources.deliver(TICK, action)]);
    expect(answers).toContainEqual({ status: 200 });
    expect(answers).toContainEqual({ error: "This action's webhook is being called." });
    expect(hooks).toHaveLength(1);
  });

  it("names a kept entry within the Vault's longest name", async () => {
    world = await platformWorld();
    const dir = mkdtempSync(join(tmpdir(), "omb-platform-names-"));
    dirs.push(dir);
    const vault = new VaultStore({ dataDir: dir });
    const { host } = reopen({ vault });
    try {
      const kept = host.hostSources.keepSecret(OWNER, { form: "tool", fields: ["signingSecret"] }, "signingSecret", SIGNING_SECRET,
        { name: "T".repeat(100), kind: "webhook", url: "https://hooks.clinic.test/p", signingSecret: "•" }, "tool_long") as { ref: string };
      const name = vault.secret(kept.ref)!.name;
      expect(name.length).toBe(VAULT_SECRET_NAME_MAX);
      expect(name).toBe(`Task tool: ${"T".repeat(VAULT_SECRET_NAME_MAX - 11)}`);
    } finally {
      host.platform.close();
    }
  });

  it("runs a tick's step for the person and under the versions this server saw its run start with, whatever the store says now", async () => {
    world = await platformWorld();
    const { app, driver, here, mapping, connector } = world;
    // A view filtered by the person the run is for.
    unscoped(here.platform.db).run(`UPDATE sql_mapping_sets SET definition_json = replace(definition_json, '"source":"workspace"', '"source":"person_email"') WHERE id = ?`, mapping.id);
    const run = world.leasedSqlStep(here.people.alice);
    unscoped(here.platform.db).run("UPDATE workflow_runs SET principal_json = ? WHERE id = ?", JSON.stringify(here.people.bob), run);
    expect(await app.hostSources.sqlRun(TICK, { run, step: "q" })).toMatchObject({ outcome: "allowed" });
    expect(driver.calls.at(-1)!.parameters).toEqual({ rf_dbo_vw_deliverydaily: "alice@clinic.test" });
    // A version published after the run started reads more rows, and the store's pins follow it: the step keeps the
    // version it was seen to start under.
    here.publish("sql-bot", (config) => {
      config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
      Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"], maxRows: 7 });
      config.access = { everyone: true, teams: [], people: [] };
    }, "analytics");
    expect(app.platform.authorizer.grantsFor(here.people.alice, "sql-bot")?.sql).toMatchObject({ maxRows: 7 });
    unscoped(here.platform.db).run("UPDATE workflow_runs SET pinned_json = '{}' WHERE id = ?", run);
    expect(await app.hostSources.sqlRun(TICK, { run, step: "q" })).toMatchObject({ outcome: "allowed" });
    expect(driver.calls).toHaveLength(2);
    expect(driver.calls.map(({ sql }) => /TOP \((\d+)\)/u.exec(sql)?.[1])).toEqual(["200", "200"]);
  });

  it("keeps no password for an old connection it cannot save", async () => {
    world = await platformWorld();
    const { app, vault } = world;
    const entries = vault.secrets.values.size;
    expect(() => app.connectorWrites!.keep("sc_x", { name: "", host: "sql.clinic.test", database: "D", username: "u" }, "pw-Synthetic")).toThrow(/cannot be saved/u);
    expect(vault.secrets.values.size).toBe(entries);
  });
});

describe("the second verification's findings", () => {
  const NOT_THEIRS = { refused: "in a shared clinic only the person who asked approves their action" };
  /** The store's writer names who asked an action, in each of the two columns that say it. */
  const asAsked = (action: string, principal: Principal, requestedBy = principalLabel(principal)) =>
    unscoped(world!.here.platform.db).run("UPDATE action_receipts SET principal_json = ?, requested_by = ? WHERE id = ?", JSON.stringify(principal), requestedBy, action);
  /** Runs `change` once, after the `reads`th row `host` reads from `table`: the store's writer, between two reads. */
  const changeBetweenReads = (host: ReturnType<typeof reopen>["host"], table: string, reads: number, change: () => void) => {
    const db = host.platform.db;
    const read = db.get.bind(db);
    let seen = 0;
    db.get = ((sql: string, ...params: Parameters<typeof read>[1][]) => {
      const row = read(sql, ...params);
      if (sql.includes(`FROM ${table}`) && ++seen === reads) change();
      return row;
    }) as typeof db.get;
    return () => { db.get = read; };
  };

  it("takes whose action it is from both columns that say it, which must agree (D)", async () => {
    world = await platformWorld();
    const { here, hooks } = world;
    const { host: clinic } = reopen({ ownOnly: () => true });
    try {
      const alice = here.people.alice;
      const admin = clinic.principalOf(ADMIN);
      const asker = clinic.principalOf(ALICE);
      // The administrator in `principal_json`, Alice still in `requested_by`, which the webhook sends.
      const forged = world.executingAction(alice, admin, false);
      asAsked(forged, admin, principalLabel(alice));
      // The administrator's id under Alice's address: the two columns agree, and neither is the administrator's alone.
      const halves = world.executingAction(alice, admin, false);
      asAsked(halves, { ...admin, email: alice.email });
      // Alice's address under another id: not the person the route would decide it for.
      const otherId = world.executingAction(asker, asker, false);
      asAsked(otherId, { ...asker, id: here.people.bob.id });
      for (const [auth, action] of [[ADMIN, forged], [ADMIN, halves], [ALICE, otherId]] as const) {
        expect(await clinic.hostSources.approveAction(auth, action)).toEqual(NOT_THEIRS);
        expect(await clinic.hostSources.deliver({ kind: "request", auth }, action)).toEqual(NOT_THEIRS);
        expect(clinic.ledger!.approval(action)).toBeNull();
        expect(await clinic.hostSources.deliver(TICK, action)).toEqual({ refused: "this server saw nobody approve this action" });
      }
      // Outside a shared clinic, an administrator approves anyone's action, but not one whose two columns disagree.
      const { app } = world;
      const split = world.executingAction(alice, admin, false);
      asAsked(split, here.people.bob, principalLabel(alice));
      expect(await app.hostSources.approveAction(ADMIN, split)).toEqual(CHANGED);
      expect(app.ledger!.approval(split)).toBeNull();
      const swapped = world.executingAction(alice, admin, false);
      asAsked(swapped, alice, principalLabel(admin));
      expect(await app.hostSources.approveAction(ADMIN, swapped)).toEqual(CHANGED);
      // Nor one whose columns come to disagree after its approval.
      const later = world.executingAction(alice, admin, false);
      expect(await app.hostSources.approveAction(ADMIN, later)).toEqual({});
      asAsked(later, here.people.bob, principalLabel(alice));
      expect(await app.hostSources.deliver(TICK, later)).toEqual(CHANGED);
      expect(await app.platform.actions.deliverExecuting(later, app.ledger!.approval(later)!)).toEqual({ error: "This action is not the one that was approved." });
      expect(hooks).toHaveLength(0);
    } finally {
      clinic.platform.close();
    }
  });

  it("decides and records an approval from one read of the action, whatever is written between reads (D)", async () => {
    world = await platformWorld();
    const { here, hooks } = world;
    const { host: clinic } = reopen({ ownOnly: () => true });
    try {
      const admin = clinic.principalOf(ADMIN);
      for (const reads of [1, 2]) {
        // Written as the administrator's own when first read, as Alice's own right after.
        const action = world.executingAction(here.people.alice, admin, false);
        asAsked(action, admin);
        const restore = changeBetweenReads(clinic, "action_receipts", reads, () => asAsked(action, here.people.alice));
        await clinic.hostSources.approveAction(ADMIN, action);
        restore();
        asAsked(action, here.people.alice);
        expect(await clinic.hostSources.deliver(TICK, action)).not.toHaveProperty("status");
      }
      // The id as well: another person's under the administrator's name when first read, the administrator's right after.
      const halves = world.executingAction(here.people.alice, admin, false);
      asAsked(halves, { ...admin, id: here.people.alice.id });
      const restore = changeBetweenReads(clinic, "action_receipts", 1, () => asAsked(halves, admin));
      expect(await clinic.hostSources.approveAction(ADMIN, halves)).toEqual(NOT_THEIRS);
      restore();
      expect(clinic.ledger!.approval(halves)).toBeNull();
      expect(hooks).toHaveLength(0);
    } finally {
      clinic.platform.close();
    }
  });

  it("calls a webhook only of the tool as it was approved: its name, kind, address and signing secret", async () => {
    world = await platformWorld();
    const { app, here, hooks, tool } = world;
    const alice = here.people.alice;
    const row = () => unscoped(here.platform.db).get<{ name: string; kind: string; config_json: string }>("SELECT name, kind, config_json FROM task_tools WHERE id = ?", tool.id)!;
    const signed = row();
    const set = (to: typeof signed) => unscoped(here.platform.db).run("UPDATE task_tools SET name = ?, kind = ?, config_json = ? WHERE id = ?", to.name, to.kind, to.config_json, tool.id);
    const config = JSON.parse(signed.config_json) as { url: string; secretRef: string };
    const unsigned = { ...signed, config_json: JSON.stringify({ url: config.url }) };
    const elsewhere = `${config.url}-elsewhere`;
    const changes: Array<[string, typeof signed, typeof signed]> = [
      ["renamed", signed, { ...signed, name: "Renamed" }],
      ["another kind", signed, { ...signed, kind: "follow_up" }],
      ["secret dropped", signed, unsigned],
      ["secret dropped and repointed", signed, { ...signed, config_json: JSON.stringify({ url: elsewhere }) }],
      ["another secret", signed, { ...signed, config_json: JSON.stringify({ ...config, secretRef: "secret-other" }) }],
      ["unsigned, repointed", unsigned, { ...signed, config_json: JSON.stringify({ url: elsewhere }) }],
    ];
    for (const [change, before, after] of changes) {
      set(before);
      const action = world.executingAction(alice, alice, false);
      expect(await app.hostSources.approveAction(ALICE, action), change).toEqual({});
      set(after);
      expect(await app.hostSources.deliver(TICK, action), change).toEqual(CHANGED);
      // The row read to send is the row checked.
      expect(await app.platform.actions.deliverExecuting(action, app.ledger!.approval(action)!), change).toEqual({ error: "This action is not the one that was approved." });
      expect(await app.hostSources.approveAction(ALICE, action), change).toEqual(CHANGED);
      expect(app.ledger!.delivery(action), change).toEqual({ attempts: 0 });
    }
    expect(hooks).toHaveLength(0);
    // One read of the tool is checked and sent: what is written after it is not.
    set(signed);
    const action = world.executingAction(alice, alice);
    const restore = changeBetweenReads(app, "task_tools", 1, () => set({ ...signed, name: "Renamed" }));
    expect(await app.platform.actions.deliverExecuting(action, app.ledger!.approval(action)!)).toEqual({ status: 200 });
    restore();
    expect(JSON.parse(hooks[0]!.body)).toMatchObject({ tool: "Ticketing" });
    expect(hooks[0]!.headers["x-clinicle-signature"]).toMatch(/^sha256=/u);
  });

  it("never calls a delivered webhook again in this server, though its answer could not be written down (E)", async () => {
    world = await platformWorld();
    const { app, here, hooks, dataDir } = world;
    const action = world.executingAction(here.people.alice, here.people.alice);
    const log = join(dataDir, PLATFORM_DELIVERIES_FILE);
    // The try is written before the call; the answer's line then cannot be (a full disk, a lost permission).
    const pending = app.hostSources.deliver(TICK, action);
    chmodSync(log, 0o400);
    await expect(pending).rejects.toThrow(/EACCES/u);
    chmodSync(log, 0o600);
    expect(await app.hostSources.deliver(TICK, action)).toEqual({ status: 200 });
    expect(await app.hostSources.deliver({ kind: "request", auth: ALICE }, action)).toEqual({ status: 200 });
    expect(hooks).toHaveLength(1);
  });
});

describe("this server's record", () => {
  const ledgerIn = (max = 2) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-platform-ledger-"));
    dirs.push(dir);
    const file = join(dir, PLATFORM_LEDGER_FILE);
    return { file, dir, open: () => createPlatformLedger(file, { max, now: () => 7 }) };
  };
  const witnessed = { principal: { workspaceId: "ws", kind: "person" as const, id: "p", email: "p@clinic.test", admin: false }, orchestrator: "o", pinned: { o: 1 } };

  it("keeps runs and approvals to its cap, the oldest let go first, each refreshed when set again", () => {
    const { open } = ledgerIn();
    const ledger = open();
    for (const run of ["r1", "r2", "r3"]) ledger.witnessRun(run, witnessed);
    expect(["r1", "r2", "r3"].map((run) => ledger.run(run) !== null)).toEqual([false, true, true]);
    ledger.witnessRun("r2", witnessed);
    ledger.witnessRun("r4", witnessed);
    expect(["r2", "r3", "r4"].map((run) => ledger.run(run) !== null)).toEqual([true, false, true]);
    for (const action of ["a1", "a2", "a3"]) expect(ledger.approve(action, { by: "x", tool: "t", request: action })).toBe(true);
    expect(["a1", "a2", "a3"].map((action) => ledger.approval(action)?.request ?? null)).toEqual([null, "a2", "a3"]);
    // Approved again: only on the same terms, which change nothing.
    expect(ledger.approve("a3", { by: "y", tool: "t", request: "other" })).toBe(false);
    expect(ledger.approve("a3", { by: "y", tool: "other", request: "a3" })).toBe(false);
    expect(ledger.approve("a3", { by: "y", tool: "t", request: "a3" })).toBe(true);
    expect(ledger.approval("a3")).toEqual({ by: "x", tool: "t", request: "a3", at: 7 });
    const again = open();
    expect([again.run("r2")?.at, again.run("r3"), again.approval("a2")?.request]).toEqual([7, null, "a2"]);
  });

  it("caps the runs with nothing pinned apart, so ones that never started push no live run out", () => {
    const { open } = ledgerIn(2);
    const ledger = open();
    const unstarted = { ...witnessed, pinned: {} };
    ledger.witnessRun("live1", witnessed);
    ledger.witnessRun("live2", witnessed);
    for (const run of ["u1", "u2", "u3"]) ledger.witnessRun(run, unstarted);
    expect(["live1", "live2", "u1", "u2", "u3"].map((run) => ledger.run(run) !== null)).toEqual([true, true, false, true, true]);
    // Recorded before its start, then as not started: the first takes one live run's place, the rest none.
    for (const run of ["f1", "f2", "f3"]) {
      ledger.witnessRun(run, witnessed);
      ledger.witnessRun(run, unstarted);
    }
    expect(ledger.run("live2")).not.toBeNull();
    ledger.witnessRun("live3", witnessed);
    ledger.witnessRun("live4", witnessed);
    expect(["live2", "live3", "live4", "f2", "f3"].map((run) => ledger.run(run) !== null)).toEqual([false, true, true, true, true]);
    // However large the cap of live runs, few of the others are kept.
    const roomy = createPlatformLedger(ledgerIn().file, { max: PLATFORM_UNPINNED_RUNS_MAX + 50 });
    for (let i = 0; i <= PLATFORM_UNPINNED_RUNS_MAX; i++) roomy.witnessRun(`u${i}`, unstarted);
    expect([roomy.run("u0"), roomy.run("u1")?.pinned]).toEqual([null, {}]);
  });

  it("starts again after a stop between the making of its two files, and loses a record that held anything", () => {
    const { open, dir } = ledgerIn();
    const log = join(dir, PLATFORM_DELIVERIES_FILE);
    open();
    rmSync(log);
    expect(open().lost).toBeNull();
    expect(existsSync(log)).toBe(true);
    open().witnessRun("r1", witnessed);
    rmSync(log);
    expect(open().lost).toMatch(/is missing beside/u);
    expect(existsSync(log)).toBe(false);
  });

  it("keeps every webhook try and answer, never letting one go, and reads them back after a restart", () => {
    const { open } = ledgerIn(1);
    const ledger = open();
    ledger.attempted("x");
    ledger.attempted("x");
    ledger.delivered("x", 201);
    ledger.delivered("y", 200);
    for (let i = 0; i < 4; i++) ledger.attempted(`z${i}`);
    expect([ledger.delivery("x"), ledger.delivery("y"), ledger.delivery("z0"), ledger.delivery("new")]).toEqual([
      { attempts: 2, status: 201 }, { attempts: 0, status: 200 }, { attempts: 1 }, { attempts: 0 },
    ]);
    const again = open();
    expect([again.delivery("x"), again.delivery("y"), again.delivery("z3")]).toEqual([{ attempts: 2, status: 201 }, { attempts: 0, status: 200 }, { attempts: 1 }]);
    again.attempted("x");
    expect(open().delivery("x")).toEqual({ attempts: 3, status: 201 });
  });
});
