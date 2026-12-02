// Security invariant: every governed operation, the access simulator included, is decided by grantsFor. Effective access
// is the intersection of the workspace, the bot's pinned published configuration, the principal's invocation right and
// each resource's own grant, all read live; nothing here widens what any one of them allows, but a clinic role's own grant
// of an item, which only adds to that item's audience (SPEC-P34 P4 §3.2).
import type { AccessTeam, BotCapabilityConfig, CapabilityKey, EffectiveAccess, EffectiveDecision, KnowledgeSpace, SqlConnector, SqlMappingSet, TaskTool } from "../../shared/agent-platform.ts";
import { shadowSkipped } from "../shadow-hook.ts";
import { decisionHeld, principalShown, recordedSources, showing, shownReads } from "./grants-shadow.ts";
import type { MemoryPolicy } from "./memory-gateway.ts";
import { audienceIncludes, teamsOf, type Principal } from "./principal.ts";
import type { Publication } from "./registry.ts";
import { sqlObjectKey } from "./sql-guard.ts";
import type { SqlPolicy } from "./sql-connectors.ts";

export interface AuthorizationSources {
  workspaceId: string;
  published(botId: string): Publication | null;
  configuredBots(): readonly string[];
  pinned(botId: string, version: number): BotCapabilityConfig | null;
  botName(botId: string): string | null;
  teams(): readonly AccessTeam[];
  space(id: string): KnowledgeSpace | null;
  approvedMappingSet(id: string): SqlMappingSet | null;
  connector(id: string): SqlConnector | null;
  tool(id: string): TaskTool | null;
  /** The host's own rule for who may use a bot at all (a clinic's walls and sharing, host/clinic-principal.ts), on top of
   * the published audience: both must allow. Absent, the audience alone decides. */
  usable?(principal: Principal, botId: string): boolean;
  /** People's work stays their own (a shared clinic, R4): no team memory, no team workflow history, no platform workflows. */
  ownOnly?(): boolean;
  /** The host's own untick of this person from one item (a clinic's permissions, host/clinic-principal.ts), asked before
   * the item's audience: both must allow. */
  denied?(principal: Principal, kind: "knowledge-space" | "mapping-set" | "api-tool", id: string): boolean;
  /** A clinic role this person holds grants them this item (host/clinic-principal.ts), asked after `denied` beside the
   * item's audience: either allows (SPEC-P34 P4 §3.2). */
  granted?(principal: Principal, kind: "knowledge-space" | "mapping-set", id: string): boolean;
}

export interface Grants {
  botId: string;
  version: number;
  config: BotCapabilityConfig;
  invoke: boolean;
  conversation: { limit: number; retentionDays: number | null } | null;
  spaces: string[];
  ragMaxResults: number;
  ragStrategy: "hybrid" | "lexical";
  mappingSets: string[];
  sql: SqlPolicy | null;
  longTerm: MemoryPolicy;
  episodic: MemoryPolicy;
  workflowHistory: "own" | "team" | null;
  sharedTaskMemory: "read" | "read_publish" | null;
  tools: string[];
  delegates: string[];
  /** Whether the platform's own workflows (list_agents, start_workflow, workflow_status) are offered with `delegates`. */
  workflows: boolean;
}

const allow = (detail?: string): EffectiveDecision => ({ allowed: true, ...(detail ? { detail } : {}) });
const deny = (reason: string): EffectiveDecision => ({ allowed: false, reason });
const REMOVED = "Removed for this person.";

export function runtimeToolNames(grants: Grants): string[] {
  if (!grants.invoke) return [];
  return [
    ...(grants.conversation ? ["conversation_context"] : []),
    ...(grants.longTerm.read ? ["memory_recall"] : []),
    ...(grants.longTerm.write ? ["memory_save", "memory_forget"] : []),
    ...(grants.spaces.length ? ["knowledge_search"] : []),
    ...(grants.mappingSets.length ? ["sql_schema"] : []),
    ...(grants.sql ? ["sql_query", "data_ask"] : []),
    ...(grants.workflowHistory ? ["workflow_history"] : []),
    ...(grants.episodic.read ? ["task_history"] : []),
    ...(grants.episodic.write ? ["task_history_save"] : []),
    ...(grants.sharedTaskMemory ? ["findings_read"] : []),
    ...(grants.sharedTaskMemory === "read_publish" ? ["findings_publish"] : []),
    ...(grants.tools.length ? ["request_action", "action_status"] : []),
    ...(grants.delegates.length && grants.workflows ? ["list_agents", "start_workflow", "workflow_status"] : []),
  ];
}

export type Authorizer = ReturnType<typeof createAuthorizer>;

function decisions(sources: AuthorizationSources) {
  function invokable(principal: Principal, config: BotCapabilityConfig, botId: string) {
    return principal.workspaceId === sources.workspaceId && audienceIncludes(config.access, principal, sources.teams()) &&
      (sources.usable?.(principal, botId) ?? true);
  }

  /** `accessible` lists only bots this principal may use, so a person never learns of a bot they cannot open. */
  function delegationCandidates(principal: Principal, botId: string, config: BotCapabilityConfig): readonly string[] {
    const delegation = config.capabilities.delegation;
    if (delegation.scope !== "accessible") return delegation.agentIds;
    const name = (id: string) => sources.botName(id) ?? id;
    return sources.configuredBots().filter((id) => {
      if (id === botId) return false;
      const target = sources.published(id)?.config;
      return Boolean(target && target.botType !== "orchestrator" && target.capabilities.rag.enabled && invokable(principal, target, id));
    }).sort((a, b) => name(a).localeCompare(name(b)) || a.localeCompare(b));
  }

  /** `pinned`: the version a running turn or workflow started with. Without it, the current published version. */
  function evaluate(principal: Principal, botId: string, pinned?: number): { grants: Grants | null; view: EffectiveAccess } {
    const publication = pinned === undefined ? sources.published(botId) : null;
    const config = pinned === undefined ? publication?.config ?? null : sources.pinned(botId, pinned);
    const version = pinned ?? publication?.version ?? null;
    const empty = (reason: string): EffectiveAccess => ({
      botId, version, person: principal.email ?? principal.id, invoke: deny(reason),
      capabilities: Object.fromEntries((["conversationMemory", "longTermMemory", "rag", "sqlKnowledge", "sqlExecution", "workflowContext", "episodicMemory",
        "sharedTaskMemory", "taskExecution", "delegation"] as CapabilityKey[]).map((key) => [key, deny(reason)])) as Record<CapabilityKey, EffectiveDecision>,
      knowledgeSpaces: [], mappingSets: [], sqlObjects: [], tools: [], delegates: [], memoryScopes: [], runtimeTools: [],
    });
    if (principal.workspaceId !== sources.workspaceId) return { grants: null, view: empty("This request belongs to another workspace.") };
    if (!config || version === null) return { grants: null, view: empty("This bot has no published configuration.") };
    if (pinned !== undefined && !sources.published(botId)) return { grants: null, view: empty("This bot was disabled or archived.") };
    const invoke = invokable(principal, config, botId);
    const own = sources.ownOnly?.() === true;
    const caps = config.capabilities;
    const notInvokable = "This person may not use this bot.";
    const gate = (enabled: boolean): EffectiveDecision | null => !invoke ? deny(notInvokable) : !enabled ? deny("Turned off in this bot's configuration.") : null;
    const teams = sources.teams();
    const mine = teamsOf(principal, teams);

    const knowledgeSpaces = caps.rag.knowledgeSpaceIds.map((id) => {
      const space = sources.space(id);
      const decision = gate(caps.rag.enabled) ?? (!space || space.archived ? deny("This knowledge space no longer exists.")
        : sources.denied?.(principal, "knowledge-space", id) ? deny(REMOVED)
        : audienceIncludes(space.audience, principal, teams) || sources.granted?.(principal, "knowledge-space", id) === true ? allow() : deny("This person is not granted this knowledge space."));
      return { id, name: space?.name ?? id, decision };
    });

    const mappingDecision = (id: string, enabled: boolean, connectorId?: string | null) => {
      const set = sources.approvedMappingSet(id);
      return { id, name: set?.name ?? id, decision: gate(enabled) ?? (!set ? deny("This mapping set has no approved version.")
        : connectorId !== undefined && set.connectorId !== connectorId ? deny("This mapping set belongs to another SQL connection.")
        : sources.denied?.(principal, "mapping-set", id) ? deny(REMOVED)
        : audienceIncludes(set.audience, principal, teams) || sources.granted?.(principal, "mapping-set", id) === true ? allow() : deny("This person is not granted this mapping set.")) };
    };
    const knowledgeSets = caps.sqlKnowledge.mappingSetIds.map((id) => mappingDecision(id, caps.sqlKnowledge.enabled));
    const executionSets = caps.sqlExecution.mappingSetIds.map((id) => mappingDecision(id, caps.sqlExecution.enabled, caps.sqlExecution.connectorId));
    const connector = caps.sqlExecution.connectorId ? sources.connector(caps.sqlExecution.connectorId) : null;
    const usableSets = executionSets.filter(({ decision }) => decision.allowed).map(({ id }) => id);
    const approvedNames = new Set(usableSets.flatMap((id) => sources.approvedMappingSet(id)?.definition.objects.map(({ name }) => sqlObjectKey(name)) ?? []));
    const sqlObjects = caps.sqlExecution.allowedObjects.filter((name) => approvedNames.has(sqlObjectKey(name)));
    const sqlDecision = gate(caps.sqlExecution.enabled) ?? (!connector || connector.disabled ? deny("The SQL connection is not available.")
      : !connector.hasCredential ? deny("The SQL connection has no stored credential.")
      : !sqlObjects.length ? deny("No approved view is available to this person.") : allow(`${sqlObjects.length} approved views, read-only`));

    const tools = caps.taskExecution.toolIds.map((id) => {
      const tool = sources.tool(id);
      return { id, name: tool?.name ?? id, decision: gate(caps.taskExecution.enabled) ?? (!tool || tool.disabled ? deny("This task tool is not available.")
        : sources.denied?.(principal, "api-tool", id) ? deny(REMOVED) : allow("Each action needs approval")) };
    });

    const delegates = delegationCandidates(principal, botId, config).map((id) => {
      const target = sources.published(id);
      return { id, name: sources.botName(id) ?? id, decision: gate(caps.delegation.enabled) ?? (id === botId ? deny("A bot cannot delegate to itself.")
        : !target ? deny("This agent has no active published configuration.")
        : invokable(principal, target.config, id) ? allow() : deny("This person may not use that agent.")) };
    });

    const memoryScopes = caps.longTermMemory.scopes.filter((scope) => scope !== "team" || (mine.length > 0 && !own))
      .filter(() => principal.kind !== "system");
    const longTermGate = gate(caps.longTermMemory.enabled) ?? (memoryScopes.length ? null : deny("No memory scope is available to this person."));
    const episodicScopes = caps.episodicMemory.scope === "team" && !own ? (mine.length ? ["user", "team"] as const : ["user"] as const) : ["user"] as const;
    const history = own ? "own" : caps.workflowContext.history;
    const episodicGate = gate(caps.episodicMemory.enabled) ?? (principal.kind === "system" ? deny("Task history needs a person.") : null);

    const longTerm: MemoryPolicy = {
      type: "long_term", read: !longTermGate, write: !longTermGate && caps.longTermMemory.access === "read_write",
      scopes: longTermGate ? [] : memoryScopes, collections: caps.longTermMemory.collections, retentionDays: caps.longTermMemory.retentionDays,
    };
    const episodic: MemoryPolicy = {
      type: "episodic", read: !episodicGate, write: !episodicGate && caps.episodicMemory.access === "read_write",
      scopes: episodicGate ? [] : [...episodicScopes], collections: [], retentionDays: caps.episodicMemory.retentionDays,
    };

    const capabilities: Record<CapabilityKey, EffectiveDecision> = {
      conversationMemory: gate(caps.conversationMemory.enabled) ?? allow(`Last ${caps.conversationMemory.recentMessageLimit} messages`),
      longTermMemory: longTermGate ?? allow(`${longTerm.write ? "Read and write" : "Read"}: ${memoryScopes.join(", ")}`),
      rag: gate(caps.rag.enabled) ?? (knowledgeSpaces.some(({ decision }) => decision.allowed) ? allow() : deny("No knowledge space is granted to this person.")),
      sqlKnowledge: gate(caps.sqlKnowledge.enabled) ?? (knowledgeSets.some(({ decision }) => decision.allowed) ? allow() : deny("No approved mapping set is granted to this person.")),
      sqlExecution: sqlDecision,
      workflowContext: gate(caps.workflowContext.enabled) ?? allow(history === "team" ? "Own and team runs" : "Own runs"),
      episodicMemory: episodicGate ?? allow(caps.episodicMemory.access === "read_write" ? "Read and save" : "Read"),
      sharedTaskMemory: gate(caps.sharedTaskMemory.enabled) ?? allow(caps.sharedTaskMemory.access === "read_publish" ? "Read and publish" : "Read"),
      taskExecution: gate(caps.taskExecution.enabled) ?? (tools.some(({ decision }) => decision.allowed) ? allow("Each action needs approval") : deny("No task tool is available.")),
      delegation: gate(caps.delegation.enabled) ?? (delegates.some(({ decision }) => decision.allowed) ? allow() : deny("No agent is available to delegate to.")),
    };

    const grants: Grants = {
      botId, version, config, invoke,
      conversation: capabilities.conversationMemory.allowed ? { limit: caps.conversationMemory.recentMessageLimit, retentionDays: caps.conversationMemory.retentionDays } : null,
      spaces: capabilities.rag.allowed ? knowledgeSpaces.filter(({ decision }) => decision.allowed).map(({ id }) => id) : [],
      ragMaxResults: caps.rag.maxResults,
      ragStrategy: caps.rag.strategy,
      mappingSets: capabilities.sqlKnowledge.allowed ? knowledgeSets.filter(({ decision }) => decision.allowed).map(({ id }) => id) : [],
      sql: sqlDecision.allowed && caps.sqlExecution.connectorId ? {
        connectorId: caps.sqlExecution.connectorId, mappingSetIds: usableSets, allowedObjects: sqlObjects,
        maxRows: caps.sqlExecution.maxRows, timeoutMs: caps.sqlExecution.timeoutMs,
      } : null,
      longTerm, episodic,
      workflowHistory: capabilities.workflowContext.allowed ? history : null,
      sharedTaskMemory: capabilities.sharedTaskMemory.allowed ? caps.sharedTaskMemory.access : null,
      tools: tools.filter(({ decision }) => decision.allowed).map(({ id }) => id),
      delegates: delegates.filter(({ decision }) => decision.allowed).map(({ id }) => id),
      workflows: !own,
    };
    const view: EffectiveAccess = {
      botId, version, person: principal.email ?? principal.id, invoke: invoke ? allow() : deny(notInvokable), capabilities,
      knowledgeSpaces, mappingSets: [...knowledgeSets, ...executionSets.filter(({ id }) => !caps.sqlKnowledge.mappingSetIds.includes(id))],
      sqlObjects: grants.sql ? sqlObjects : [], tools, delegates, memoryScopes: longTerm.scopes.slice(), runtimeTools: runtimeToolNames(grants),
    };
    return { grants: invoke ? grants : null, view };
  }

  return {
    evaluate,
    invokable: (principal: Principal, botId: string) => {
      const publication = sources.published(botId);
      return Boolean(publication && invokable(principal, publication.config, botId));
    },
  };
}

export function createAuthorizer(sources: AuthorizationSources) {
  const live = decisions(sources);
  const shown = <T>(input: Record<string, unknown>, principal: Principal, whole: string | undefined, decide: (decided: ReturnType<typeof decisions>) => T) => shownReads(
    { ...input, principal: principalShown(principal), workspaceId: sources.workspaceId, usable: sources.usable != null, ownOnly: sources.ownOnly != null, denied: sources.denied != null, granted: sources.granted != null },
    (asked) => decisions(recordedSources(sources, asked, principal, whole)), decide, decisionHeld);
  const evaluate = (principal: Principal, botId: string, pinned?: number) => {
    if (!showing()) return live.evaluate(principal, botId, pinned);
    if (pinned !== undefined && !Number.isFinite(pinned)) {
      shadowSkipped("grants");
      return live.evaluate(principal, botId, pinned);
    }
    return shown({ kind: "evaluate", botId, pinned }, principal, pinned === undefined ? botId : undefined, (decided) => decided.evaluate(principal, botId, pinned));
  };
  return {
    evaluate,
    grantsFor: (principal: Principal, botId: string, pinned?: number) => evaluate(principal, botId, pinned).grants,
    simulate: (principal: Principal, botId: string, pinned?: number) => evaluate(principal, botId, pinned).view,
    invokable: (principal: Principal, botId: string) => !showing() ? live.invokable(principal, botId)
      : shown({ kind: "invokable", botId }, principal, undefined, (decided) => decided.invokable(principal, botId)),
    /** S34-1: whether any of these approved mapping sets reaches this principal only through a clinic role's grant. */
    throughRole: (principal: Principal, mappingSetIds: readonly string[]) => mappingSetIds.some((id) => {
      const set = sources.approvedMappingSet(id);
      return set !== null && !audienceIncludes(set.audience, principal, sources.teams()) && sources.granted?.(principal, "mapping-set", id) === true;
    }),
  };
}
