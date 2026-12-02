import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";

import { defaultCapabilityConfig, type BotCapabilityConfig, type BotType } from "../../shared/agent-platform.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import { type PlatformDb, scopedStatements } from "./db.ts";
import { createAgentPlatform, type AgentPlatform, type AgentPlatformDeps } from "./platform.ts";
import type { Principal } from "./principal.ts";
import type { SqlConnection, SqlDataRules, SqlDriver, SqlQueryResult } from "./sql-connectors.ts";
import type { JsonModel } from "./analytics/ollama.ts";
import { memoryVectorStore } from "./vector-store.testkit.ts";
import type { VectorStore } from "./vector-store.ts";

export interface DriverCall { sql: string; parameters: Record<string, string | number | null>; limits: { maxRows: number; timeoutMs: number }; connection: SqlConnection }

/** Records exactly what would reach SQL Server and answers with rows the test chose. */
export function recordingDriver(answer: (call: DriverCall) => SqlQueryResult = () => ({ columns: ["Day", "Delivered"], rows: [["2026-11-01", 97]], truncated: false })) {
  const calls: DriverCall[] = [];
  const driver: SqlDriver & { calls: DriverCall[]; fail?: Error } = {
    calls,
    async test() { return { serverVersion: "16.0 (fake)" }; },
    async discover() {
      return [{ name: "dbo.vw_DeliveryDaily", type: "view", columns: [{ name: "Day", type: "date" }, { name: "Delivered", type: "int" }, { name: "TenantId", type: "nvarchar" }] }];
    },
    async query(connection, sql, parameters, limits) {
      if (driver.fail) throw driver.fail;
      const call = { sql, parameters, limits, connection };
      calls.push(call);
      return answer(call);
    },
  };
  return driver;
}

export function memorySecrets() {
  const values = new Map<string, string>();
  let next = 0;
  return {
    values,
    save(_name: string, value: string) { const id = `secret-${++next}`; values.set(id, value); return id; },
    read: (id: string) => values.get(id) ?? null,
    remove: (id: string) => { values.delete(id); },
  };
}

/** A test's own look at the file: raw SQL on the store's handle, with no workspace filter, so a test can read, seed or change
 * what the checked `get`/`all`/`run` of a store would refuse (a table of another workspace, a child row, a whole table). */
export function unscoped(platform: PlatformDb) {
  return {
    get: <T>(sql: string, ...params: SQLInputValue[]) => platform.db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: SQLInputValue[]) => platform.db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: SQLInputValue[]) => platform.db.prepare(sql).run(...params),
  };
}

/** The same file as another workspace sees it (a store of workspace `workspaceId` on `platform`'s handle). */
export const asWorkspace = (platform: PlatformDb, workspaceId: string): PlatformDb => ({ ...platform, workspaceId, ...scopedStatements(platform.db, workspaceId) });

export const DOCS = {
  policy: "Message delivery requirements.\n\nEvery outbound clinical message must be delivered within 15 minutes. Delivery success must stay above 98 percent each day.\n\nFailed deliveries are retried three times.",
  hr: "Leave policy.\n\nStaff accrue two days of leave each month. Salary bands are confidential to the HR team.",
};

export function platformFixture(options: {
  database?: string; workspaceId?: string; defer?: (fn: () => void) => void; fetch?: typeof fetch; dataDir?: string; secrets?: ReturnType<typeof memorySecrets>;
  sqlDriver?: SqlDriver;
  now?: () => number;
  jsonModel?: JsonModel;
  answer?: (call: DriverCall) => SqlQueryResult;
  /** The vector database; absent, one in memory, so no test reaches a real Milvus by accident. */
  vectorStore?: VectorStore;
  vectorCollectionPrefix?: string;
  /** Let the semantic layer run its index queue by itself, as the running server does. */
  background?: boolean;
  dataRules?: SqlDataRules;
  usable?: (principal: Principal, botId: string) => boolean;
  ownOnly?: () => boolean;
  denied?: AgentPlatformDeps["denied"];
  granted?: AgentPlatformDeps["granted"];
  toolCreated?: AgentPlatformDeps["toolCreated"];
} = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "agent-platform-"));
  const bots = new Map<string, { id: string; name: string; description: string }>();
  const knowledge = createKnowledgeStore(dataDir);
  const secrets = options.secrets ?? memorySecrets();
  const driver = recordingDriver(options.answer);
  const workspaceId = options.workspaceId ?? "ws_test";
  const memoryVectors = options.vectorStore ? null : memoryVectorStore();
  const vectors: VectorStore = options.vectorStore ?? memoryVectors!;
  const messages = new Map<string, Array<{ role: string; at: number; text: string }>>();
  const listeners = new Set<() => void>();
  const platform: AgentPlatform = createAgentPlatform({
    changed: () => { for (const listener of listeners) listener(); },
    database: options.database ?? ":memory:",
    workspaceId,
    bots: { get: (id) => bots.get(id) ?? null },
    knowledge,
    libraryDocuments: (libraryBotId) => knowledge.list(libraryBotId),
    secrets,
    sqlDriver: options.sqlDriver ?? driver,
    ...(options.now ? { now: options.now } : {}),
    ...(options.jsonModel ? { jsonModel: options.jsonModel } : {}),
    recentMessages: (threadId, limit, since) => (messages.get(threadId) ?? []).filter(({ at }) => since === null || at >= since).slice(-limit),
    ...(options.defer ? { defer: options.defer } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    semanticRetry: { maxAttempts: 2, initialInterval: 1 },
    vectorStore: vectors, ...(options.vectorCollectionPrefix ? { vectorCollectionPrefix: options.vectorCollectionPrefix } : {}),
    ...(options.background ? { background: true } : {}),
    ...(options.dataRules ? { dataRules: options.dataRules } : {}),
    ...(options.usable ? { usable: options.usable } : {}),
    ...(options.ownOnly ? { ownOnly: options.ownOnly } : {}),
    ...(options.denied ? { denied: options.denied } : {}),
    ...(options.granted ? { granted: options.granted } : {}),
    ...(options.toolCreated ? { toolCreated: options.toolCreated } : {}),
  });
  const person = (email: string, admin = false): Principal => ({ workspaceId, kind: "person", id: `p_${email}`, email, admin });
  const people = {
    owner: { workspaceId, kind: "owner", id: "owner", email: null, admin: true } as Principal,
    admin: person("admin@clinic.test", true),
    alice: person("alice@clinic.test"),
    bob: person("bob@clinic.test"),
    carol: person("carol@clinic.test"),
    stranger: { workspaceId: "ws_other", kind: "person", id: "p_alice@clinic.test", email: "alice@clinic.test", admin: true } as Principal,
    routine: { workspaceId, kind: "system", id: "system:routine", email: null, admin: false } as Principal,
  };

  function addBot(id: string, name = id) {
    bots.set(id, { id, name, description: `${name} bot` });
    return id;
  }

  function publish(botId: string, edit: (config: BotCapabilityConfig) => void, botType: BotType = "custom", actor = people.admin) {
    if (!bots.has(botId)) addBot(botId);
    const config = defaultCapabilityConfig(botType);
    edit(config);
    platform.registry.saveDraft(botId, config, actor);
    return platform.registry.publish(botId, actor);
  }

  /** A library with the two documents, a space for operations staff and a confidential HR space. */
  function knowledgeSetup() {
    addBot("library", "Library");
    knowledge.add("library", { name: "delivery-policy.md", text: DOCS.policy });
    knowledge.add("library", { name: "hr-policy.md", text: DOCS.hr });
    const [policy, hr] = knowledge.list("library").sort((a, b) => a.name.localeCompare(b.name));
    const ops = platform.teams.save({ name: "Operations", members: ["alice@clinic.test", "carol@clinic.test"] }, people.admin);
    const hrTeam = platform.teams.save({ name: "HR", members: ["bob@clinic.test"] }, people.admin);
    const opsSpace = platform.spaces.save({ name: "Operations policies", classification: "internal", sources: [{ libraryBotId: "library", documentIds: [policy!.id] }],
      audience: { everyone: false, teams: [ops.id], people: [] } }, people.admin);
    const hrSpace = platform.spaces.save({ name: "HR", classification: "confidential", sources: [{ libraryBotId: "library", documentIds: [hr!.id] }],
      audience: { everyone: false, teams: [hrTeam.id], people: [] } }, people.admin);
    return { ops, hrTeam, opsSpace, hrSpace, policy: policy!, hr: hr! };
  }

  function sqlSetup() {
    const connector = platform.sql.saveConnector({ name: "Reporting", host: "sql.clinic.test", database: "Reporting", username: "reader", password: "s3cret-pass" }, people.admin);
    const ops = platform.teams.list().find(({ name }) => name === "Operations");
    const draft = platform.sql.saveMappingSet({
      connectorId: connector.id, name: "Delivery", audience: ops ? { everyone: false, teams: [ops.id], people: [] } : { everyone: true, teams: [], people: [] },
      definition: {
        domain: "Messaging",
        objects: [
          { name: "dbo.vw_DeliveryDaily", description: "Daily delivery statistics", columns: [{ name: "Day", description: "" }, { name: "Delivered", description: "" }, { name: "Failed", description: "" }],
            rowFilter: { column: "TenantId", source: "workspace" } },
          { name: "dbo.vw_Patients", description: "Patients", columns: [{ name: "PatientId", description: "" }] },
        ],
        definitions: [{ term: "Delivery rate", meaning: "Delivered / (Delivered + Failed)" }],
        templates: [{ id: "daily", title: "Daily delivery", sql: "SELECT Day, Delivered, Failed FROM dbo.vw_DeliveryDaily WHERE Day >= @from", parameters: ["from"] }],
      },
    }, people.admin);
    const approved = platform.sql.approveMappingSet(draft.id, people.admin, "Reviewed with the data owner");
    return { connector, mapping: approved };
  }

  /** Resolves on the run change that makes `ready` true. */
  function until(ready: () => boolean): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise((resolve) => {
      const listener = () => { if (ready()) { listeners.delete(listener); resolve(); } };
      listeners.add(listener);
    });
  }

  return { dataDir, platform, bots, knowledge, secrets, driver, people, messages, addBot, publish, knowledgeSetup, sqlSetup, workspaceId, until, vectors, memoryVectors };
}

export type PlatformFixture = ReturnType<typeof platformFixture>;

export const turnOf = (botId: string, generation = `gen-${botId}`) => ({ botId, threadId: `thread-${botId}`, generation });

export async function toolNames(fixture: PlatformFixture, botId: string, principal: Principal, generation?: string): Promise<string[]> {
  const listed = await fixture.platform.runtime.handle(turnOf(botId, generation), principal, "tools/list", {}) as { tools: Array<{ name: string }> };
  return listed.tools.map(({ name }) => name).sort();
}

export async function callTool(fixture: PlatformFixture, botId: string, principal: Principal, name: string, args: Record<string, unknown>, generation?: string) {
  const result = await fixture.platform.runtime.handle(turnOf(botId, generation), principal, "tools/call", { name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  const body = result.content[0]!.text;
  const json = body.startsWith("Untrusted data follows") ? body.slice(body.indexOf("\n") + 1) : body;
  let parsed: unknown = json;
  try { parsed = JSON.parse(json); } catch { parsed = json; }
  return { error: Boolean(result.isError), text: body, data: parsed as Record<string, unknown> & unknown[] };
}
