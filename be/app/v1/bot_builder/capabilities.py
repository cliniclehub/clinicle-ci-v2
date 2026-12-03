"""Bot capability contract: types, defaults, builder-policy enforcement and validation.

Pure logic (no database): the service layer preloads the references a configuration may
name into :class:`ValidationSources`. Port of the old agent-platform
``shared/agent-platform.ts`` + ``validation.ts`` + ``builder-policy.ts``.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional, Set

from pydantic import ConfigDict, Field, field_validator

from app.common.base_schema import CamelModel

BOT_TYPES = ("document", "analytics", "workflow", "hybrid", "orchestrator", "custom")
LONG_TERM_SCOPES = ("user", "team", "organization")
DELEGATION_SCOPES = ("listed", "accessible")
POLICY_MODES = ("publish", "review", "hidden")
CONFIG_STATUSES = ("draft", "published", "superseded", "archived")
PUBLICATION_STATES = ("active", "disabled", "archived")

CAPABILITY_TYPES: List[Dict[str, str]] = [
    {"key": "conversationMemory", "memoryType": "A", "title": "Conversation memory", "description": "Recent messages and rolling summaries of this conversation."},
    {"key": "longTermMemory", "memoryType": "B", "title": "Long-term memory", "description": "Approved facts and preferences kept across conversations."},
    {"key": "rag", "memoryType": "C", "title": "Document knowledge (RAG)", "description": "Search of approved knowledge bases, with citations."},
    {"key": "sqlKnowledge", "memoryType": "D", "title": "SQL schema knowledge", "description": "Approved views, columns, mappings and definitions."},
    {"key": "sqlExecution", "memoryType": "D", "title": "Live SQL queries", "description": "Read-only queries over approved views on a SQL Server connection."},
    {"key": "workflowContext", "memoryType": "E", "title": "Workflow context", "description": "Read access to the history of workflow runs."},
    {"key": "episodicMemory", "memoryType": "F", "title": "Task history", "description": "Approved outcomes of earlier tasks."},
    {"key": "sharedTaskMemory", "memoryType": "G", "title": "Shared task memory", "description": "Findings shared between agents in one authorized workflow."},
    {"key": "taskExecution", "memoryType": "-", "title": "External task execution", "description": "Approved actions through authorized task tools."},
    {"key": "delegation", "memoryType": "-", "title": "Delegation", "description": "Hand tasks to other published agents (orchestrators)."},
]
CAPABILITY_KEYS = tuple(item["key"] for item in CAPABILITY_TYPES)
_CAPABILITY_TITLES = {item["key"]: item["title"] for item in CAPABILITY_TYPES}

LIMITS = {
    "recentMessageLimit": (1, 200),
    "retentionDays": (1, 3650),
    "ragMaxResults": (1, 12),
    "sqlMaxRows": (1, 5000),
    "sqlTimeoutMs": (1000, 120_000),
}


class _Strict(CamelModel):
    model_config = ConfigDict(extra="forbid")


#---------------------------------
# Config contract
#---------------------------------
class Audience(_Strict):
    everyone: bool = False
    teams: List[str] = Field(default_factory=list, max_length=32)
    people: List[str] = Field(default_factory=list, max_length=500)

    @field_validator("teams")
    @classmethod
    def _dedupe_teams(cls, value: List[str]) -> List[str]:
        return list(dict.fromkeys(value))

    @field_validator("people")
    @classmethod
    def _normalise_people(cls, value: List[str]) -> List[str]:
        return list(dict.fromkeys(item.strip().lower() for item in value if item.strip()))


class ConversationMemory(_Strict):
    enabled: bool = True
    recent_message_limit: int = 40
    summary_strategy: Literal["rolling", "none"] = "rolling"
    retention_days: Optional[int] = None


class LongTermMemory(_Strict):
    enabled: bool = False
    access: Literal["read", "read_write"] = "read"
    scopes: List[Literal["user", "team", "organization"]] = Field(default_factory=lambda: ["user"], max_length=3)
    collections: List[str] = Field(default_factory=list, max_length=16)
    retention_days: Optional[int] = 365


class Rag(_Strict):
    enabled: bool = False
    knowledge_space_ids: List[str] = Field(default_factory=list, max_length=32)
    max_results: int = 5
    strategy: Literal["hybrid", "lexical"] = "hybrid"
    citations: Literal["required", "optional"] = "required"


class SqlKnowledge(_Strict):
    enabled: bool = False
    mapping_set_ids: List[str] = Field(default_factory=list, max_length=32)


class SqlExecution(_Strict):
    enabled: bool = False
    connector_id: Optional[str] = None
    mapping_set_ids: List[str] = Field(default_factory=list, max_length=32)
    allowed_objects: List[str] = Field(default_factory=list, max_length=200)
    access: Literal["read_only"] = "read_only"
    max_rows: int = 200
    timeout_ms: int = 15_000


class WorkflowContext(_Strict):
    enabled: bool = False
    history: Literal["own", "team"] = "own"


class EpisodicMemory(_Strict):
    enabled: bool = False
    access: Literal["read", "read_write"] = "read"
    scope: Literal["own", "team"] = "own"
    retention_days: Optional[int] = 180


class SharedTaskMemory(_Strict):
    enabled: bool = False
    access: Literal["read", "read_publish"] = "read"


class TaskExecution(_Strict):
    enabled: bool = False
    tool_ids: List[str] = Field(default_factory=list, max_length=32)


class Delegation(_Strict):
    enabled: bool = False
    agent_ids: List[str] = Field(default_factory=list, max_length=32)
    scope: Optional[Literal["listed", "accessible"]] = None


class Capabilities(_Strict):
    conversation_memory: ConversationMemory = Field(default_factory=ConversationMemory)
    long_term_memory: LongTermMemory = Field(default_factory=LongTermMemory)
    rag: Rag = Field(default_factory=Rag)
    sql_knowledge: SqlKnowledge = Field(default_factory=SqlKnowledge)
    sql_execution: SqlExecution = Field(default_factory=SqlExecution)
    workflow_context: WorkflowContext = Field(default_factory=WorkflowContext)
    episodic_memory: EpisodicMemory = Field(default_factory=EpisodicMemory)
    shared_task_memory: SharedTaskMemory = Field(default_factory=SharedTaskMemory)
    task_execution: TaskExecution = Field(default_factory=TaskExecution)
    delegation: Delegation = Field(default_factory=Delegation)


class BotCapabilityConfig(_Strict):
    schema_version: Literal[1] = 1
    bot_type: Literal["document", "analytics", "workflow", "hybrid", "orchestrator", "custom"] = "custom"
    orchestrator_id: Optional[str] = None
    capabilities: Capabilities = Field(default_factory=Capabilities)
    access: Audience = Field(default_factory=Audience)


def config_to_dict(config: BotCapabilityConfig) -> Dict[str, Any]:
    return config.model_dump(by_alias=True, mode="json")


def default_capability_config(bot_type: str = "custom") -> BotCapabilityConfig:
    """The starting point the Bot Builder offers for each bot type."""
    config = BotCapabilityConfig(bot_type=bot_type)
    caps = config.capabilities
    if bot_type in ("document", "hybrid"):
        caps.rag.enabled = True
        caps.long_term_memory.enabled = True
    if bot_type in ("analytics", "hybrid"):
        caps.sql_knowledge.enabled = True
        caps.sql_execution.enabled = True
    if bot_type in ("workflow", "hybrid"):
        caps.workflow_context.enabled = True
        caps.episodic_memory.enabled = True
        caps.task_execution.enabled = True
    if bot_type in ("hybrid", "orchestrator"):
        caps.shared_task_memory.enabled = True
        caps.shared_task_memory.access = "read_publish"
        caps.delegation.enabled = True
    if bot_type == "orchestrator":
        caps.workflow_context.enabled = True
        caps.delegation.scope = "accessible"
    return config


def config_hash(config: BotCapabilityConfig) -> str:
    canonical = json.dumps(config_to_dict(config), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


#---------------------------------
# Builder policy (per capability: publish | review | hidden)
#---------------------------------
def policy_mode(modes: Dict[str, str], key: str, *, can_manage: bool) -> str:
    return "publish" if can_manage else modes.get(key, "publish")


def apply_policy_defaults(config: BotCapabilityConfig, modes: Dict[str, str], *, can_manage: bool) -> BotCapabilityConfig:
    """Capabilities the policy does not allow the caller to publish start switched off."""
    for key in CAPABILITY_KEYS:
        if policy_mode(modes, key, can_manage=can_manage) != "publish":
            getattr(config.capabilities, _snake(key)).enabled = False
    return config


def policy_issues(config: BotCapabilityConfig, modes: Dict[str, str], *, can_manage: bool) -> List[Dict[str, str]]:
    issues: List[Dict[str, str]] = []
    for key in CAPABILITY_KEYS:
        enabled = getattr(config.capabilities, _snake(key)).enabled
        if enabled and policy_mode(modes, key, can_manage=can_manage) != "publish":
            issues.append(
                {
                    "level": "error",
                    "path": f"capabilities.{key}",
                    "message": f"{_CAPABILITY_TITLES[key]} requires an organization admin to publish it.",
                }
            )
    return issues


def _snake(key: str) -> str:
    out = ""
    for ch in key:
        out += f"_{ch.lower()}" if ch.isupper() else ch
    return out


#---------------------------------
# Validation
#---------------------------------
@dataclass
class ValidationSources:
    """Everything a configuration may reference, preloaded by the service."""

    agent_ids: Set[str] = field(default_factory=set)
    agent_names: Dict[str, str] = field(default_factory=dict)
    published: Callable[[str], Optional[BotCapabilityConfig]] = lambda _id: None
    team_ids: Set[str] = field(default_factory=set)
    knowledge_bases: Dict[str, str] = field(default_factory=dict)
    # Approved mapping sets by set_key: {name, connector_id, objects: [str]}
    approved_mapping_sets: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    # Connectors by id: {name, disabled, has_credential, max_rows, timeout_ms, tier}
    connectors: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    # Tools by id: {name, disabled}
    tools: Dict[str, Dict[str, Any]] = field(default_factory=dict)


def _within(value: Optional[int], limit: tuple) -> bool:
    return value is None or limit[0] <= value <= limit[1]


def _object_key(name: str) -> str:
    parts = [p.strip().strip("[]\"").lower() for p in name.split(".")]
    if len(parts) == 1:
        parts = ["dbo", parts[0]]
    return ".".join(parts)


def validate_capability_config(
    sources: ValidationSources, agent_id: str, config: BotCapabilityConfig
) -> List[Dict[str, str]]:
    """Every reference is checked against what exists now; nothing a client sends is trusted."""
    issues: List[Dict[str, str]] = []

    def error(path: str, message: str) -> None:
        issues.append({"level": "error", "path": path, "message": message})

    def warn(path: str, message: str) -> None:
        issues.append({"level": "warning", "path": path, "message": message})

    caps = config.capabilities
    if agent_id not in sources.agent_ids:
        error("agentId", "This bot no longer exists.")

    if config.orchestrator_id:
        orchestrator = sources.published(config.orchestrator_id)
        if config.orchestrator_id == agent_id:
            error("orchestratorId", "A bot cannot be its own orchestrator.")
        elif config.orchestrator_id not in sources.agent_ids:
            error("orchestratorId", "The orchestrator no longer exists.")
        elif orchestrator is None or orchestrator.bot_type != "orchestrator":
            error("orchestratorId", "Choose a bot whose published configuration is an orchestrator.")
        elif (
            orchestrator.capabilities.delegation.scope != "accessible"
            and agent_id not in orchestrator.capabilities.delegation.agent_ids
        ):
            warn("orchestratorId", "The orchestrator does not list this bot yet; add it to the orchestrator's delegation list and publish it.")

    for team in config.access.teams:
        if team not in sources.team_ids:
            error("access.teams", f"Team {team} does not exist.")
    if not config.access.everyone and not config.access.teams and not config.access.people:
        warn("access", "Nobody can use this bot yet. Choose everyone, teams or people.")

    if not _within(caps.conversation_memory.recent_message_limit, LIMITS["recentMessageLimit"]):
        error("capabilities.conversationMemory.recentMessageLimit", "Keep between 1 and 200 recent messages.")
    for path, value in (
        ("capabilities.conversationMemory.retentionDays", caps.conversation_memory.retention_days),
        ("capabilities.longTermMemory.retentionDays", caps.long_term_memory.retention_days),
        ("capabilities.episodicMemory.retentionDays", caps.episodic_memory.retention_days),
    ):
        if not _within(value, LIMITS["retentionDays"]):
            error(path, "Retention is between 1 and 3650 days.")

    if caps.long_term_memory.enabled and not caps.long_term_memory.scopes:
        error("capabilities.longTermMemory.scopes", "Choose at least one memory scope.")
    if caps.long_term_memory.enabled and "team" in caps.long_term_memory.scopes and not sources.team_ids:
        warn("capabilities.longTermMemory.scopes", "There are no teams yet, so team memory stays empty.")

    if caps.rag.enabled:
        if not caps.rag.knowledge_space_ids:
            error("capabilities.rag.knowledgeSpaceIds", "Choose at least one knowledge base; a bot never gets every document.")
        for kb_id in caps.rag.knowledge_space_ids:
            if kb_id not in sources.knowledge_bases:
                error("capabilities.rag.knowledgeSpaceIds", f"Knowledge base {kb_id} does not exist.")
        if not _within(caps.rag.max_results, LIMITS["ragMaxResults"]):
            error("capabilities.rag.maxResults", "Return between 1 and 12 passages.")

    if caps.sql_knowledge.enabled:
        if not caps.sql_knowledge.mapping_set_ids:
            error("capabilities.sqlKnowledge.mappingSetIds", "Choose at least one approved mapping set.")
        for set_key in caps.sql_knowledge.mapping_set_ids:
            if set_key not in sources.approved_mapping_sets:
                error("capabilities.sqlKnowledge.mappingSetIds", f"Mapping set {set_key} has no approved version.")

    sql = caps.sql_execution
    connector: Optional[Dict[str, Any]] = None
    if sql.enabled:
        connector = sources.connectors.get(sql.connector_id) if sql.connector_id else None
        if connector is None:
            error("capabilities.sqlExecution.connectorId", "Choose an existing SQL connection.")
        else:
            if connector["disabled"]:
                error("capabilities.sqlExecution.connectorId", f"{connector['name']} is turned off.")
            if not connector["has_credential"]:
                error("capabilities.sqlExecution.connectorId", f"{connector['name']} has no stored credential.")
            if sql.max_rows > connector["max_rows"]:
                error("capabilities.sqlExecution.maxRows", f"{connector['name']} allows at most {connector['max_rows']} rows.")
            if sql.timeout_ms > connector["timeout_ms"]:
                error("capabilities.sqlExecution.timeoutMs", f"{connector['name']} allows at most {connector['timeout_ms']} ms.")
        if not _within(sql.max_rows, LIMITS["sqlMaxRows"]):
            error("capabilities.sqlExecution.maxRows", "Return between 1 and 5000 rows.")
        if not _within(sql.timeout_ms, LIMITS["sqlTimeoutMs"]):
            error("capabilities.sqlExecution.timeoutMs", "The timeout is between 1 and 120 seconds.")
        if not sql.mapping_set_ids:
            error("capabilities.sqlExecution.mappingSetIds", "Choose the approved mapping sets that define what may be queried.")
        approved_objects: Set[str] = set()
        for set_key in sql.mapping_set_ids:
            mapping = sources.approved_mapping_sets.get(set_key)
            if mapping is None:
                error("capabilities.sqlExecution.mappingSetIds", f"Mapping set {set_key} has no approved version.")
            elif connector is not None and mapping["connector_id"] != sql.connector_id:
                error("capabilities.sqlExecution.mappingSetIds", f"{mapping['name']} belongs to another SQL connection.")
            else:
                approved_objects.update(_object_key(name) for name in mapping["objects"])
        if not sql.allowed_objects:
            error("capabilities.sqlExecution.allowedObjects", "Choose the approved views this bot may query.")
        for name in sql.allowed_objects:
            if _object_key(name) not in approved_objects:
                error("capabilities.sqlExecution.allowedObjects", f"{name} is not in an approved mapping set selected here.")

    # A bot that reaches a finance/restricted connection may reach that connection only.
    reached: List[str] = []
    for set_key in caps.sql_knowledge.mapping_set_ids if caps.sql_knowledge.enabled else []:
        mapping = sources.approved_mapping_sets.get(set_key)
        if mapping:
            reached.append(mapping["connector_id"])
    if sql.enabled and sql.connector_id:
        reached.append(sql.connector_id)
    for set_key in sql.mapping_set_ids if sql.enabled else []:
        mapping = sources.approved_mapping_sets.get(set_key)
        if mapping:
            reached.append(mapping["connector_id"])
    reached = list(dict.fromkeys(reached))
    locked = next(
        (sources.connectors[cid] for cid in reached if cid in sources.connectors and sources.connectors[cid]["tier"] != "general"),
        None,
    )
    if locked is not None and len(reached) > 1:
        error(
            "capabilities.sqlExecution.connectorId" if sql.enabled else "capabilities.sqlKnowledge.mappingSetIds",
            f"{locked['name']} holds {locked['tier']} data, so this bot may use that connection only: remove the mapping sets of other connections.",
        )

    if caps.task_execution.enabled:
        if not caps.task_execution.tool_ids:
            error("capabilities.taskExecution.toolIds", "Choose at least one task tool.")
        for tool_id in caps.task_execution.tool_ids:
            tool = sources.tools.get(tool_id)
            if tool is None:
                error("capabilities.taskExecution.toolIds", f"Task tool {tool_id} does not exist.")
            elif tool["disabled"]:
                error("capabilities.taskExecution.toolIds", f"{tool['name']} is turned off.")

    delegation = caps.delegation
    if delegation.enabled:
        if config.bot_type not in ("orchestrator", "hybrid"):
            error("capabilities.delegation", "Only an orchestrator or a hybrid bot delegates.")
        accessible = delegation.scope == "accessible"
        if accessible and config.bot_type != "orchestrator":
            error("capabilities.delegation.scope", "Only an orchestrator routes to every bot a person may use.")
        if not accessible and not delegation.agent_ids:
            error("capabilities.delegation.agentIds", "Choose the agents this bot may delegate to.")
        for other in delegation.agent_ids:
            if other == agent_id:
                error("capabilities.delegation.agentIds", "A bot cannot delegate to itself.")
            elif other not in sources.agent_ids:
                error("capabilities.delegation.agentIds", f"Agent {other} does not exist.")
            elif sources.published(other) is None:
                error("capabilities.delegation.agentIds", f"{sources.agent_names.get(other, other)} has no active published configuration.")
    if config.bot_type == "orchestrator" and not delegation.enabled:
        warn("capabilities.delegation", "An orchestrator without delegation cannot hand out work.")

    if not any(getattr(caps, _snake(key)).enabled for key in CAPABILITY_KEYS):
        warn("capabilities", "Every capability is off.")
    return issues


def has_errors(issues: List[Dict[str, str]]) -> bool:
    return any(issue["level"] == "error" for issue in issues)
