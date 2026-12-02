import { CONFIG_LIMITS, type BotCapabilityConfig, type ValidationIssue } from "../../shared/agent-platform.ts";
import type { AuthorizationSources } from "./authorization.ts";
import { configConnectorIds } from "./sql-connectors.ts";
import { sqlObjectKey } from "./sql-guard.ts";

export interface ValidationSources extends AuthorizationSources {
  botExists(botId: string): boolean;
  /** A clinic server: the bot sits where finance or restricted data may not (General, a Chief, someone's own bot). */
  misplaced?(botId: string): boolean;
}

const within = (value: number | null, limit: { min: number; max: number }) => value === null || (value >= limit.min && value <= limit.max);

/** Every reference is checked against what exists now; nothing a client sends is trusted to be valid. */
export function validateCapabilityConfig(sources: ValidationSources, botId: string, config: BotCapabilityConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const error = (path: string, message: string) => issues.push({ level: "error", path, message });
  const warn = (path: string, message: string) => issues.push({ level: "warning", path, message });
  const caps = config.capabilities;

  if (!sources.botExists(botId)) error("botId", "This bot no longer exists.");

  if (config.orchestratorId) {
    const orchestrator = sources.published(config.orchestratorId);
    if (config.orchestratorId === botId) error("orchestratorId", "A bot cannot be its own orchestrator.");
    else if (!sources.botExists(config.orchestratorId)) error("orchestratorId", "The orchestrator no longer exists.");
    else if (!orchestrator || orchestrator.config.botType !== "orchestrator") error("orchestratorId", "Choose a bot whose published configuration is an orchestrator.");
    else if (orchestrator.config.capabilities.delegation.scope !== "accessible" && !orchestrator.config.capabilities.delegation.agentIds.includes(botId)) {
      warn("orchestratorId", "The orchestrator does not list this bot yet; add it to the orchestrator's delegation list and publish it.");
    }
  }

  const teams = new Set(sources.teams().map(({ id }) => id));
  for (const team of config.access.teams) if (!teams.has(team)) error("access.teams", `Team ${team} does not exist.`);
  if (!config.access.everyone && !config.access.teams.length && !config.access.people.length) {
    warn("access", "Nobody can use this bot yet. Choose everyone, teams or people.");
  }

  if (!within(caps.conversationMemory.recentMessageLimit, CONFIG_LIMITS.recentMessageLimit)) {
    error("capabilities.conversationMemory.recentMessageLimit", `Keep between ${CONFIG_LIMITS.recentMessageLimit.min} and ${CONFIG_LIMITS.recentMessageLimit.max} recent messages.`);
  }
  for (const [path, value] of [
    ["capabilities.conversationMemory.retentionDays", caps.conversationMemory.retentionDays],
    ["capabilities.longTermMemory.retentionDays", caps.longTermMemory.retentionDays],
    ["capabilities.episodicMemory.retentionDays", caps.episodicMemory.retentionDays],
  ] as const) {
    if (!within(value, CONFIG_LIMITS.retentionDays)) error(path, `Retention is between ${CONFIG_LIMITS.retentionDays.min} and ${CONFIG_LIMITS.retentionDays.max} days.`);
  }

  if (caps.longTermMemory.enabled && !caps.longTermMemory.scopes.length) error("capabilities.longTermMemory.scopes", "Choose at least one memory scope.");
  if (caps.longTermMemory.enabled && caps.longTermMemory.scopes.includes("team") && !teams.size) {
    warn("capabilities.longTermMemory.scopes", "There are no teams yet, so team memory stays empty.");
  }

  if (caps.rag.enabled) {
    if (!caps.rag.knowledgeSpaceIds.length) error("capabilities.rag.knowledgeSpaceIds", "Choose at least one knowledge space; a bot never gets every document.");
    for (const id of caps.rag.knowledgeSpaceIds) {
      const space = sources.space(id);
      if (!space || space.archived) error("capabilities.rag.knowledgeSpaceIds", `Knowledge space ${id} does not exist.`);
      else if (!space.documentCount) warn("capabilities.rag.knowledgeSpaceIds", `${space.name} has no documents yet.`);
    }
    if (!within(caps.rag.maxResults, CONFIG_LIMITS.ragMaxResults)) error("capabilities.rag.maxResults", `Return between ${CONFIG_LIMITS.ragMaxResults.min} and ${CONFIG_LIMITS.ragMaxResults.max} passages.`);
  }

  if (caps.sqlKnowledge.enabled) {
    if (!caps.sqlKnowledge.mappingSetIds.length) error("capabilities.sqlKnowledge.mappingSetIds", "Choose at least one approved mapping set.");
    for (const id of caps.sqlKnowledge.mappingSetIds) {
      if (!sources.approvedMappingSet(id)) error("capabilities.sqlKnowledge.mappingSetIds", `Mapping set ${id} has no approved version.`);
    }
  }

  if (caps.sqlExecution.enabled) {
    const connector = caps.sqlExecution.connectorId ? sources.connector(caps.sqlExecution.connectorId) : null;
    if (!connector) error("capabilities.sqlExecution.connectorId", "Choose an existing SQL connection.");
    else {
      if (connector.disabled) error("capabilities.sqlExecution.connectorId", `${connector.name} is turned off.`);
      if (!connector.hasCredential) error("capabilities.sqlExecution.connectorId", `${connector.name} has no stored credential.`);
      if (caps.sqlExecution.maxRows > connector.maxRows) error("capabilities.sqlExecution.maxRows", `${connector.name} allows at most ${connector.maxRows} rows.`);
      if (caps.sqlExecution.timeoutMs > connector.timeoutMs) error("capabilities.sqlExecution.timeoutMs", `${connector.name} allows at most ${connector.timeoutMs} ms.`);
    }
    if (!within(caps.sqlExecution.maxRows, CONFIG_LIMITS.sqlMaxRows)) error("capabilities.sqlExecution.maxRows", `Return between ${CONFIG_LIMITS.sqlMaxRows.min} and ${CONFIG_LIMITS.sqlMaxRows.max} rows.`);
    if (!within(caps.sqlExecution.timeoutMs, CONFIG_LIMITS.sqlTimeoutMs)) error("capabilities.sqlExecution.timeoutMs", "The timeout is between 1 and 120 seconds.");
    if (!caps.sqlExecution.mappingSetIds.length) error("capabilities.sqlExecution.mappingSetIds", "Choose the approved mapping sets that define what may be queried.");
    const approved = new Set<string>();
    for (const id of caps.sqlExecution.mappingSetIds) {
      const set = sources.approvedMappingSet(id);
      if (!set) error("capabilities.sqlExecution.mappingSetIds", `Mapping set ${id} has no approved version.`);
      else if (connector && set.connectorId !== connector.id) error("capabilities.sqlExecution.mappingSetIds", `${set.name} belongs to another SQL connection.`);
      else for (const { name } of set.definition.objects) approved.add(sqlObjectKey(name));
    }
    if (!caps.sqlExecution.allowedObjects.length) error("capabilities.sqlExecution.allowedObjects", "Choose the approved views this bot may query.");
    for (const name of caps.sqlExecution.allowedObjects) {
      if (!approved.has(sqlObjectKey(name))) error("capabilities.sqlExecution.allowedObjects", `${name} is not in an approved mapping set selected here.`);
    }
  }

  // Merge E2: a bot that reaches a finance or restricted connection reaches that one connection only, so the department
  // rule is decided per bot.
  const reached = configConnectorIds(config, (id) => sources.approvedMappingSet(id)?.connectorId ?? null);
  const locked = reached.map((id) => sources.connector(id)).find((connector) => connector && connector.tier !== "general");
  if (locked && reached.length > 1) {
    error(caps.sqlExecution.enabled ? "capabilities.sqlExecution.connectorId" : "capabilities.sqlKnowledge.mappingSetIds",
      `${locked.name} holds ${locked.tier} data, so this bot may use that connection only: remove the mapping sets of other connections.`);
  }
  if (locked && sources.misplaced?.(botId)) {
    error(caps.sqlExecution.enabled ? "capabilities.sqlExecution.connectorId" : "capabilities.sqlKnowledge.mappingSetIds",
      "Finance and restricted data can be given only to a bot in a department, never to a clinic-wide bot or a Chief of Staff.");
  }

  if (caps.taskExecution.enabled) {
    if (!caps.taskExecution.toolIds.length) error("capabilities.taskExecution.toolIds", "Choose at least one task tool.");
    for (const id of caps.taskExecution.toolIds) {
      const tool = sources.tool(id);
      if (!tool) error("capabilities.taskExecution.toolIds", `Task tool ${id} does not exist.`);
      else if (tool.disabled) error("capabilities.taskExecution.toolIds", `${tool.name} is turned off.`);
    }
  }

  if (caps.delegation.enabled) {
    if (config.botType !== "orchestrator" && config.botType !== "hybrid") error("capabilities.delegation", "Only an orchestrator or a hybrid bot delegates.");
    const accessible = caps.delegation.scope === "accessible";
    if (accessible && config.botType !== "orchestrator") error("capabilities.delegation.scope", "Only an orchestrator routes to every bot a person may use.");
    if (!accessible && !caps.delegation.agentIds.length) error("capabilities.delegation.agentIds", "Choose the agents this bot may delegate to.");
    for (const id of caps.delegation.agentIds) {
      if (id === botId) error("capabilities.delegation.agentIds", "A bot cannot delegate to itself.");
      else if (!sources.botExists(id)) error("capabilities.delegation.agentIds", `Agent ${id} does not exist.`);
      else if (!sources.published(id)) error("capabilities.delegation.agentIds", `${sources.botName(id) ?? id} has no active published configuration.`);
    }
  }
  if (config.botType === "orchestrator" && !caps.delegation.enabled) warn("capabilities.delegation", "An orchestrator without delegation cannot hand out work.");

  const anything = Object.values(caps).some((capability) => capability.enabled);
  if (!anything) warn("capabilities", "Every capability is off.");
  return issues;
}
