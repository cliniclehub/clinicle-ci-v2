// A store this server wrote ("here"), with a SQL agent over an approved connection, an orchestrator, a webhook tool
// and synthetic people, and the same data folder opened by a host in "app" mode, as while the Python app writes it.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { platformDbPath } from "../agent-platform/db.ts";
import { memorySecrets, platformFixture, recordingDriver, unscoped } from "../agent-platform/platform.testkit.ts";
import { principalLabel, type Principal } from "../agent-platform/principal.ts";
import { sqlSecretOwner, toolSecretOwner } from "../agent-platform/secret-owner.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import type { PlatformTick, PlatformTickOutcome } from "../python-app/platform-ticks.ts";
import type { PlatformWriterClient } from "../python-app/platform-writer.ts";
import type { RequestAuth } from "../request-auth.ts";
import { requestBody } from "../testing/request-body.ts";
import type { VaultStore } from "../vault-store.ts";
import { createAgentPlatformHost } from "./agent-platform-host.ts";

/** platform.testkit.ts sqlSetup's password. */
export const SQL_PASSWORD = "s3cret-pass";
export const SIGNING_SECRET = "Synthetic-signing-secret-0042";
export const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
export const sessionOf = (email: string, admin = false): RequestAuth => ({
  kind: "session", via: "cookie", scopes: admin ? ["admin", "client"] : ["client"],
  session: { id: `s-${email}`, email, membershipAuthority: "local" },
} as unknown as RequestAuth);

export interface WriterCall { op: string; fields: unknown }

/** The writer RPC and the ticks, kept as they were asked. */
export function recordingWrites(): { writes: PlatformWriterClient; ticks: { tick(kind: PlatformTick, fields?: Record<string, unknown>): Promise<PlatformTickOutcome>; start(): void }; calls: WriterCall[] } {
  const calls: WriterCall[] = [];
  const keep = (op: string) => async (...fields: unknown[]) => { calls.push({ op, fields: fields.length === 1 ? fields[0] : fields }); };
  return {
    calls,
    writes: {
      forgetBot: keep("forget-bot"), sqlAgentDraft: keep("sql-agent-draft"), personLeft: keep("person-left"), audit: keep("audit"),
      saveConnector: async (save) => { calls.push({ op: "save-connector", fields: save }); return null; },
      whenReady: async () => true,
    },
    ticks: {
      tick: async (kind, fields) => { calls.push({ op: `tick:${kind}`, fields: fields ?? {} }); return { ran: true, more: false }; },
      start: () => { calls.push({ op: "ticks-start", fields: {} }); },
    },
  };
}

/** A Vault over the fixture's secrets, as the host takes one. */
export function memoryVault(secrets = memorySecrets()) {
  const vault = {
    saveSecret: ({ name, value }: { name: string; value: string }) => ({ id: secrets.save(name, value) }),
    addSecret: ({ name, value }: { name: string; value: string }) => ({ id: secrets.save(name, value) }),
    secret: (id: string) => { const value = secrets.read(id); return value === null ? null : { value }; },
    removeSecret: (id: string) => { secrets.remove(id); },
  } as unknown as Pick<VaultStore, "saveSecret" | "addSecret" | "secret" | "removeSecret">;
  return Object.assign(vault, { secrets });
}

export async function platformWorld() {
  const hooks: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const server: Server = createServer(async (req, res) => {
    const body = await requestBody(req);
    hooks.push({ headers: req.headers, body });
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;

  const queue: Array<() => void> = [];
  const vault = memoryVault();
  const dataDir = mkdtempSync(join(tmpdir(), "omb-platform-world-"));
  const here = platformFixture({ database: platformDbPath(dataDir), dataDir, defer: (fn) => queue.push(fn), secrets: vault.secrets });
  here.platform.db.run("INSERT OR IGNORE INTO platform_meta (key, value) VALUES ('workspace_id', ?)", here.workspaceId);
  const { connector, mapping } = here.sqlSetup();
  const everyone = { everyone: true, teams: [], people: [] };
  here.publish("sql-bot", (config) => {
    config.capabilities.sqlKnowledge.mappingSetIds = [mapping.id];
    Object.assign(config.capabilities.sqlExecution, { connectorId: connector.id, mappingSetIds: [mapping.id], allowedObjects: ["dbo.vw_DeliveryDaily"] });
    config.access = everyone;
  }, "analytics");
  const tool = here.platform.actions.saveTool({ name: "Ticketing", kind: "webhook", url: `http://127.0.0.1:${port}/hook`, signingSecret: SIGNING_SECRET }, here.people.admin);
  here.publish("task-bot", (config) => { config.capabilities.taskExecution.toolIds = [tool.id]; config.access = everyone; }, "workflow");
  here.publish("orchestrator", (config) => {
    config.capabilities.delegation.agentIds = ["sql-bot", "task-bot"];
    config.capabilities.delegation.scope = "listed";
    config.access = everyone;
  }, "orchestrator");

  const owner = { ...here.people.owner, platformOwner: true as const };
  here.platform.builderPolicy.saveTemplates(owner, { revision: here.platform.builderPolicy.view(owner).revision, sqlAgentTemplate: true });
  const bots = [...here.bots.values()];
  const driver = recordingDriver();
  const recorded = recordingWrites();
  const hostDeps = {
    dataDir, bots: () => bots, bot: (id: string) => bots.find((bot) => bot.id === id), knowledge: createKnowledgeStore(dataDir), vault,
    teamPeople: () => null, sessions: () => [], signIn: () => ({ admins: ["admin@clinic.test"], members: ["alice@clinic.test", "bob@clinic.test"] }),
    shared: () => true, provenPerson: () => null, messagesFor: () => [], sqlDriver: driver,
  };
  const app = createAgentPlatformHost({ ...hostDeps, writer: "app", writes: recorded.writes, ticks: recorded.ticks, warn: () => {} });
  // The Vault entries this server kept while it wrote the store, bound to their rows as the move to the app binds them.
  const saved = here.platform.sql.connector(connector.id)!;
  app.ledger!.bind(here.platform.sql.credentialRefOf(connector.id)!, sqlSecretOwner(saved), saved.slug);
  app.ledger!.bind(here.platform.actions.secretRefOf(tool.id)!, toolSecretOwner(tool));

  /** A run of the orchestrator for `principal` whose SQL step the store's writer has leased; `seen`: this server saw it
   * start (the internal MCP route's start_workflow). */
  const leasedSqlStep = (principal: Principal, input: Record<string, unknown> = { sql: "SELECT Day, Delivered FROM dbo.vw_DeliveryDaily" }, seen = true) => {
    const run = here.platform.engine.start(principal, "orchestrator", { goal: "Synthetic", steps: [{ id: "q", agent_id: "sql-bot", kind: "sql_query", input }] });
    unscoped(here.platform.db).run("UPDATE workflow_steps SET status = 'running', attempts = 1, lease_until = ? WHERE run_id = ? AND step_id = 'q'", Date.now() + 60_000, run.id);
    if (seen && app.witnessRun(run.id, principal, "orchestrator", ["sql-bot"]) !== null) throw new Error("the run was not witnessed");
    return run.id;
  };
  /** A standalone action `decider` approved, which the writer marked executing; `seen`: this server saw the approval
   * (the approval question of the approve request). */
  const executingAction = (requester: Principal, decider: Principal, seen = true) => {
    const action = here.platform.actions.request(requester, "task-bot", tool.id, { title: "Open a ticket", detail: "Synthetic", payload: { n: 1 } });
    here.platform.actions.decide(action.id, decider, true);
    unscoped(here.platform.db).run("UPDATE action_receipts SET status = 'executing', attempts = attempts + 1 WHERE id = ?", action.id);
    if (seen) app.ledger!.approve(action.id, { by: principalLabel(decider), ...app.platform.actions.approvalTerms(action.id)! });
    return action.id;
  };

  return {
    dataDir, here, app, hostDeps, vault, driver, recorded, connector, mapping, tool, hooks, queue, leasedSqlStep, executingAction,
    close: async () => {
      app.platform.close();
      here.platform.close();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export type PlatformWorld = Awaited<ReturnType<typeof platformWorld>>;
