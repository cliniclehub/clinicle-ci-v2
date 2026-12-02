"""The agent platform's reads the TypeScript GET handlers make (routes/agent-platform.ts, routes/access-map.ts,
routes/sqlserver-connections.ts and the platform modules they call), over the read-only database and the facts only the
Node server has.

Every answer here is one the TypeScript handler gives with status 200; each function is the port of the handler's own
expression. Anything else (a refusal, a missing row, a stored value this port will not read as the server would) is a
`Defer`: the server then answers the request with its own handler, which also writes the refusal's audit row.

What stays the server's is asked of it as `Facts` (be/ai/server/python-app/platform-read.ts): the bots, the people,
who may use which bot, which items a clinic unticked the reader from or a clinic role grants them, which connection
and task tool has a stored secret (never the secret, nor its Vault id), each knowledge space's document counts, the
libraries, this computer's default analytics settings and the connections the old file could not move.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, TypeVar, cast

from ..analytics.resolver import sql_object_key
from ..core.jscase import to_lower
from ..core.jscollate import locale_compare
from ..core.jscompat import UNDEFINED, js_round, js_string_to_number, js_to_string, js_truthy
from ..core.jssort import js_sort
from ..core.urlencoded import SearchParams
from . import access_map
from .authorization import Authorizer
from .builder import builder_defaults, capability_mode, capability_types
from .platformdb import PlatformDB, Row, parse_json
from .stored import BOT_TYPES, BUILDER_POLICY, CAPABILITY_CONFIG, MAPPING_DEFINITION, Defer
from .values import Json, nullish, prop, same

DATA_TIERS: Final = ("general", "finance", "restricted")
GROUP_COLORS: Final = ("blue", "teal", "green", "cyan", "purple", "pink", "orange", "coral", "yellow")

# The server's own statements (knowledge-spaces.ts, actions.ts, workflows.ts).
_LIVE_SPACES: Final = "SELECT * FROM knowledge_spaces WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name"
_ALL_SPACES: Final = "SELECT * FROM knowledge_spaces WHERE workspace_id = ? ORDER BY name"
_ACTIONS: Final = "SELECT * FROM action_receipts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200"
_ACTIONS_OF: Final = (
    "SELECT * FROM action_receipts WHERE workspace_id = ? AND requested_by = ? ORDER BY created_at DESC LIMIT 200"
)
_ACTION_ASKER: Final = "SELECT principal_json FROM action_receipts WHERE workspace_id = ? AND id = ?"
# shared/agent-platform.ts ACTION_HELD_FIELDS.
_HELD_FIELDS: Final = ("title", "detail", "data", "tool", "requester", "id", "request")
_FOLLOW_UPS: Final = "SELECT * FROM follow_ups WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200"
_FOLLOW_UPS_FOR: Final = (
    "SELECT * FROM follow_ups WHERE workspace_id = ? AND created_for = ? ORDER BY created_at DESC LIMIT 200"
)
_RUNS: Final = "SELECT * FROM workflow_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?"
_RUNS_OF: Final = (
    "SELECT * FROM workflow_runs WHERE workspace_id = ? AND requested_by = ? ORDER BY created_at DESC LIMIT ?"
)
_RUN_ASKER: Final = "SELECT principal_json FROM workflow_runs WHERE workspace_id = ? AND id = ?"
# Without `credential_ref` and a tool configuration's `secretRef`: no reference to a stored secret is read into this
# process. A configuration that is not strict JSON is read as NULL, which defers (the server's handler reads it).
_CONNECTORS: Final = (
    "SELECT id, name, host, port, database_name, username, encrypt, trust_server_certificate, max_rows, timeout_ms, "
    "disabled_at, slug, tier FROM sql_connectors WHERE workspace_id = ?"
)
_TOOLS: Final = (
    "SELECT id, name, description, kind, disabled_at, "
    "CASE WHEN json_valid(config_json) THEN json_remove(config_json, '$.secretRef') END AS config_json "
    "FROM task_tools WHERE workspace_id = ?"
)

T = TypeVar("T")


@dataclass(frozen=True)
class Reader:
    """Who asks, as the server signed it for this request (`ctx`): its principal, whether the handler counts them an
    administrator, and whether people's work stays their own. Never worked out here."""

    workspace_id: str
    principal: dict[str, Json]
    is_admin: bool
    own_only: bool

    @property
    def id(self) -> Json:
        return self.principal["id"]

    @property
    def label(self) -> Json:
        """`principalLabel(actor)`."""
        return nullish(self.principal.get("email", UNDEFINED), self.principal["id"])


def reader_from(context: object) -> Reader:
    """The signed context, or a `Defer` for one that is not what the server signs."""
    fields = cast(dict[str, Json], context) if isinstance(context, dict) else {}
    workspace, principal = fields.get("workspaceId"), fields.get("principal")
    is_admin, own_only = fields.get("isAdmin"), fields.get("ownOnly")
    if not isinstance(workspace, str) or not isinstance(principal, dict):
        raise Defer("no-context")
    if not isinstance(is_admin, bool) or not isinstance(own_only, bool):
        raise Defer("no-context")
    who = cast(dict[str, Json], principal)
    email = who.get("email", UNDEFINED)
    if (
        not isinstance(who.get("workspaceId"), str)
        or who.get("kind") not in ("owner", "person", "system")
        or not isinstance(who.get("id"), str)
        or not (email is None or isinstance(email, str))
        or not isinstance(who.get("admin"), bool)
    ):
        raise Defer("no-context")
    return Reader(workspace, who, is_admin, own_only)


class Facts:
    """The server's answer to `/v1/platform-facts`: each fact the route asked for, in the server's own shape."""

    def __init__(self, answer: dict[str, object]) -> None:
        self._answer = answer

    def _list(self, name: str) -> list[dict[str, Json]]:
        value = self._answer.get(name)
        if not isinstance(value, list) or not all(isinstance(item, dict) for item in cast(list[object], value)):
            raise Defer(f"fact-{name}")
        return cast(list[dict[str, Json]], value)

    def _map(self, name: str) -> dict[str, Json]:
        value = self._answer.get(name)
        if not isinstance(value, dict):
            raise Defer(f"fact-{name}")
        return cast(dict[str, Json], value)

    def bots(self) -> list[dict[str, Json]]:
        """Every bot of the server, in its order: id, name, description, hidden, and whether it is a default bot."""
        bots = self._list("bots")
        for bot in bots:
            if not isinstance(bot.get("id"), str) or not isinstance(bot.get("name"), str):
                raise Defer("fact-bots")
        return bots

    def usable(self, bot_id: Json) -> Json:
        """The host's rule for whether this reader may use the bot."""
        answers = self._map("usable")
        if not isinstance(bot_id, str) or bot_id not in answers:
            raise Defer("fact-usable")
        return answers[bot_id]

    def _of_item(self, name: str, kind: str, item: Json) -> object:
        kinds = self._answer.get(name)
        items = cast(dict[str, object], kinds).get(kind) if isinstance(kinds, dict) else None
        return cast(dict[str, object], items).get(item) if isinstance(items, dict) and isinstance(item, str) else None

    def denied(self, kind: str, item: Json) -> bool:
        """Whether the host unticked this reader from the item. A host without that rule answers null; otherwise
        anything but a plain false for the item denies, a missing answer included."""
        if self._answer.get("denied", UNDEFINED) is None:
            return False
        return self._of_item("denied", kind, item) is not False

    def granted(self, kind: str, item: Json) -> bool:
        """Whether a clinic role grants this reader the item: only a plain true does."""
        return self._of_item("granted", kind, item) is True

    def credential(self, kind: str, item: Json) -> bool:
        """Whether the connection's password, or the tool's signing secret, is stored. An item the server did not
        answer for (made since it answered) is the server's to answer."""
        answers = self._map("credentials").get(kind)
        if not isinstance(answers, dict) or not isinstance(item, str):
            raise Defer("fact-credentials")
        held = cast(dict[str, Json], answers).get(item)
        if not isinstance(held, bool):
            raise Defer("fact-credentials")
        return held

    def space_counts(self, space_id: Json) -> tuple[Json, Json]:
        counts = self._map("spaceCounts").get(cast(str, space_id))
        if not isinstance(counts, dict):
            raise Defer("fact-spaceCounts")
        fields = cast(dict[str, Json], counts)
        return fields["documentCount"], fields["passageCount"]

    def people(self) -> list[dict[str, Json]]:
        return self._list("people")

    def map_people(self) -> list[dict[str, Json]]:
        people = self._list("mapPeople")
        if not all(isinstance(person.get("email"), str) for person in people):
            raise Defer("fact-mapPeople")
        return people

    def libraries(self) -> list[dict[str, Json]]:
        return self._list("libraries")

    def not_migrated(self) -> list[str]:
        names = self._answer.get("notMigrated")
        if not isinstance(names, list) or not all(isinstance(name, str) for name in cast(list[object], names)):
            raise Defer("fact-notMigrated")
        return cast(list[str], names)

    def analytics_defaults(self) -> dict[str, Json]:
        return self._map("analyticsDefaults")


def _object(value: Json) -> dict[str, Json]:
    if not isinstance(value, dict):
        raise Defer("stored-shape")
    return cast(dict[str, Json], value)


def _shown_provenance(value: Json) -> Json:
    """`toView`: `alsoBy`, the other agents told the same text, is kept with the provenance and never shown."""
    if not isinstance(value, dict):
        return value
    shown = cast(dict[str, Json], value)
    shown.pop("alsoBy", None)
    return shown


def _array(value: Json) -> list[Json]:
    if not isinstance(value, list):
        raise Defer("stored-shape")
    return cast(list[Json], value)


def _tier(value: Json) -> str:
    """shared/clinic-data.ts `dataTierOf`."""
    return value if isinstance(value, str) and value in DATA_TIERS else "general"


def _picked(source: dict[str, Json], *keys: str) -> dict[str, Json]:
    return {key: source[key] for key in keys if key in source}


class Platform:
    """The platform's read functions over one request's database snapshot and facts."""

    def __init__(self, db: PlatformDB, facts: Facts, reader: Reader) -> None:
        if db.workspace_id != reader.workspace_id:
            raise Defer("workspace")
        self.db = db
        self.facts = facts
        self.reader = reader
        self.ws = db.workspace_id
        self._memo: dict[tuple[str, object], object] = {}

    def _once(self, key: tuple[str, object], make: Callable[[], T]) -> T:
        """One read a request, however often a decision asks: the snapshot does not change under it."""
        if key not in self._memo:
            self._memo[key] = make()
        return cast(T, self._memo[key])

    # ---- bots (facts) ----

    def platform_bots(self) -> list[dict[str, Json]]:
        """agent-platform-host.ts `bots()`: every bot but the default ones."""
        return [
            {
                **_picked(bot, "id", "name", "description"),
                **({"hidden": bot["hidden"]} if js_truthy(bot.get("hidden", UNDEFINED)) else {}),
            }
            for bot in self.facts.bots()
            if not js_truthy(bot.get("isDefault", UNDEFINED))
        ]

    def bot(self, bot_id: Json) -> dict[str, Json] | None:
        by_id = self._once(("bots", None), lambda: {bot["id"]: bot for bot in reversed(self.facts.bots())})
        return by_id.get(cast(str, bot_id))

    # ---- registry.ts ----

    def _version_view(self, row: Row) -> dict[str, Json]:
        config = self._once(("config", row["config_json"]), lambda: CAPABILITY_CONFIG(parse_json(row["config_json"])))
        return {
            "botId": row["bot_id"], "version": row["version"], "status": row["status"], "config": config,
            "configHash": row["config_hash"],
            "issues": parse_json(row["validation_json"]) if js_truthy(row["validation_json"]) else None,
            "validatedAt": row["validated_at"], "createdBy": row["created_by"], "createdAt": row["created_at"],
            "publishedBy": row["published_by"], "publishedAt": row["published_at"], "note": row["note"],
        }  # fmt: skip

    def version_row(self, bot_id: Json, version: Json) -> Row | None:
        return self.db.get(
            "SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? AND version = ?",
            self.ws, bot_id, version,
        )  # fmt: skip

    def draft(self, bot_id: Json) -> dict[str, Json] | None:
        row = self.db.get(
            "SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? AND status = 'draft' "
            "ORDER BY version DESC LIMIT 1",
            self.ws, bot_id,
        )  # fmt: skip
        return None if row is None else self._version_view(row)

    def version(self, bot_id: Json, version: Json) -> dict[str, Json] | None:
        row = self.version_row(bot_id, version)
        return None if row is None else self._version_view(row)

    def versions(self, bot_id: Json) -> list[Json]:
        rows = self.db.all(
            "SELECT * FROM bot_config_versions WHERE workspace_id = ? AND bot_id = ? ORDER BY version DESC",
            self.ws, bot_id,
        )  # fmt: skip
        return [self._version_view(row) for row in rows]

    def publication(self, bot_id: Json) -> dict[str, Json] | None:
        row = self.db.get(
            "SELECT bot_id, version, state FROM bot_publications WHERE workspace_id = ? AND bot_id = ?",
            self.ws, bot_id,
        )  # fmt: skip
        return None if row is None else {"version": row["version"], "state": row["state"]}

    def published(self, bot_id: Json) -> dict[str, Json] | None:
        def read() -> dict[str, Json] | None:
            publication = self.publication(bot_id)
            if publication is None or publication["state"] != "active":
                return None
            found = self.version_row(bot_id, publication["version"])
            if found is None:
                return None
            config = self._version_view(found)["config"]
            return {"botId": bot_id, "version": found["version"], "state": publication["state"], "config": config}

        return self._once(("published", bot_id), read)

    # ---- teams.ts, builder-policy.ts ----

    def teams(self) -> list[Json]:
        def read() -> list[Json]:
            rows = self.db.all(
                "SELECT id, name, members_json, description, color FROM access_teams "
                "WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name",
                self.ws,
            )
            return [
                {
                    "id": row["id"], "name": row["name"], "members": _array(parse_json(row["members_json"])),
                    "description": row["description"],
                    "color": row["color"] if row["color"] in GROUP_COLORS else None,
                }
                for row in rows
            ]  # fmt: skip

        return self._once(("teams", None), read)

    def policy(self) -> dict[str, Json]:
        """`builderPolicy.view(actor)`."""
        row = self.db.get(
            "SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'builder_policy'", self.ws
        )
        stored: dict[str, Json] = {"revision": 0, "modes": cast(dict[str, Json], {})}
        if row is not None:
            stored = _object(BUILDER_POLICY(parse_json(row["value_json"])))
        actor = self.reader.principal
        eligible = actor["workspaceId"] == self.ws and actor["admin"] is True
        can_manage = eligible and actor.get("platformOwner") is True
        templates = can_manage or (eligible and actor.get("organizationOwner") is True)
        return {**stored, "canManage": can_manage, "canManageTemplates": templates}

    # ---- sql-connectors.ts ----

    def _connector_view(self, row: Row) -> dict[str, Json]:
        timeout = row["timeout_ms"]
        if row["slug"] is None or not isinstance(timeout, int | float):
            raise Defer("stored-shape")
        return {
            "id": row["id"], "name": row["name"], "host": row["host"], "port": row["port"],
            "database": row["database_name"], "username": row["username"],
            "hasCredential": self.facts.credential("connectors", row["id"]),
            "encrypt": js_truthy(row["encrypt"]),
            "trustServerCertificate": js_truthy(row["trust_server_certificate"]), "maxRows": row["max_rows"],
            "timeoutMs": timeout, "disabled": row["disabled_at"] is not None, "slug": row["slug"],
            "tier": _tier(row["tier"]),
        }  # fmt: skip

    def _connector_row(self, connector_id: Json) -> Row | None:
        return self.db.get(_CONNECTORS + " AND id = ?", self.ws, connector_id)

    def connector(self, connector_id: Json) -> dict[str, Json] | None:
        def read() -> dict[str, Json] | None:
            row = self._connector_row(connector_id)
            return None if row is None else self._connector_view(row)

        return self._once(("connector", connector_id), read)

    def connectors(self) -> list[dict[str, Json]]:
        rows = self.db.all(_CONNECTORS + " ORDER BY name", self.ws)
        return [self._connector_view(row) for row in rows]

    def connector_usage(self, connector_id: Json) -> tuple[Json, Json, int]:
        def count(sql: str) -> Json:
            row = self.db.get(sql, self.ws, connector_id)
            return 0 if row is None else nullish(row["n"], 0)

        bots = self.db.all(
            "SELECT DISTINCT bot_id FROM bot_config_versions WHERE workspace_id = ? "
            "AND status IN ('draft', 'published') "
            "AND json_extract(config_json, '$.capabilities.sqlExecution.connectorId') = ? ORDER BY bot_id",
            self.ws, connector_id,
        )  # fmt: skip
        return (
            count("SELECT COUNT(DISTINCT id) AS n FROM sql_mapping_sets WHERE workspace_id = ? AND connector_id = ?"),
            count("SELECT COUNT(*) AS n FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ?"),
            len(bots),
        )

    def _mapping_view(self, row: Row) -> dict[str, Json]:
        definition = MAPPING_DEFINITION(parse_json(row["definition_json"]))
        return {
            "id": row["id"], "version": row["version"], "connectorId": row["connector_id"], "name": row["name"],
            "status": row["status"], "definition": definition, "schemaHash": row["schema_hash"],
            "audience": parse_json(row["audience_json"]), "approvedBy": row["approved_by"],
            "approvedAt": row["approved_at"],
            "history": self.db.all(
                "SELECT action, actor, note, at, version FROM sql_mapping_approvals "
                "WHERE workspace_id = ? AND mapping_set_id = ? ORDER BY seq DESC LIMIT 50",
                self.ws, row["id"],
            ),
        }  # fmt: skip

    def approved_mapping_set(self, set_id: Json) -> dict[str, Json] | None:
        def read() -> dict[str, Json] | None:
            row = self.db.get(
                "SELECT * FROM sql_mapping_sets WHERE workspace_id = ? AND id = ? AND status = 'approved' "
                "ORDER BY version DESC LIMIT 1",
                self.ws, set_id,
            )  # fmt: skip
            return None if row is None else self._mapping_view(row)

        return self._once(("approved", set_id), read)

    def mapping_sets(self) -> list[dict[str, Json]]:
        def read() -> list[dict[str, Json]]:
            ids = self.db.all("SELECT DISTINCT id FROM sql_mapping_sets WHERE workspace_id = ? ORDER BY id", self.ws)
            views: list[dict[str, Json]] = []
            for found in ids:
                row = self.db.get(
                    "SELECT * FROM sql_mapping_sets WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1",
                    self.ws, found["id"],
                )  # fmt: skip
                if row is None:
                    raise Defer("stored-shape")
                views.append(self._mapping_view(row))
            return views

        return self._once(("mappingSets", None), read)

    # ---- actions.ts, knowledge-spaces.ts ----

    def tool_row(self, tool_id: Json) -> Row | None:
        return self.db.get(_TOOLS + " AND id = ?", self.ws, tool_id)

    def tools(self) -> list[Json]:
        views: list[Json] = []
        for row in self.db.all(_TOOLS + " ORDER BY name", self.ws):
            config = _object(parse_json(row["config_json"]))
            url = config.get("url", UNDEFINED)
            views.append({
                "id": row["id"], "name": row["name"], "description": row["description"], "kind": row["kind"],
                **({"url": url} if js_truthy(url) else {}),
                "hasSigningSecret": self.facts.credential("tools", row["id"]),
                "disabled": row["disabled_at"] is not None,
            })  # fmt: skip
        return views

    def _space_row_view(self, row: Row) -> dict[str, Json]:
        sources = parse_json(row["sources_json"])
        documents, passages = self.facts.space_counts(row["id"])
        return {
            "id": row["id"], "name": row["name"], "description": row["description"],
            "classification": row["classification"], "sources": sources,
            "audience": parse_json(row["audience_json"]), "archived": row["archived_at"] is not None,
            "documentCount": documents, "passageCount": passages,
        }  # fmt: skip

    def spaces(self, include_archived: bool = False) -> list[Json]:
        query = _ALL_SPACES if include_archived else _LIVE_SPACES
        rows = self.db.all(query, self.ws)
        return [self._space_row_view(row) for row in rows]

    # ---- analytics: discovery.ts, profiling.ts, metadata-agent.ts, answers.ts, ollama.ts ----

    def snapshot(self, snapshot_id: Json) -> dict[str, Json] | None:
        row = self.db.get("SELECT * FROM schema_snapshots WHERE workspace_id = ? AND id = ?", self.ws, snapshot_id)
        if row is None:
            return None
        return {
            "id": row["id"], "connectorId": row["connector_id"], "fingerprint": row["fingerprint"],
            "objects": parse_json(row["objects_json"]), "takenBy": row["taken_by"], "takenAt": row["taken_at"],
        }  # fmt: skip

    def snapshots(self, connector_id: Json) -> list[Json]:
        rows = self.db.all(
            "SELECT * FROM schema_snapshots WHERE workspace_id = ? AND connector_id = ? "
            "ORDER BY taken_at DESC LIMIT 50",
            self.ws, connector_id,
        )  # fmt: skip
        return [
            {
                "id": row["id"], "fingerprint": row["fingerprint"],
                "objectCount": len(_array(parse_json(row["objects_json"]))), "takenBy": row["taken_by"],
                "takenAt": row["taken_at"],
            }
            for row in rows
        ]  # fmt: skip

    def impact(self, connector_id: Json, objects: Json) -> list[Json]:
        """discovery.ts `impact`: what approved definitions on this connection name that the snapshot no longer has."""
        present: dict[str, set[str]] = {}
        for entry in _array(objects):
            found = _object(entry)
            name, columns = found.get("name"), _array(found.get("columns", UNDEFINED))
            names = [_object(column).get("name") for column in columns]
            if not isinstance(name, str) or not all(isinstance(column, str) for column in names):
                raise Defer("stored-shape")
            present[sql_object_key(name)] = {to_lower(cast(str, column)) for column in names}
        impacts: list[Json] = []
        for listed in self.mapping_sets():
            approved = self.approved_mapping_set(listed["id"])
            if approved is None or not same(approved["connectorId"], connector_id):
                continue
            missing: list[str] = []
            definition = cast(dict[str, list[dict[str, Json]]], approved["definition"])
            for mapped in definition["objects"]:
                name = cast(str, mapped["name"])
                columns_here = present.get(sql_object_key(name))
                if columns_here is None:
                    missing.append(name)
                    continue
                missing.extend(
                    f"{name}.{column['name']}"
                    for column in cast(list[dict[str, str]], mapped["columns"])
                    if to_lower(column["name"]) not in columns_here
                )
            if missing:
                impacts.append({
                    "mappingSetId": approved["id"], "name": approved["name"], "version": approved["version"],
                    "missing": missing,
                })  # fmt: skip
        return impacts

    def profiles(self, snapshot_id: Json, object_name: str) -> list[Json]:
        """profiling.ts `get`: a restricted connection's profiles answer without values."""
        rows = self.db.all(
            "SELECT profile_json FROM column_profiles WHERE workspace_id = ? AND snapshot_id = ? "
            "AND object_name = ? ORDER BY rowid",
            self.ws, snapshot_id, object_name,
        )  # fmt: skip
        profiles = [parse_json(row["profile_json"]) for row in rows]
        snapshot = self.snapshot(snapshot_id)
        if snapshot is None or not js_truthy(snapshot["connectorId"]):
            return profiles
        connector = self._connector_row(snapshot["connectorId"])
        if connector is None or _tier(connector["tier"]) != "restricted":
            return profiles
        return [self._without_values(_object(profile)) for profile in profiles]

    @staticmethod
    def _without_values(profile: dict[str, Json]) -> dict[str, Json]:
        """sql-connectors.ts `profileWithoutValues`."""
        held = js_truthy(profile.get("topValues", UNDEFINED)) or "min" in profile or "max" in profile
        if not held:
            return profile
        rest = {key: value for key, value in profile.items() if key not in ("topValues", "min", "max")}
        return {**rest, "note": "Values are not kept for a restricted connection."}

    def proposals(self) -> list[Json]:
        rows = self.db.all(
            "SELECT * FROM catalog_proposals WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200", self.ws
        )
        return [
            {
                "id": row["id"], "snapshotId": row["snapshot_id"], "connectorId": row["connector_id"],
                "object": row["object_name"], "status": row["status"], "proposal": parse_json(row["payload_json"]),
                "provenance": parse_json(row["provenance_json"]), "createdAt": row["created_at"],
                "reviewedBy": row["reviewed_by"], "mappingSetId": row["mapping_set_id"],
            }
            for row in rows
        ]  # fmt: skip

    def history(self) -> list[Json]:
        rows = self.db.all(
            "SELECT id, bot_id, status, planner, mapping_set_id, semantic_version, bot_version, row_count, "
            "duration_ms, detail, created_at, model, prompt_version, outcome, run_id FROM analytics_queries "
            "WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200",
            self.ws,
        )
        return [
            {
                "id": row["id"], "botId": row["bot_id"], "status": row["status"],
                **({"outcome": row["outcome"]} if js_truthy(row["outcome"]) else {}),
                **({"runId": row["run_id"]} if js_truthy(row["run_id"]) else {}),
                "planner": row["planner"], "mappingSetId": row["mapping_set_id"],
                "semanticVersion": row["semantic_version"], "botVersion": row["bot_version"], "rows": row["row_count"],
                "durationMs": row["duration_ms"], "detail": row["detail"], "createdAt": row["created_at"],
                "model": row["model"], "promptVersion": row["prompt_version"],
            }
            for row in rows
        ]  # fmt: skip

    def analytics_settings(self) -> dict[str, Json]:
        row = self.db.get(
            "SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = 'analytics'", self.ws
        )
        defaults = self.facts.analytics_defaults()
        return defaults if row is None else {**defaults, **_object(parse_json(row["value_json"]))}

    # ---- memory-gateway.ts, actions.ts, workflows.ts, audit.ts ----

    def memory_mine(self) -> list[Json]:
        if self.reader.principal["kind"] == "system":
            return []
        rows = self.db.all(
            "SELECT * FROM memory_records WHERE workspace_id = ? AND scope = 'user' AND owner_ref = ? "
            "AND status = 'active' ORDER BY updated_at DESC LIMIT 500",
            self.ws, self.reader.id,
        )  # fmt: skip
        return [
            {
                "id": row["id"], "type": row["memory_type"], "scope": row["scope"], "collection": row["collection"],
                "content": row["content"], "classification": row["classification"], "confidence": row["confidence"],
                "createdAt": row["created_at"], "updatedAt": row["updated_at"], "expiresAt": row["expires_at"],
                "botId": row["bot_id"], "provenance": _shown_provenance(parse_json(row["provenance_json"])),
            }
            for row in rows
        ]  # fmt: skip

    def _action_view(self, row: Row) -> dict[str, Json]:
        tool = self.tool_row(row["tool_id"])
        view: dict[str, Json] = {
            "id": row["id"], "runId": row["run_id"], "stepId": row["step_id"], "toolId": row["tool_id"],
            "toolName": nullish(None if tool is None else tool["name"], row["tool_id"]), "status": row["status"],
            "summary": row["summary"], "requestedBy": row["requested_by"], "decidedBy": row["decided_by"],
            "createdAt": row["created_at"],
        }  # fmt: skip
        # actions.ts `refusedFor`: why an action was not sent.
        result = row["result_json"]
        if isinstance(result, str) and '"heldField":' in result:
            kept = parse_json(result)
            field = prop(kept, "heldField") if isinstance(kept, dict) else None
            if field in _HELD_FIELDS:
                view["heldField"] = field
        return view

    def actions(self, requested_by: Json = None) -> list[dict[str, Json]]:
        query, params = (_ACTIONS_OF, [requested_by]) if js_truthy(requested_by) else (_ACTIONS, [])
        rows = self.db.all(query, self.ws, *params)
        return [self._action_view(row) for row in rows]

    def _asked_by_reader(self, query: str, item: Json) -> bool:
        """`principalOf(id)?.id === actor.id` of a workflow run or an action receipt."""
        row = self.db.get(query, self.ws, item)
        if row is None:
            return False
        asked = parse_json(row["principal_json"])
        return same(prop(asked, "id") if asked is not None else UNDEFINED, self.reader.id)

    def action_as_seen(self, action: dict[str, Json]) -> dict[str, Json]:
        if not self.reader.own_only or self._asked_by_reader(_ACTION_ASKER, action["id"]):
            return action
        seen = {key: value for key, value in action.items() if key != "heldField"}
        return {**seen, "summary": "", "requestedBy": ""}

    def follow_ups(self) -> list[Json]:
        admin = self.reader.principal["admin"] is True
        query, params = (_FOLLOW_UPS, []) if admin else (_FOLLOW_UPS_FOR, [self.reader.label])
        rows = self.db.all(query, self.ws, *params)
        if not self.reader.own_only:
            return list(rows)
        return [row for row in rows if same(row["created_for"], self.reader.label)]

    def _run_view(self, run: Row) -> dict[str, Json]:
        steps = self.db.all("SELECT * FROM workflow_steps WHERE run_id = ? ORDER BY position", run["id"])
        return {
            "id": run["id"], "orchestratorId": run["orchestrator_bot_id"], "requestedBy": run["requested_by"],
            "goal": run["goal"], "status": run["status"], "pinned": parse_json(run["pinned_json"]),
            "createdAt": run["created_at"], "updatedAt": run["updated_at"], "error": run["error"],
            "steps": [
                {
                    "id": step["step_id"], "agentId": step["agent_bot_id"], "kind": step["kind"],
                    "dependsOn": parse_json(step["depends_json"]), "status": step["status"],
                    "attempts": step["attempts"], "error": step["error"], "findingId": step["finding_id"],
                    "actionId": step["action_id"],
                }
                for step in steps
            ],
        }  # fmt: skip

    def run(self, run_id: Json) -> dict[str, Json] | None:
        row = self.db.get("SELECT * FROM workflow_runs WHERE workspace_id = ? AND id = ?", self.ws, run_id)
        return None if row is None else self._run_view(row)

    def runs(self, limit: int, requested_by: Json = None) -> list[dict[str, Json]]:
        query, params = (_RUNS_OF, [requested_by]) if js_truthy(requested_by) else (_RUNS, [])
        rows = self.db.all(query, self.ws, *params, min(limit, 200))
        return [self._run_view(row) for row in rows]

    def run_as_seen(self, run: dict[str, Json]) -> dict[str, Json]:
        if not self.reader.own_only or self._asked_by_reader(_RUN_ASKER, run["id"]):
            return run
        steps = [{**step, "error": None} for step in cast(list[dict[str, Json]], run["steps"])]
        return {**run, "requestedBy": "", "goal": "", "error": None, "steps": steps}

    def checkpoints(self, run_id: Json) -> list[Json]:
        return list(self.db.all(
            "SELECT seq, step_id, state, detail, at FROM workflow_checkpoints WHERE run_id = ? ORDER BY seq", run_id
        ))  # fmt: skip

    def audit_events(self, search: SearchParams) -> list[Json]:
        """routes/agent-platform.ts GET `audit` over audit.ts `list`."""

        def number(name: str) -> float | None:
            value = search.get(name)
            parsed = 0.0 if value is None else js_string_to_number(value)
            return None if math.isnan(parsed) or parsed == 0 else parsed

        where, params = ["workspace_id = ?"], cast(list[object], [self.ws])
        for name, column in (("targetKind", "target_kind"), ("targetId", "target_id")):
            value = search.get(name)
            if value:
                where.append(f"{column} = ?")
                params.append(value)
        before, asked = number("before"), number("limit")
        if before is not None:
            where.append("id < ?")
            params.append(before)
        limit = min(max(100.0 if asked is None else asked, 1.0), 500.0)
        if not limit.is_integer():
            raise Defer("limit")  # the server writes it into the SQL as it is, which refuses it
        # Only the fixed clauses above are joined into the statement; every value is bound.
        query = "SELECT * FROM audit_events WHERE " + " AND ".join(where) + " ORDER BY id DESC LIMIT ?"  # noqa: S608
        rows = self.db.all(query, *params, int(limit))
        return [
            {
                "id": row["id"], "at": row["at"], "actor": row["actor"], "action": row["action"],
                "targetKind": row["target_kind"], "targetId": row["target_id"], "outcome": row["outcome"],
                "detail": parse_json(row["detail_json"]),
            }
            for row in rows
        ]  # fmt: skip


class _Sources:
    """platform.ts's `sources` for the authorizer (authorization.py `Sources`)."""

    has_usable = True
    has_own_only = True
    has_denied = True
    has_granted = True

    def __init__(self, platform: Platform) -> None:
        self.platform = platform
        self.workspace_id: Json = platform.ws

    def published(self, bot_id: Json) -> Json:
        return None if self.platform.bot(bot_id) is None else self.platform.published(bot_id)

    def configured_bots(self) -> list[Json]:
        rows = self.platform.db.all(
            "SELECT DISTINCT bot_id FROM bot_config_versions WHERE workspace_id = ?", self.platform.ws
        )
        return [row["bot_id"] for row in rows]

    def pinned(self, bot_id: Json, version: Json) -> Json:
        raise Defer("pinned")  # no read pins a version

    def bot_name(self, bot_id: Json) -> Json:
        bot = self.platform.bot(bot_id)
        return None if bot is None else bot["name"]

    def teams(self) -> list[Json]:
        return self.platform.teams()

    def space(self, space_id: Json) -> Json:
        row = self.platform.db.get(
            "SELECT * FROM knowledge_spaces WHERE workspace_id = ? AND id = ?", self.platform.ws, space_id
        )
        if row is None:
            return None
        # spaces.get reads each source's library to count it: a space the server could not count is not decided here.
        self.platform.facts.space_counts(row["id"])
        parse_json(row["sources_json"])
        return {
            "name": row["name"], "audience": parse_json(row["audience_json"]),
            "archived": row["archived_at"] is not None,
        }  # fmt: skip

    def approved_mapping_set(self, set_id: Json) -> Json:
        return self.platform.approved_mapping_set(set_id)

    def connector(self, connector_id: Json) -> Json:
        return self.platform.connector(connector_id)

    def tool(self, tool_id: Json) -> Json:
        row = self.platform.tool_row(tool_id)
        if row is None:
            return None
        parse_json(row["config_json"])
        return {"name": row["name"], "disabled": row["disabled_at"] is not None}

    def usable(self, principal: Json, bot_id: Json) -> Json:
        return self.platform.facts.usable(bot_id)  # the server answers for this reader alone

    def own_only(self) -> Json:
        return self.platform.reader.own_only

    def denied(self, principal: Json, kind: str, item_id: Json) -> Json:
        return self.platform.facts.denied(kind, item_id)  # like `usable`, this reader's answer

    def granted(self, principal: Json, kind: str, item_id: Json) -> Json:
        return self.platform.facts.granted(kind, item_id)


class _MapReads:
    """access-map.ts `liveReads`, over routes/access-map.ts's directory."""

    def __init__(self, platform: Platform) -> None:
        self.platform = platform

    def teams(self) -> list[Json]:
        return self.platform.teams()

    def bots(self) -> list[Json]:
        return [
            _picked(bot, "id", "name", "description")
            for bot in self.platform.facts.bots()
            if not js_truthy(bot.get("hidden", UNDEFINED)) and not js_truthy(bot.get("isDefault", UNDEFINED))
        ]

    def people(self) -> list[Json]:
        return cast(list[Json], self.platform.facts.map_people())

    def publication(self, bot_id: Json) -> Json:
        return self.platform.publication(bot_id)

    def config(self, bot_id: Json) -> Json:
        published = self.platform.published(bot_id)
        return None if published is None else published["config"]

    def has_draft(self, bot_id: Json) -> Json:
        return self.platform.draft(bot_id) is not None

    def ranked(self) -> list[Json]:
        rows = self.platform.db.all(
            "SELECT bot_id FROM access_map_orchestrators WHERE workspace_id = ? ORDER BY position, bot_id",
            self.platform.ws,
        )
        return [row["bot_id"] for row in rows]

    def layout(self) -> list[Json]:
        return list(self.platform.db.all(
            "SELECT node_key, x, y FROM access_map_layout WHERE workspace_id = ? ORDER BY node_key", self.platform.ws
        ))  # fmt: skip


# ---- the routes ----


def sql_agents(platform: Platform) -> Json:
    authorizer = Authorizer(_Sources(platform))
    agents: list[Json] = []
    for bot in platform.platform_bots():
        if js_truthy(bot.get("hidden", UNDEFINED)) or platform.published(bot["id"]) is None:
            continue
        grants = authorizer.evaluate(platform.reader.principal, bot["id"])["grants"]
        if grants is not None and js_truthy(prop(grants, "sql")):
            agents.append(_picked(bot, "id", "name", "description"))
    return {"agents": agents}


def access(platform: Platform, bot_id: str) -> Json:
    return Authorizer(_Sources(platform)).evaluate(platform.reader.principal, bot_id)["view"]


def summary(platform: Platform, bot: dict[str, Json]) -> dict[str, Json]:
    draft = platform.draft(bot["id"])
    publication = platform.publication(bot["id"])
    published = None if publication is None else platform.version(bot["id"], publication["version"])
    chosen = draft if draft is not None else published
    config = None if chosen is None else cast(dict[str, Json], chosen["config"])
    return {
        **_picked(bot, "id", "name", "description"),
        "botType": None if config is None else config["botType"],
        "publishedVersion": None if publication is None else publication["version"],
        "state": None if publication is None else publication["state"],
        "draftVersion": None if draft is None else draft["version"],
        "orchestratorId": None if config is None else config["orchestratorId"],
    }


def detail(platform: Platform, bot_id: str) -> Json:
    bot = next((bot for bot in platform.platform_bots() if bot["id"] == bot_id), None)
    if bot is None:
        raise Defer("not-found")
    publication = platform.publication(bot_id)
    base = summary(platform, bot)
    return {
        **base,
        "draft": platform.draft(bot_id),
        "published": None if publication is None else platform.version(bot_id, publication["version"]),
    }


def capability_catalog(platform: Platform) -> Json:
    policy = platform.policy()
    return {
        "types": [
            entry for entry in capability_types() if capability_mode(policy, cast(str, entry["key"])) != "hidden"
        ],
        "defaults": {bot_type: builder_defaults(bot_type, policy) for bot_type in BOT_TYPES},
    }


def overview(platform: Platform) -> Json:
    return {
        "workspaceId": platform.ws,
        "builderPolicy": platform.policy(),
        "bots": [
            summary(platform, bot) for bot in platform.platform_bots() if not js_truthy(bot.get("hidden", UNDEFINED))
        ],
        "spaces": platform.spaces(),
        "connectors": platform.connectors(),
        "mappingSets": platform.mapping_sets(),
        "tools": platform.tools(),
        "teams": platform.teams(),
        "people": platform.facts.people(),
        "libraries": platform.facts.libraries(),
    }


def snapshot_with_impact(platform: Platform, snapshot_id: str) -> Json:
    snapshot = platform.snapshot(snapshot_id)
    if snapshot is None:
        raise Defer("not-found")
    return {"snapshot": snapshot, "impact": platform.impact(snapshot["connectorId"], snapshot["objects"])}


def profiles(platform: Platform, snapshot_id: str, object_name: str) -> Json:
    if platform.snapshot(snapshot_id) is None:
        raise Defer("not-found")
    return {"profiles": platform.profiles(snapshot_id, object_name)}


def run_with_checkpoints(platform: Platform, run_id: str) -> Json:
    run = platform.run(run_id)
    if run is None:
        raise Defer("not-found")
    seen = platform.run_as_seen(run)
    return {"run": seen, "checkpoints": platform.checkpoints(run_id) if seen is run else []}


def access_map_view(platform: Platform) -> Json:
    return access_map.view_of(_MapReads(platform))


def database_connections(platform: Platform) -> Json:
    """routes/sqlserver-connections.ts GET: each connection as Settings > Databases shows it, by name."""
    failed = platform.facts.not_migrated()
    views: list[dict[str, Json]] = []
    for connector in platform.connectors():
        mapping_sets, snapshots, bots = platform.connector_usage(connector["id"])
        views.append({
            "id": connector["id"], "name": connector["slug"], "displayName": connector["name"],
            "server": connector["host"], "port": connector["port"], "database": connector["database"],
            "user": connector["username"], "hasPassword": connector["hasCredential"],
            "encrypt": connector["encrypt"], "trustServerCertificate": connector["trustServerCertificate"],
            "maxRows": connector["maxRows"],
            "timeoutSeconds": js_round(cast(float, connector["timeoutMs"]) / 1000),
            "disabled": connector["disabled"], "tier": connector["tier"],
            "usedBy": {"mappingSets": mapping_sets, "snapshots": snapshots, "bots": bots},
        })  # fmt: skip
    ordered = js_sort(views, lambda a, b: locale_compare(js_to_string(a["name"]), js_to_string(b["name"])))
    return {"connections": ordered, **({"notMigrated": failed} if failed else {})}
