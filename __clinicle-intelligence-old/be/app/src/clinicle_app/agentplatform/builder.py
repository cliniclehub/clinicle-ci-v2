"""shared/agent-platform.ts: the Bot Builder's capability list, a bot type's starting configuration and what a policy
leaves of it (`CAPABILITY_TYPES`, `defaultCapabilityConfig`, `builderDefaults`, `builderCapabilityMode`).
tests/crosslang checks every value against the TypeScript module."""

from __future__ import annotations

from typing import Final, cast

from ..core.jscompat import UNDEFINED, js_truthy
from .values import Json, nullish, prop

# (key, memoryType, title, description)
_TYPES: Final = (
    ("conversationMemory", "A", "Conversation memory", "Recent messages and rolling summaries of this conversation."),
    ("longTermMemory", "B", "Long-term memory", "Approved facts and preferences kept across conversations."),
    ("rag", "C", "Document knowledge (RAG)", "Search of approved knowledge spaces, with citations."),
    ("sqlKnowledge", "D", "SQL schema knowledge", "Approved views, columns, mappings and definitions."),
    ("sqlExecution", "D", "Live SQL queries", "Read-only queries over approved views on a SQL Server connection."),
    ("workflowContext", "E", "Workflow context", "Read access to the history of workflow runs."),
    ("episodicMemory", "F", "Task history", "Approved outcomes of earlier tasks."),
    ("sharedTaskMemory", "G", "Shared task memory", "Findings shared between agents in one authorized workflow."),
    ("taskExecution", "-", "External task execution", "Approved actions through authorized task tools."),
    ("delegation", "-", "Delegation", "Hand tasks to other published agents (orchestrators)."),
)  # fmt: skip


def capability_types() -> list[dict[str, Json]]:
    return [
        {"key": key, "memoryType": memory, "title": title, "description": description}
        for key, memory, title, description in _TYPES
    ]


def capability_mode(policy: Json, key: str) -> Json:
    """`builderCapabilityMode(policy, key)`."""
    if js_truthy(prop(policy, "canManage")):
        return "publish"
    return nullish(prop(prop(policy, "modes"), key), "publish") if policy is not UNDEFINED else "publish"


def default_config(bot_type: str) -> dict[str, Json]:
    """`defaultCapabilityConfig(botType)`."""

    def off(**value: Json) -> dict[str, Json]:
        return {"enabled": False, **value}

    capabilities: dict[str, dict[str, Json]] = {
        "conversationMemory": {
            "enabled": True, "recentMessageLimit": 40, "summaryStrategy": "rolling", "retentionDays": None,
        },
        "longTermMemory": off(access="read", scopes=["user"], collections=[], retentionDays=365),
        "rag": off(knowledgeSpaceIds=[], maxResults=5, strategy="hybrid", citations="required"),
        "sqlKnowledge": off(mappingSetIds=[]),
        "sqlExecution": off(
            connectorId=None, mappingSetIds=[], allowedObjects=[], access="read_only", maxRows=200, timeoutMs=15_000
        ),
        "workflowContext": off(history="own"),
        "episodicMemory": off(access="read", scope="own", retentionDays=180),
        "sharedTaskMemory": off(access="read"),
        "taskExecution": off(toolIds=[]),
        "delegation": off(agentIds=[]),
    }  # fmt: skip
    if bot_type in ("document", "hybrid"):
        capabilities["rag"]["enabled"] = True
        capabilities["longTermMemory"]["enabled"] = True
    if bot_type in ("analytics", "hybrid"):
        capabilities["sqlKnowledge"]["enabled"] = True
        capabilities["sqlExecution"]["enabled"] = True
    if bot_type in ("workflow", "hybrid"):
        capabilities["workflowContext"]["enabled"] = True
        capabilities["episodicMemory"]["enabled"] = True
        capabilities["taskExecution"]["enabled"] = True
    if bot_type in ("hybrid", "orchestrator"):
        capabilities["sharedTaskMemory"]["enabled"] = True
        capabilities["sharedTaskMemory"]["access"] = "read_publish"
        capabilities["delegation"]["enabled"] = True
    if bot_type == "orchestrator":
        capabilities["workflowContext"]["enabled"] = True
        capabilities["delegation"]["scope"] = "accessible"
    return {
        "schemaVersion": 1, "botType": bot_type, "orchestratorId": None, "capabilities": capabilities,
        "access": {"everyone": False, "teams": [], "people": []},
    }  # fmt: skip


def builder_defaults(bot_type: str, policy: Json) -> dict[str, Json]:
    """`builderDefaults(type, policy)`."""
    draft = default_config(bot_type)
    for key, *_ in _TYPES:
        if capability_mode(policy, key) != "publish":
            cast(dict[str, dict[str, Json]], draft["capabilities"])[key]["enabled"] = False
    return draft
