import type { StepKind } from "../../shared/agent-platform.ts";
import type { KnowledgeRanking } from "../knowledge-base/embeddings.ts";
import type { KnowledgeStore } from "../knowledge-base/store.ts";
import { archiveTeamEverywhere, createAccessMap, type AccessMapDirectory } from "./access-map.ts";
import { createActions } from "./actions.ts";
import { createAnalytics } from "./analytics/answers.ts";
import { createDiscovery } from "./analytics/discovery.ts";
import { createMetadataAgent } from "./analytics/metadata-agent.ts";
import { createAnalyticsSettings, ollamaEmbedder, ollamaJsonModel, type JsonModel } from "./analytics/ollama.ts";
import { createProfiler } from "./analytics/profiling.ts";
import { createValueIndex } from "./analytics/value-index.ts";
import { createAudit, type AuditRowWrite } from "./audit.ts";
import { createAuthorizer, type AuthorizationSources } from "./authorization.ts";
import { createBuilderPolicy } from "./builder-policy.ts";
import { openPlatformDb, PlatformStoreNotWriter, writesHere, type PlatformDb, type PlatformWriter } from "./db.ts";
import { createKnowledgeSpaces } from "./knowledge-spaces.ts";
import { createMemoryGateway } from "./memory-gateway.ts";
import { PlatformError, type Principal } from "./principal.ts";
import { createRegistry } from "./registry.ts";
import { createRoster } from "./roster.ts";
import { createRuntimeTools } from "./runtime-tools.ts";
import { createSemanticLayer, type SemanticLayer } from "./semantic/service.ts";
import { defaultVectorStore, type VectorStore } from "./vector-store.ts";
import { createSqlConnectors, type SecretKeeper, type SqlDataRules, type SqlDriver } from "./sql-connectors.ts";
import { createTeams } from "./teams.ts";
import { validateCapabilityConfig } from "./validation.ts";
import { createWorkflowEngine, type StepExecutor } from "./workflows.ts";

type LibraryDocument = ReturnType<KnowledgeStore["list"]>[number];

export interface AgentPlatformDeps {
  /** A file path, or `:memory:`. */
  database: string | PlatformDb;
  /** Who writes a `database` given by its path (db.ts PlatformWriter); a PlatformDb says it itself. Absent: "here". */
  writer?: PlatformWriter;
  /** In "app" mode, where the audit rows this server still records go (python-app/platform-writer.ts `audit`). */
  auditForward?: (row: AuditRowWrite) => void;
  workspaceId?: string;
  bots: { get(id: string): { id: string; name: string; description: string } | null };
  knowledge: Pick<KnowledgeStore, "list">;
  libraryDocuments: (libraryBotId: string, principal: Principal) => readonly LibraryDocument[];
  secrets: SecretKeeper;
  sqlDriver: SqlDriver;
  recentMessages?: (threadId: string, limit: number, sinceMs: number | null) => Array<{ role: string; at: number; text: string }>;
  embeddingRank?: (botId: string, authorize: () => void) => KnowledgeRanking | undefined;
  fetch?: typeof fetch;
  now?: () => number;
  defer?: (fn: () => void) => void;
  changed?: (event: { kind: "run"; id: string }) => void;
  /** Tests replace the local model; production reaches Ollama at the configured loopback URL. */
  jsonModel?: JsonModel;
  leftTeam?: (email: string) => boolean;
  /** A clinic server's data rules (merge E2, R6): second-admin approval and the placement of locked bots. Absent: main's. */
  dataRules?: SqlDataRules;
  /** How often a semantic workflow retries a passing failure, and how long it waits first. Tests shorten the wait. */
  semanticRetry?: { maxAttempts: number; initialInterval: number };
  /** The vector database of the search indexes. Production: Milvus at OMB_MILVUS_URL. Tests pass one in memory. */
  vectorStore?: VectorStore;
  /** A prefix for the Milvus collections, so a test run never shares one with a real workspace. */
  vectorCollectionPrefix?: string;
  /** Whether `start` also starts the semantic layer's timers (the index queue and the housekeeping). */
  background?: boolean;
  /** authorization.ts AuthorizationSources.usable, ownOnly, denied and granted: the host's own rules (a clinic's, host/clinic-principal.ts). */
  usable?: (principal: Principal, botId: string) => boolean;
  ownOnly?: () => boolean;
  denied?: AuthorizationSources["denied"];
  /** Also asked by the knowledge spaces and the semantic layer, beside their audiences (SPEC-P34 P4 §3.2). */
  granted?: AuthorizationSources["granted"];
  /** A task tool was created (actions.ts `created`): a clinic registers it as an API tool checked by role (SPEC-P34 S34-2). */
  toolCreated?: (tool: { id: string; name: string }) => void;
}

export type AgentPlatform = ReturnType<typeof createAgentPlatform>;

export function createAgentPlatform(deps: AgentPlatformDeps) {
  const platform = typeof deps.database === "string"
    ? openPlatformDb(deps.database, { ...(deps.workspaceId ? { workspaceId: deps.workspaceId } : {}), ...(deps.writer ? { writer: deps.writer } : {}) }) : deps.database;
  const now = deps.now ?? Date.now;
  const audit = createAudit(platform, now, deps.auditForward);
  const builderPolicy = createBuilderPolicy(platform, audit, now);
  const teams = createTeams({ platform, audit, now, ...(deps.leftTeam ? { leftTeam: deps.leftTeam } : {}) });
  const spaces = createKnowledgeSpaces({
    platform, audit, knowledge: deps.knowledge, teams: () => teams.list(), libraryDocuments: deps.libraryDocuments,
    libraryExists: (id) => Boolean(deps.bots.get(id)), now, ...(deps.granted ? { granted: (principal: Principal, id: string) => deps.granted!(principal, "knowledge-space", id) } : {}),
  });
  const spaceReadable = (id: string, principal: Principal) => spaces.readable(id, principal);
  const sql = createSqlConnectors({ platform, audit, secrets: deps.secrets, driver: deps.sqlDriver, teams: () => teams.list(), now, ...(deps.dataRules ? { rules: deps.dataRules } : {}) });
  const memory = createMemoryGateway({ platform, audit, teams: () => teams.list(), spaceReadable, now,
    ...(deps.dataRules?.restrictedMemory ? { restrictedWrite: deps.dataRules.restrictedMemory } : {}) });
  const actions = createActions({ platform, audit, secrets: deps.secrets, ...(deps.fetch ? { fetch: deps.fetch } : {}), now, ...(deps.toolCreated ? { created: deps.toolCreated } : {}) });
  const analyticsSettings = createAnalyticsSettings({ platform, audit, now });
  const jsonModel = () => deps.jsonModel ?? ollamaJsonModel(analyticsSettings.get(), deps.fetch ?? fetch);
  // A changed structure is checked against what was approved on it as soon as it is read (the semantic layer is built below).
  let semanticRef: SemanticLayer | null = null;
  const discovery = createDiscovery({ platform, audit, sql, now, changed: (connectorId, snapshot, _diff, actor) => { semanticRef?.schemaChanged(connectorId, snapshot, actor); } });
  const profiler = createProfiler({ platform, audit, sql, discovery, now });
  const metadataAgent = createMetadataAgent({ platform, audit, sql, discovery, profiler, model: jsonModel, now });
  const vectors = deps.vectorStore ?? defaultVectorStore();
  const valueIndex = createValueIndex({ platform, audit, sql, settings: analyticsSettings, ...(deps.fetch ? { fetch: deps.fetch } : {}), now, vectors,
    ...(deps.vectorCollectionPrefix ? { collectionPrefix: `${deps.vectorCollectionPrefix}_catalog` } : {}) });
  const engine_ = createAnalytics({ platform, audit, sql, settings: analyticsSettings, model: () => deps.jsonModel ?? (analyticsSettings.get().model ? jsonModel() : null), now, index: valueIndex });

  // The governed semantic layer: the registry of approved meaning, the questions people answer, and the two workflows.
  // Every question goes through its analytics graph, so the straight `ask` is replaced by the graph's.
  const semantic = createSemanticLayer({
    platform, audit, sql, discovery, profiler, metadataAgent, analytics: engine_, settings: () => analyticsSettings.get(), teams: () => teams.list(),
    model: () => deps.jsonModel ?? (analyticsSettings.get().model ? jsonModel() : null),
    embed: ollamaEmbedder(() => analyticsSettings.get(), deps.fetch ?? fetch), now, ...(deps.semanticRetry ? { retry: deps.semanticRetry } : {}),
    vectors, embeddingModel: () => analyticsSettings.get().embeddingModel?.trim() || null, background: deps.background ?? false,
    ...(deps.vectorCollectionPrefix ? { collectionPrefix: `${deps.vectorCollectionPrefix}_glossary` } : {}),
    ...(deps.granted ? { granted: (principal: Principal, id: string) => deps.granted!(principal, "mapping-set", id) } : {}),
  });
  semanticRef = semantic;
  const analytics = { ...engine_, ask: semantic.ask };

  let registryRef: ReturnType<typeof createRegistry> | null = null;
  const sources: AuthorizationSources & { botExists(id: string): boolean; misplaced?(id: string): boolean } = {
    workspaceId: platform.workspaceId,
    published: (botId) => deps.bots.get(botId) ? registryRef!.published(botId) : null,
    configuredBots: () => registryRef!.configuredBots(),
    pinned: (botId, version) => registryRef!.pinned(botId, version),
    botName: (botId) => deps.bots.get(botId)?.name ?? null,
    botExists: (botId) => Boolean(deps.bots.get(botId)),
    misplaced: (botId) => deps.dataRules?.misplaced?.(botId) ?? false,
    teams: () => teams.list(),
    space: (id) => spaces.get(id),
    approvedMappingSet: (id) => sql.approvedMappingSet(id),
    connector: (id) => sql.connector(id),
    tool: (id) => actions.tool(id),
    ...(deps.usable ? { usable: deps.usable } : {}),
    ...(deps.ownOnly ? { ownOnly: deps.ownOnly } : {}),
    ...(deps.denied ? { denied: deps.denied } : {}),
    ...(deps.granted ? { granted: deps.granted } : {}),
  };
  const registry = createRegistry({ platform, audit, now, validate: (botId, config) => validateCapabilityConfig(sources, botId, config),
    publicationIssues: builderPolicy.issues });
  registryRef = registry;
  const authorizer = createAuthorizer(sources);
  const roster = createRoster({ platform, sources, spaces, bots: deps.bots });

  const executors: Record<StepKind, StepExecutor> = {
    async knowledge_search({ principal, agentId, input, grants }) {
      const query = String(input.query ?? "").trim();
      if (!query) throw new PlatformError(400, "A knowledge_search step needs input.query.");
      const result = await spaces.search(principal, grants.spaces, query, { maxResults: grants.ragMaxResults, botId: agentId });
      return {
        findingType: "document_evidence",
        result: { query, passages: result.passages.map(({ name, page, quote }, index) => ({ label: `S${index + 1}`, document: name, page: page ?? null, quote })) },
        evidence: result.passages.map(({ spaceId, documentId, passage, page, revision }) => ({ kind: "document", space: spaceId, document: documentId, passage, page: page ?? null, revision: revision ?? null })),
        classification: result.classification,
        sourceSpaces: result.spaces,
      };
    },
    async sql_query({ principal, agentId, input, grants }) {
      const parameters = input.parameters && typeof input.parameters === "object" && !Array.isArray(input.parameters) ? input.parameters as Record<string, unknown> : undefined;
      const result = await sql.run(principal, agentId, grants.sql!, {
        ...(typeof input.sql === "string" ? { sql: input.sql } : {}), ...(typeof input.template_id === "string" ? { templateId: input.template_id } : {}),
        ...(parameters ? { parameters } : {}),
      });
      return {
        findingType: "sql_result",
        result: { columns: result.columns, rows: result.rows, truncated: result.truncated },
        evidence: [{ kind: "sql", connector: grants.sql!.connectorId, objects: result.objects, executedAt: result.executedAt, audit: result.auditId }],
        classification: "confidential",
        sourceSpaces: [],
      };
    },
    async memory_recall({ principal, agentId, input, grants }) {
      const records = memory.search({ principal, botId: agentId, policy: grants.longTerm }, { query: String(input.query ?? "") });
      return { findingType: "memory", result: records.map(({ content, scope }) => ({ content, scope })), evidence: records.map(({ id }) => ({ kind: "memory", id })), classification: "internal", sourceSpaces: [] };
    },
    async task_history({ principal, agentId, input, grants }) {
      const records = memory.search({ principal, botId: agentId, policy: grants.episodic }, { query: String(input.query ?? "") });
      return { findingType: "task_history", result: records.map(({ content }) => ({ outcome: content })), evidence: records.map(({ id }) => ({ kind: "memory", id })), classification: "internal", sourceSpaces: [] };
    },
    async prepare_action({ principal, agentId, runId, stepId, input }) {
      const payload = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload) ? input.payload as Record<string, unknown> : undefined;
      const action = actions.request(principal, agentId, String(input.tool_id), {
        title: String(input.title ?? ""), detail: String(input.detail ?? ""), ...(payload ? { payload } : {}),
      }, { runId, stepId });
      return { waitingForAction: action.id };
    },
  };

  const engine = createWorkflowEngine({
    platform, audit, authorizer, actions, executors, spaceReadable, now,
    ...(deps.defer ? { defer: deps.defer } : {}),
    changed: (id) => deps.changed?.({ kind: "run", id }),
  });

  const runtime = createRuntimeTools({
    registry, authorizer, audit, spaces, sql, memory, actions, engine, analytics, teams: () => teams.list(), botName: sources.botName,
    ...(deps.recentMessages ? { recentMessages: deps.recentMessages } : {}),
    ...(deps.embeddingRank ? { embeddingRank: deps.embeddingRank } : {}), now,
  });

  return {
    db: platform, workspaceId: platform.workspaceId, writer: platform.writer ?? "here", audit, builderPolicy, teams, spaces, sql, memory, actions, registry, authorizer, roster, engine, runtime,
    analyticsSettings, discovery, profiler, metadataAgent, analytics, valueIndex, semantic, vectors,
    /** A deleted bot: its publication and drafts (registry.ts), the memory written through it, the runs it
     * orchestrated, its findings, its unsent actions and its data questions. Published versions and the audit log stay. */
    forgetBot(botId: string, actor: Principal | string) {
      platform.transaction(() => {
        registry.forgetBot(botId, actor);
        memory.forgetBot(botId);
        engine.forgetBot(botId);
        semantic.forgetBot(botId);
      });
    },
    accessMap: (directory: AccessMapDirectory) => createAccessMap({ platform, audit, teams, registry, directory, now }),
    archiveTeam: (teamId: string, actor: Principal) => archiveTeamEverywhere({ platform, teams, registry }, teamId, actor),
    /** The rule for delegation through the existing coordinate_bots tool: null allows it. */
    delegationRefusal(fromBotId: string, toBotId: string, principal: Principal): string | null {
      const from = registry.published(fromBotId);
      const to = registry.published(toBotId);
      if (!from && !to) return null;
      if (from) {
        const grants = authorizer.grantsFor(principal, fromBotId);
        if (!grants?.delegates.includes(toBotId)) {
          audit.record({ actor: principal, action: "delegation", targetKind: "bot", targetId: toBotId, outcome: "denied", detail: { from: fromBotId } });
          return "This bot's published configuration does not allow it to delegate to that agent for this person.";
        }
      }
      if (to && !authorizer.invokable(principal, toBotId)) {
        audit.record({ actor: principal, action: "delegation", targetKind: "bot", targetId: toBotId, outcome: "denied", detail: { from: fromBotId, reason: "target not invocable" } });
        return "The person this work is for may not use that agent.";
      }
      return null;
    },
    /** Finish what a restart interrupted. In "app" mode the app does that, on its own start tick. */
    start() {
      if (!writesHere(platform)) throw new PlatformStoreNotWriter("The Python app finishes what a restart interrupted; this server does not");
      const resumed = engine.resume();
      // Semantic runs that wait on people need no replay: they continue when someone acts. The index is brought in line.
      semantic.start();
      void semantic.sweep().catch(() => undefined);
      for (const id of actions.pending()) {
        if (!actions.get(id)?.runId) void actions.execute(id).catch(() => undefined);
      }
      return resumed;
    },
    /** held-stored.ts: the catalog's and the glossary's vectors made from a value held since (DECISIONS 107). */
    async purgeHeldStored(holds: (value: unknown) => boolean): Promise<void> {
      await valueIndex.purgeHeld(holds);
      await semantic.purgeHeld(holds);
    },
    /** A person's decision on an action; a run waiting on it continues, a standalone action runs now. */
    async decideAction(id: string, decider: Principal, approve: boolean) {
      const decided = actions.decide(id, decider, approve);
      if (decided.runId) engine.actionDecided(id);
      else if (approve) await actions.execute(id).catch(() => undefined);
      return actions.get(id)!;
    },
    close() {
      // The index queue and the housekeeping stop with the platform: nothing may run against a closed database.
      semantic.stop();
      engine.stop();
      if (typeof deps.database === "string") platform.close();
    },
  };
}
