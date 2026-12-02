"""agent-platform/authorization.ts: `createAuthorizer`'s `evaluate` (what grantsFor and simulate answer) and
`invokable`, line for line, over the same sources.

Every value is as JavaScript holds it: `&&` gives the operand it stopped at (a host's `usable` answer is the
decision's `invoke` as it is, and only a role's grant that is `true` itself widens an audience), `??` passes over
null and undefined only, `===` is strict, and the accessible delegates are sorted by V8's own sort (core/jssort.py)
with Node's collation (core/jscollate.py), so the sources are asked in Node's order.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Final, Protocol, cast

from ..analytics.resolver import sql_object_key
from ..core.jscollate import locale_compare
from ..core.jscompat import UNDEFINED, js_join, js_to_string, js_truthy
from ..core.jssort import js_sort
from .principal import audience_includes, teams_of
from .values import Json, includes, nullish, prop, same

CAPABILITY_KEYS: Final = (
    "conversationMemory", "longTermMemory", "rag", "sqlKnowledge", "sqlExecution", "workflowContext",
    "episodicMemory", "sharedTaskMemory", "taskExecution", "delegation",
)  # fmt: skip
_NOT_INVOKABLE: Final = "This person may not use this bot."
_REMOVED: Final = "Removed for this person."


class Sources(Protocol):
    """authorization.ts AuthorizationSources; each `has_` flag says whether that optional rule of the host is there."""

    workspace_id: Json
    has_usable: bool
    has_own_only: bool
    has_denied: bool
    has_granted: bool

    def published(self, bot_id: Json) -> Json: ...
    def configured_bots(self) -> list[Json]: ...
    def pinned(self, bot_id: Json, version: Json) -> Json: ...
    def bot_name(self, bot_id: Json) -> Json: ...
    def teams(self) -> list[Json]: ...
    def space(self, space_id: Json) -> Json: ...
    def approved_mapping_set(self, set_id: Json) -> Json: ...
    def connector(self, connector_id: Json) -> Json: ...
    def tool(self, tool_id: Json) -> Json: ...
    def usable(self, principal: Json, bot_id: Json) -> Json: ...
    def own_only(self) -> Json: ...
    def denied(self, principal: Json, kind: str, item_id: Json) -> Json: ...
    def granted(self, principal: Json, kind: str, item_id: Json) -> Json: ...


def allow(detail: Json = UNDEFINED) -> dict[str, Json]:
    return {"allowed": True, **({"detail": detail} if js_truthy(detail) else {})}


def deny(reason: str) -> dict[str, Json]:
    return {"allowed": False, "reason": reason}


def _allowed(entries: list[dict[str, Json]]) -> list[dict[str, Json]]:
    return [entry for entry in entries if js_truthy(entry["decision"]["allowed"])]


def runtime_tool_names(grants: dict[str, Json]) -> list[str]:
    """`runtimeToolNames`."""
    if not js_truthy(grants["invoke"]):
        return []
    long_term, episodic, shared = grants["longTerm"], grants["episodic"], grants["sharedTaskMemory"]
    workflows = bool(grants["delegates"]) and js_truthy(grants["workflows"])
    return [
        *(["conversation_context"] if js_truthy(grants["conversation"]) else []),
        *(["memory_recall"] if js_truthy(long_term["read"]) else []),
        *(["memory_save", "memory_forget"] if js_truthy(long_term["write"]) else []),
        *(["knowledge_search"] if grants["spaces"] else []),
        *(["sql_schema"] if grants["mappingSets"] else []),
        *(["sql_query", "data_ask"] if js_truthy(grants["sql"]) else []),
        *(["workflow_history"] if js_truthy(grants["workflowHistory"]) else []),
        *(["task_history"] if js_truthy(episodic["read"]) else []),
        *(["task_history_save"] if js_truthy(episodic["write"]) else []),
        *(["findings_read"] if js_truthy(shared) else []),
        *(["findings_publish"] if same(shared, "read_publish") else []),
        *(["request_action", "action_status"] if grants["tools"] else []),
        *(["list_agents", "start_workflow", "workflow_status"] if workflows else []),
    ]  # fmt: skip


class Authorizer:
    """`createAuthorizer(sources)`'s decisions."""

    def __init__(self, sources: Sources) -> None:
        self.sources = sources

    def _invokable(self, principal: Json, config: Json, bot_id: Json) -> Json:
        sources = self.sources
        if not same(prop(principal, "workspaceId"), sources.workspace_id):
            return False
        if not audience_includes(prop(config, "access"), principal, sources.teams()):
            return False
        return nullish(sources.usable(principal, bot_id) if sources.has_usable else UNDEFINED, True)

    def _removed(self, principal: Json, kind: str, item_id: Json) -> bool:
        """The host's untick of this person from one item, asked before the item's audience."""
        return self.sources.has_denied and js_truthy(self.sources.denied(principal, kind, item_id))

    def _role_grants(self, principal: Json, kind: str, item_id: Json) -> bool:
        """A clinic role's grant of one item, which only adds to the item's audience."""
        return self.sources.has_granted and self.sources.granted(principal, kind, item_id) is True

    def _delegation_candidates(self, principal: Json, bot_id: Json, config: Json) -> list[Json]:
        sources = self.sources
        delegation = config["capabilities"]["delegation"]
        if not same(prop(delegation, "scope"), "accessible"):
            return cast(list[Json], delegation["agentIds"])

        def name(candidate: Json) -> str:
            return cast(str, nullish(sources.bot_name(candidate), candidate))

        def accessible(candidate: Json) -> bool:
            if same(candidate, bot_id):
                return False
            target = prop(sources.published(candidate), "config")
            return (
                js_truthy(target)
                and not same(target["botType"], "orchestrator")
                and js_truthy(target["capabilities"]["rag"]["enabled"])
                and js_truthy(self._invokable(principal, target, candidate))
            )

        def order(a: Json, b: Json) -> float:
            return locale_compare(name(a), name(b)) or locale_compare(a, b)

        return js_sort([candidate for candidate in sources.configured_bots() if accessible(candidate)], order)

    def evaluate(self, principal: Json, bot_id: Json, pinned: Json = UNDEFINED) -> dict[str, Json]:
        """`evaluate(principal, botId, pinned)`: `{grants, view}`."""
        sources = self.sources
        publication = sources.published(bot_id) if pinned is UNDEFINED else None
        config = nullish(prop(publication, "config"), None) if pinned is UNDEFINED else sources.pinned(bot_id, pinned)
        version = nullish(pinned, nullish(prop(publication, "version"), None))

        def empty(reason: str) -> dict[str, Json]:
            return {
                "botId": bot_id, "version": version, "person": nullish(prop(principal, "email"), prop(principal, "id")),
                "invoke": deny(reason), "capabilities": {key: deny(reason) for key in CAPABILITY_KEYS},
                "knowledgeSpaces": [], "mappingSets": [], "sqlObjects": [], "tools": [], "delegates": [],
                "memoryScopes": [], "runtimeTools": [],
            }  # fmt: skip

        if not same(prop(principal, "workspaceId"), sources.workspace_id):
            return {"grants": None, "view": empty("This request belongs to another workspace.")}
        if not js_truthy(config) or version is None:
            return {"grants": None, "view": empty("This bot has no published configuration.")}
        if pinned is not UNDEFINED and not js_truthy(sources.published(bot_id)):
            return {"grants": None, "view": empty("This bot was disabled or archived.")}
        invoke = self._invokable(principal, config, bot_id)
        own = same(sources.own_only() if sources.has_own_only else UNDEFINED, True)
        caps = config["capabilities"]

        def gate(enabled: Json) -> dict[str, Json] | None:
            if not js_truthy(invoke):
                return deny(_NOT_INVOKABLE)
            if not js_truthy(enabled):
                return deny("Turned off in this bot's configuration.")
            return None

        def decided(gated: dict[str, Json] | None, otherwise: Callable[[], dict[str, Json] | None]) -> Json:
            return gated if gated is not None else otherwise()

        teams = sources.teams()
        mine = teams_of(principal, teams)
        kind = prop(principal, "kind")

        def space_entry(space_id: Json) -> dict[str, Json]:
            space = sources.space(space_id)
            decision = decided(gate(caps["rag"]["enabled"]), lambda: (
                deny("This knowledge space no longer exists.") if not js_truthy(space) or js_truthy(space["archived"])
                else deny(_REMOVED) if self._removed(principal, "knowledge-space", space_id)
                else allow() if audience_includes(space["audience"], principal, teams)
                or self._role_grants(principal, "knowledge-space", space_id)
                else deny("This person is not granted this knowledge space.")
            ))  # fmt: skip
            return {"id": space_id, "name": nullish(prop(space, "name"), space_id), "decision": decision}

        knowledge_spaces = [space_entry(space_id) for space_id in caps["rag"]["knowledgeSpaceIds"]]

        def mapping_decision(set_id: Json, enabled: Json, connector_id: Json = UNDEFINED) -> dict[str, Json]:
            found = sources.approved_mapping_set(set_id)
            decision = decided(gate(enabled), lambda: (
                deny("This mapping set has no approved version.") if not js_truthy(found)
                else deny("This mapping set belongs to another SQL connection.")
                if connector_id is not UNDEFINED and not same(found["connectorId"], connector_id)
                else deny(_REMOVED) if self._removed(principal, "mapping-set", set_id)
                else allow() if audience_includes(found["audience"], principal, teams)
                or self._role_grants(principal, "mapping-set", set_id)
                else deny("This person is not granted this mapping set.")
            ))  # fmt: skip
            return {"id": set_id, "name": nullish(prop(found, "name"), set_id), "decision": decision}

        knowledge = caps["sqlKnowledge"]
        execution = caps["sqlExecution"]
        knowledge_sets = [mapping_decision(set_id, knowledge["enabled"]) for set_id in knowledge["mappingSetIds"]]
        execution_sets = [
            mapping_decision(set_id, execution["enabled"], execution["connectorId"])
            for set_id in execution["mappingSetIds"]
        ]
        connector: Json = sources.connector(execution["connectorId"]) if js_truthy(execution["connectorId"]) else None
        usable_sets = [entry["id"] for entry in _allowed(execution_sets)]
        approved_names: set[str] = set()
        for set_id in usable_sets:
            found = sources.approved_mapping_set(set_id)
            if found is not None and found is not UNDEFINED:
                approved_names.update(sql_object_key(entry["name"]) for entry in found["definition"]["objects"])
        sql_objects = [name for name in execution["allowedObjects"] if sql_object_key(name) in approved_names]
        sql_decision = decided(gate(execution["enabled"]), lambda: (
            deny("The SQL connection is not available.") if not js_truthy(connector) or js_truthy(connector["disabled"])
            else deny("The SQL connection has no stored credential.") if not js_truthy(connector["hasCredential"])
            else deny("No approved view is available to this person.") if not sql_objects
            else allow(f"{len(sql_objects)} approved views, read-only")
        ))  # fmt: skip

        def tool_entry(tool_id: Json) -> dict[str, Json]:
            tool = sources.tool(tool_id)
            decision = decided(gate(caps["taskExecution"]["enabled"]), lambda: (
                deny("This task tool is not available.") if not js_truthy(tool) or js_truthy(tool["disabled"])
                else deny(_REMOVED) if self._removed(principal, "api-tool", tool_id)
                else allow("Each action needs approval")
            ))  # fmt: skip
            return {"id": tool_id, "name": nullish(prop(tool, "name"), tool_id), "decision": decision}

        tools = [tool_entry(tool_id) for tool_id in caps["taskExecution"]["toolIds"]]

        def delegate_entry(candidate: Json) -> dict[str, Json]:
            target = sources.published(candidate)
            name = nullish(sources.bot_name(candidate), candidate)
            decision = decided(gate(caps["delegation"]["enabled"]), lambda: (
                deny("A bot cannot delegate to itself.") if same(candidate, bot_id)
                else deny("This agent has no active published configuration.") if not js_truthy(target)
                else allow() if js_truthy(self._invokable(principal, target["config"], candidate))
                else deny("This person may not use that agent.")
            ))  # fmt: skip
            return {"id": candidate, "name": name, "decision": decision}

        delegates = [delegate_entry(candidate) for candidate in self._delegation_candidates(principal, bot_id, config)]

        long_term_caps = caps["longTermMemory"]
        memory_scopes = [
            scope for scope in long_term_caps["scopes"] if not same(scope, "team") or (len(mine) > 0 and not own)
        ]
        memory_scopes = [scope for scope in memory_scopes if not same(kind, "system")]
        long_term_gate = decided(
            gate(long_term_caps["enabled"]),
            lambda: None if memory_scopes else deny("No memory scope is available to this person."),
        )
        episodic_caps = caps["episodicMemory"]
        episodic_scopes = (
            (["user", "team"] if mine else ["user"]) if same(episodic_caps["scope"], "team") and not own else ["user"]
        )
        history = "own" if own else caps["workflowContext"]["history"]
        episodic_gate = decided(
            gate(episodic_caps["enabled"]),
            lambda: deny("Task history needs a person.") if same(kind, "system") else None,
        )

        long_term: dict[str, Json] = {
            "type": "long_term", "read": not js_truthy(long_term_gate),
            "write": not js_truthy(long_term_gate) and same(long_term_caps["access"], "read_write"),
            "scopes": [] if js_truthy(long_term_gate) else memory_scopes, "collections": long_term_caps["collections"],
            "retentionDays": prop(long_term_caps, "retentionDays"),
        }  # fmt: skip
        episodic: dict[str, Json] = {
            "type": "episodic", "read": not js_truthy(episodic_gate),
            "write": not js_truthy(episodic_gate) and same(episodic_caps["access"], "read_write"),
            "scopes": [] if js_truthy(episodic_gate) else list(episodic_scopes), "collections": [],
            "retentionDays": prop(episodic_caps, "retentionDays"),
        }  # fmt: skip

        conversation_caps = caps["conversationMemory"]
        shared_caps = caps["sharedTaskMemory"]
        capabilities: dict[str, Json] = {
            "conversationMemory": decided(
                gate(conversation_caps["enabled"]),
                lambda: allow(f"Last {js_to_string(conversation_caps['recentMessageLimit'])} messages"),
            ),
            "longTermMemory": decided(
                long_term_gate,
                lambda: allow(f"{'Read and write' if long_term['write'] else 'Read'}: {js_join(memory_scopes, ', ')}"),
            ),
            "rag": decided(gate(caps["rag"]["enabled"]), lambda: (
                allow() if _allowed(knowledge_spaces) else deny("No knowledge space is granted to this person.")
            )),
            "sqlKnowledge": decided(gate(knowledge["enabled"]), lambda: (
                allow() if _allowed(knowledge_sets) else deny("No approved mapping set is granted to this person.")
            )),
            "sqlExecution": sql_decision,
            "workflowContext": decided(
                gate(caps["workflowContext"]["enabled"]),
                lambda: allow("Own and team runs" if same(history, "team") else "Own runs"),
            ),
            "episodicMemory": decided(
                episodic_gate, lambda: allow("Read and save" if same(episodic_caps["access"], "read_write") else "Read")
            ),
            "sharedTaskMemory": decided(
                gate(shared_caps["enabled"]),
                lambda: allow("Read and publish" if same(shared_caps["access"], "read_publish") else "Read"),
            ),
            "taskExecution": decided(gate(caps["taskExecution"]["enabled"]), lambda: (
                allow("Each action needs approval") if _allowed(tools) else deny("No task tool is available.")
            )),
            "delegation": decided(gate(caps["delegation"]["enabled"]), lambda: (
                allow() if _allowed(delegates) else deny("No agent is available to delegate to.")
            )),
        }  # fmt: skip

        def granted(key: str) -> bool:
            return js_truthy(capabilities[key]["allowed"])

        conversation = {
            "limit": conversation_caps["recentMessageLimit"], "retentionDays": prop(conversation_caps, "retentionDays"),
        }  # fmt: skip
        sql = {
            "connectorId": execution["connectorId"], "mappingSetIds": usable_sets, "allowedObjects": sql_objects,
            "maxRows": prop(execution, "maxRows"), "timeoutMs": prop(execution, "timeoutMs"),
        }  # fmt: skip
        grants: dict[str, Json] = {
            "botId": bot_id, "version": version, "config": config, "invoke": invoke,
            "conversation": conversation if granted("conversationMemory") else None,
            "spaces": [entry["id"] for entry in _allowed(knowledge_spaces)] if granted("rag") else [],
            "ragMaxResults": prop(caps["rag"], "maxResults"),
            "ragStrategy": prop(caps["rag"], "strategy"),
            "mappingSets": [entry["id"] for entry in _allowed(knowledge_sets)] if granted("sqlKnowledge") else [],
            "sql": sql if js_truthy(sql_decision["allowed"]) and js_truthy(execution["connectorId"]) else None,
            "longTerm": long_term, "episodic": episodic,
            "workflowHistory": history if granted("workflowContext") else None,
            "sharedTaskMemory": shared_caps["access"] if granted("sharedTaskMemory") else None,
            "tools": [entry["id"] for entry in _allowed(tools)],
            "delegates": [entry["id"] for entry in _allowed(delegates)],
            "workflows": not own,
        }  # fmt: skip
        knowledge_ids = knowledge["mappingSetIds"]
        execution_only = [entry for entry in execution_sets if not includes(knowledge_ids, entry["id"])]
        view: dict[str, Json] = {
            "botId": bot_id, "version": version, "person": nullish(prop(principal, "email"), prop(principal, "id")),
            "invoke": allow() if js_truthy(invoke) else deny(_NOT_INVOKABLE), "capabilities": capabilities,
            "knowledgeSpaces": knowledge_spaces, "mappingSets": [*knowledge_sets, *execution_only],
            "sqlObjects": sql_objects if js_truthy(grants["sql"]) else [], "tools": tools, "delegates": delegates,
            "memoryScopes": list(long_term["scopes"]), "runtimeTools": runtime_tool_names(grants),
        }  # fmt: skip
        return {"grants": grants if js_truthy(invoke) else None, "view": view}

    def through_role(self, principal: Json, mapping_set_ids: list[Json]) -> bool:
        """`throughRole`: whether any of these approved mapping sets reaches this person only through a role's grant."""

        def only_by_role(set_id: Json) -> bool:
            found = self.sources.approved_mapping_set(set_id)
            return (
                found is not None
                and not audience_includes(found["audience"], principal, self.sources.teams())
                and self._role_grants(principal, "mapping-set", set_id)
            )

        return any(only_by_role(set_id) for set_id in mapping_set_ids)

    def invokable(self, principal: Json, bot_id: Json) -> bool:
        """`invokable(principal, botId)`."""
        publication = self.sources.published(bot_id)
        return js_truthy(publication) and js_truthy(self._invokable(principal, publication["config"], bot_id))
