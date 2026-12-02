"""semantic/registry.ts: the organization's approved business knowledge, and the only place a meaning becomes
authoritative. A definition is versioned and never edited once decided; approval is a separate, recorded act by a
person allowed to give it; an approved metric or stored-code meaning is published into the connection's catalog.

The SQL connections and their catalogs (sql-connectors.ts) and the schema snapshots (analytics/discovery.ts) are not
ported, so both are protocols here.
"""

from __future__ import annotations

import hashlib
import unicodedata
from collections.abc import Callable
from typing import Final, Protocol, cast

from ...analytics import zod
from ...analytics.catalog import validate_semantics
from ...analytics.resolver import sql_object_key
from ...core.jscase import to_lower
from ...core.jscompat import (
    UNDEFINED,
    js_join,
    js_json_dumps,
    js_json_loads,
    js_keys,
    js_slice,
    js_trim,
    js_truthy,
    js_utf8,
)
from ...core.jsregex import js_regex
from ..discovery import column_signature
from ..values import Json, nullish, prop, same
from .profiling import looks_like_tenant, strategy_for
from .roles import SemanticRoles
from .schemas import AUDIENCE, CONCEPT, MAPPING, METRIC, RELATIONSHIP, problems
from .store import Audit, PlatformError, PlatformStore, Row, now_ms, principal_label

DEFINITION_KINDS: Final = ("concept", "mapping", "metric", "relationship")
_UNSLUG: Final = js_regex(r"[^a-z0-9]+", "gu")
_EDGES: Final = js_regex(r"^_+|_+$", "gu")
_LETTER_FIRST: Final = js_regex(r"^[a-z]", "u")
_LIVE: Final = ("proposed", "pending_approval", "approved", "blocked")
_KNOWN: Final = js_regex(r"[\p{L}\p{N}]", "u")
# The characters newer than Python's Unicode tables (15.1) that Node's NFKD reads as an ASCII small letter or digit,
# which is all a key keeps: three subscript letters (Unicode 18) and the outlined digits (16). Only those this process's
# Node tables have: an older Node leaves the others as they are. test_concept_key.py asks Node about every code point.
_NEWER: Final = {
    code: ascii_
    for code, ascii_ in zip((*range(0x209D, 0x20A0), *range(0x1CCF0, 0x1CCFA)), "wyz0123456789", strict=True)
    if _KNOWN.search(chr(code))
}


class Sql(Protocol):
    def connector(self, connector_id: str) -> Json: ...
    # `options` {"raw": True}: the catalog as stored, for code that saves it back (sql-connectors.ts `Raw`).
    def mapping_set(self, mapping_set_id: str, options: Json = None) -> Json: ...
    def list_mapping_sets(self, options: Json = None) -> list[Json]: ...
    def save_mapping_set(self, given: Json, actor: Json, mapping_set_id: object) -> Json: ...
    def approve_mapping_set(self, mapping_set_id: str, actor: Json, comment: str, options: Json) -> Json: ...


class Discovery(Protocol):
    def latest(self, connector_id: str) -> Json: ...


Changed = Callable[[Json, str], None]


def concept_key_of(text: str) -> str:
    """A business name as a concept key: `Completed lift` -> `completed_lift`."""
    folded = unicodedata.normalize("NFKD", to_lower(text).translate(_NEWER))
    slug = _EDGES.sub("", _UNSLUG.sub("_", folded))[:60] or "item"
    return slug if _LETTER_FIRST.search(slug) else f"v_{slug}"[:64]


def _hex(text: str) -> str:
    return hashlib.sha256(js_utf8(text)).hexdigest()


def _loads(text: str) -> Json:
    return js_json_loads(text)


def _column_in(obj: Json, name: str) -> Json:
    wanted = to_lower(name)
    return next((column for column in obj["columns"] if to_lower(column["name"]) == wanted), None)


def _signature_of(obj: Json, names: list[str]) -> Json:
    signature: dict[str, Json] = {}
    for name in dict.fromkeys(names):
        column = _column_in(obj, name)
        if column is None:
            raise PlatformError(
                422, f"{obj['name']} has no column {name}. A definition can only name columns that exist."
            )
        signature[column["name"]] = column_signature(column)
    return signature


def _metric_columns(metric: Json, time: Json) -> list[str]:
    """Columns a metric reads, as it names them."""
    rule = prop(metric, "transition")
    column = prop(metric, "column")
    return [
        *([column] if js_truthy(column) else []),
        *(one["column"] for one in nullish(prop(metric, "filters"), [])),
        *([time["column"]] if js_truthy(time) else []),
        *(
            [rule["entity"], rule["state"], rule["orderBy"], *nullish(prop(rule, "tieBreakers"), [])]
            if js_truthy(rule)
            else []
        ),
    ]


def _role_of(metric: Json, time: Json) -> Callable[[str], str]:
    """The role a column the metric adds to its catalog takes."""
    rule = prop(metric, "transition")

    def role(name: str) -> str:
        lowered = to_lower(name)
        if js_truthy(rule) and lowered == to_lower(rule["state"]):
            return "dimension"
        if js_truthy(rule) and (
            lowered == to_lower(rule["entity"])
            or any(lowered == to_lower(tie) for tie in nullish(prop(rule, "tieBreakers"), []))
        ):
            return "identifier"
        if js_truthy(time) and lowered == to_lower(time["column"]):
            return "time"
        column = prop(metric, "column")
        return "measure" if js_truthy(column) and lowered == to_lower(column) else "dimension"

    return role


def _same_object_in(objects: list[Json], name: str) -> Json:
    key = sql_object_key(name)
    return next((entry for entry in objects if sql_object_key(entry["name"]) == key), None)


def _mapped_with(base: Json, obj: Json, columns: list[str], time: Json, role_of: Callable[[str], str]) -> Json:
    """The object as the catalog would hold it once this is published: what it has now, plus the columns named."""
    current = _same_object_in(base["objects"], obj["name"]) if js_truthy(base) else None
    current_columns: list[Json] = nullish(prop(current, "columns"), [])
    have = {to_lower(column["name"]) for column in current_columns}
    named = dict.fromkeys(cast(str, _column_in(obj, name)["name"]) for name in columns)
    added: list[Json] = []
    for name in named:
        if to_lower(name) in have:
            continue
        column = _column_in(obj, name)
        added.append({"name": name, "description": nullish(prop(column, "description"), ""), "type": column["type"],
                      "role": role_of(name)})  # fmt: skip
    held = prop(current, "time")
    if (
        js_truthy(held)
        and js_truthy(time)
        and (
            to_lower(held["column"]) != to_lower(time["column"])
            or not same(held["storedAs"], time["storedAs"])
            or not same(held["timezone"], time["timezone"])
        )
    ):
        raise PlatformError(
            409,
            f"{obj['name']} already places its rows in time by {held['column']} ({held['timezone']}); this definition "
            f"says {time['column']} ({time['timezone']}). One catalog cannot hold both: review the catalog's time "
            "column first.",
        )
    row_filter, grain = prop(current, "rowFilter"), prop(current, "grain")
    kept = nullish(held, time)
    return {
        "name": nullish(prop(current, "name"), obj["name"]),
        "description": nullish(prop(current, "description"), nullish(prop(obj, "description"), "")),
        "columns": [*current_columns, *added],
        **({"rowFilter": row_filter} if js_truthy(row_filter) else {}),
        **({"grain": grain} if js_truthy(grain) else {}),
        **({"time": kept} if js_truthy(kept) else {}),
    }


def _refuse_personal(obj: Json, names: list[str], base: Json) -> None:
    """Personal data, secrets and clinical details never become approved columns through a definition."""
    mapped = _same_object_in(base["objects"], obj["name"]) if js_truthy(base) else None
    for name in names:
        column = _column_in(obj, name)
        lowered = to_lower(name)
        if any(to_lower(entry["name"]) == lowered for entry in nullish(prop(mapped, "columns"), [])):
            continue
        decided = strategy_for(column, None, obj["name"])
        if decided["strategy"] == "schema_only":
            raise PlatformError(
                422,
                f"{column['name']} cannot be used in a definition ({decided['reason']}). An administrator can "
                "classify it as internal in the catalog if it is not personal.",
            )


def _published_into(entries: list[Json], mapped: Json) -> list[Json]:
    """The catalog's objects with this one in place of its old self, or added."""
    key = sql_object_key(mapped["name"])
    if any(sql_object_key(entry["name"]) == key for entry in entries):
        return [mapped if sql_object_key(entry["name"]) == key else entry for entry in entries]
    return [*entries, mapped]


class SemanticRegistry:
    def __init__(
        self,
        platform: PlatformStore,
        audit: Audit,
        sql: Sql,
        discovery: Discovery,
        roles: SemanticRoles,
        now: Callable[[], int] = now_ms,
        changed: Changed | None = None,
    ) -> None:
        """`changed` is called after a definition changes state, so the retrieval index follows the registry."""
        self._platform, self._audit, self._sql, self._discovery = platform, audit, sql, discovery
        self._roles, self._now, self._changed, self._ws = roles, now, changed, platform.workspace_id

    def _view(self, row: Row) -> Json:
        return {
            "id": row["id"], "version": row["version"], "kind": row["kind"], "conceptKey": row["concept_key"],
            "connectorId": row["connector_id"], "object": row["object_name"], "status": row["status"],
            "body": _loads(row["body_json"]), "signature": _loads(row["signature_json"]),
            "evidence": _loads(row["evidence_json"]), "staleReason": row["stale_reason"],
            "mappingSetId": row["mapping_set_id"], "publishedVersion": row["published_version"],
            "createdBy": row["created_by"], "createdAt": row["created_at"], "decidedBy": row["decided_by"],
            "decidedAt": row["decided_at"],
        }  # fmt: skip

    def _latest_row(self, definition_id: str) -> Row | None:
        return self._platform.get(
            "SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1",
            self._ws, definition_id,
        )  # fmt: skip

    def _approved_row(self, definition_id: str) -> Row | None:
        return self._platform.get(
            "SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND status = 'approved'",
            self._ws, definition_id,
        )  # fmt: skip

    def _log_decision(
        self, row: Row, decision: str, actor: Json, role: str, comment: str, evidence: list[Json] | None = None
    ) -> None:
        self._platform.run(
            "INSERT INTO semantic_approvals (workspace_id, definition_id, version, kind, decision, actor, role, "
            "comment, evidence_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            self._ws, row["id"], row["version"], row["kind"], decision,
            actor if isinstance(actor, str) else principal_label(actor), role, js_slice(comment, 0, 1000),
            js_json_dumps((evidence or [])[:20]), self._now(),
        )  # fmt: skip

    def _notify(self, definition_id: str, event: str) -> None:
        row = self._latest_row(definition_id)
        if row is not None and self._changed is not None:
            self._changed(self._view(row), event)

    def _snapshot_object(self, connector_id: str, object_name: str) -> tuple[Json, Json]:
        if not js_truthy(self._sql.connector(connector_id)):
            raise PlatformError(404, "No such SQL connection.")
        snapshot = self._discovery.latest(connector_id)
        if not js_truthy(snapshot):
            raise PlatformError(
                409, "Read this connection's schema first: a definition is checked against the views as they are."
            )
        obj = _same_object_in(snapshot["objects"], object_name)
        if obj is None:
            raise PlatformError(
                422, f"{object_name} is not a view this connection can read, so nothing can be defined on it."
            )
        return snapshot, obj

    def _target(self, connector_id: str, object_name: str, preferred: Json = None) -> Json:
        """The catalog a definition on this object is published into: the one named, else the only one on the
        connection that already has the object. As stored, not as read out: publishing saves it back (DECISIONS 108)."""
        if js_truthy(preferred):
            named = self._sql.mapping_set(preferred, {"raw": True})
            if not js_truthy(named) or not same(named["connectorId"], connector_id):
                raise PlatformError(409, "That catalog belongs to another SQL connection.")
            return named
        holding = [
            entry for entry in self._sql.list_mapping_sets({"raw": True})
            if same(entry["connectorId"], connector_id)
            and _same_object_in(entry["definition"]["objects"], object_name) is not None
        ]  # fmt: skip
        return holding[0] if len(holding) == 1 else None

    def _catalog_defaults(self, connector_id: str) -> Json:
        row = self._platform.get(
            "SELECT value_json FROM platform_settings WHERE workspace_id = ? AND key = ?",
            self._ws, f"semantic_catalog:{connector_id}",
        )  # fmt: skip
        return _loads(row["value_json"]) if row else None

    def _prepare(self, kind: str, given: object, preferred: Json = None) -> dict[str, Json]:
        schema = {"concept": CONCEPT, "mapping": MAPPING, "metric": METRIC}.get(kind, RELATIONSHIP)
        parsed = zod.safe_parse(schema, given)
        if parsed.issues:
            raise PlatformError(400, "This definition is not complete.", problems(parsed))
        body = cast(Json, parsed.value)
        if kind == "concept":
            return {"body": body, "identity": body["key"], "conceptKey": body["key"], "connectorId": None,
                    "object": None, "signature": {}, "status": "proposed", "mappingSetId": None}  # fmt: skip
        if kind == "mapping":
            return self._prepare_mapping(body, preferred)
        if kind == "metric":
            return self._prepare_metric(body, preferred)
        source = self._snapshot_object(body["connectorId"], body["from"]["object"])[1]
        target = self._snapshot_object(body["connectorId"], body["to"]["object"])[1]
        signature: dict[str, Json] = {}
        for obj, side in ((source, body["from"]), (target, body["to"])):
            for name, value in _signature_of(obj, side["columns"]).items():
                signature[f"{obj['name']}.{name}"] = value
        identity = js_join(
            [body["connectorId"], sql_object_key(source["name"]), ",".join(map(to_lower, body["from"]["columns"])),
             sql_object_key(target["name"]), ",".join(map(to_lower, body["to"]["columns"]))], "|",
        )  # fmt: skip
        return {
            "body": {**body, "from": {**body["from"], "object": source["name"]},
                     "to": {**body["to"], "object": target["name"]}},
            "identity": identity, "conceptKey": None, "connectorId": body["connectorId"], "object": source["name"],
            "signature": signature, "status": "proposed", "mappingSetId": None,
        }  # fmt: skip

    def _prepare_mapping(self, body: Json, preferred: Json) -> dict[str, Json]:
        obj = self._snapshot_object(body["connectorId"], body["object"])[1]
        target = self._target(body["connectorId"], obj["name"], preferred)
        named = prop(body, "column")
        if js_truthy(named):
            _refuse_personal(obj, [named], prop(target, "definition"))
        signature: Json = _signature_of(obj, [named]) if js_truthy(named) else {}
        column = js_keys(signature)[0] if js_truthy(named) else UNDEFINED
        return {
            "body": {**body, "object": obj["name"], **({"column": column} if js_truthy(column) else {})},
            "identity": js_join(
                [body["conceptKey"], body["connectorId"], sql_object_key(obj["name"]),
                 to_lower(nullish(column, "")), nullish(prop(prop(body, "value"), "stored"), "")], "|",
            ),
            "conceptKey": body["conceptKey"], "connectorId": body["connectorId"], "object": obj["name"],
            "signature": signature,
            # A concept with no source is settled as far as it can be: blocked, and never drives a query.
            "status": "blocked" if js_truthy(prop(body, "missing")) else "proposed",
            "mappingSetId": nullish(prop(target, "id"), None),
        }  # fmt: skip

    def _prepare_metric(self, body: Json, preferred: Json) -> dict[str, Json]:
        given = body["metric"]
        obj = self._snapshot_object(body["connectorId"], given["object"])[1]
        target = self._target(body["connectorId"], obj["name"], preferred)
        base = nullish(prop(target, "definition"), None)
        mapped = _same_object_in(base["objects"], obj["name"]) if js_truthy(base) else None
        time = nullish(prop(body, "time"), prop(mapped, "time"))
        columns = _metric_columns(given, prop(body, "time"))
        signature = _signature_of(obj, columns)
        _refuse_personal(obj, columns, base)
        merged = _mapped_with(base, obj, columns, time, _role_of(given, time))
        metric = {**given, "object": merged["name"]}
        # Checked exactly as the catalog will check it, with the parts it names already in the catalog.
        key = sql_object_key(merged["name"])
        others = [other for other in nullish(prop(base, "metrics"), []) if not same(other["id"], metric["id"])]
        issues = [
            issue for issue in validate_semantics({
                "domain": "", "objects": [merged], "entities": [], "relationships": [], "definitions": [],
                "statusMappings": [], "templates": [],
                "metrics": [*(other for other in others if sql_object_key(other["object"]) == key), metric],
            }) if issue["level"] == "error"
        ]  # fmt: skip
        if issues:
            raise PlatformError(422, " ".join(issue["message"] for issue in issues), issues)
        return {
            "body": {**body, "metric": metric, **({"time": time} if js_truthy(time) else {})},
            "identity": js_join([body["connectorId"], sql_object_key(obj["name"]), metric["id"]], "|"),
            "conceptKey": body["conceptKey"], "connectorId": body["connectorId"], "object": obj["name"],
            "signature": signature, "status": "proposed", "mappingSetId": nullish(prop(target, "id"), None),
        }  # fmt: skip

    def _publish(self, row: Row, actor: Json) -> Json:
        """Writes an approved metric or stored-code meaning into its catalog as a new version. A catalog whose latest
        version is approved gets a new approved version; one someone is drafting gets the change in that draft."""
        body = _loads(row["body_json"])
        if not (
            row["kind"] == "metric"
            or (row["kind"] == "mapping" and js_truthy(nullish(prop(body, "value"), prop(body, "time"))))
        ):
            return None
        connector_id = row["connector_id"]
        obj = self._snapshot_object(connector_id, row["object_name"])[1]
        target = self._target(connector_id, obj["name"], row["mapping_set_id"])
        base = nullish(prop(target, "definition"), {
            "domain": "", "objects": [], "entities": [], "relationships": [], "definitions": [], "statusMappings": [],
            "templates": [], "metrics": [], "values": [],
        })  # fmt: skip
        current = _same_object_in(base["objects"], obj["name"])
        if current is None:
            tenant = next((column for column in obj["columns"] if looks_like_tenant(column["name"])), None)
            if tenant is not None:
                raise PlatformError(
                    409,
                    f"{obj['name']} has a column {tenant['name']} that looks like a tenant column. Add the view to a "
                    "catalog with its row filter first, so a published definition cannot read across tenants.",
                )
        if row["kind"] == "metric":
            given, time = body["metric"], prop(body, "time")
            mapped = _mapped_with(base, obj, _metric_columns(given, time), time, _role_of(given, time))
            governed = {"definitionId": row["id"], "version": row["version"]}
            metric = {**given, "object": mapped["name"], "governed": governed}
            definition = {
                **base, "objects": _published_into(base["objects"], mapped),
                "metrics": [*(other for other in nullish(prop(base, "metrics"), [])
                              if not same(other["id"], metric["id"])), metric],
            }  # fmt: skip
        elif js_truthy(prop(body, "time")):
            # The column that places a row in time, with how it is stored: every period a question names is cut by it.
            time = {"column": _column_in(obj, body["column"])["name"], **body["time"]}
            without = base
            if current is not None:
                bare = {name: value for name, value in current.items() if name != "time"}
                without = {**base, "objects": [bare if entry is current else entry for entry in base["objects"]]}
            mapped = _mapped_with(without, obj, [body["column"]], time, lambda _name: "time")
            definition = {
                **base,
                "objects": [mapped if entry is current else entry for entry in base["objects"]]
                if current is not None else [*base["objects"], mapped],
            }  # fmt: skip
        else:
            definition = self._with_code(base, obj, body)
        drafting = same(prop(target, "status"), "draft")
        # A catalog created here is granted to whoever the administrator named for this connection's new catalogs, and
        # to nobody when no one was named: publishing a definition never widens who may read data.
        defaults = self._catalog_defaults(connector_id)
        name = nullish(prop(target, "name"), prop(defaults, "name"))
        if name is None or name is UNDEFINED:
            connection = nullish(prop(self._sql.connector(connector_id), "name"), "SQL")
            name = js_slice(f"{connection}: {obj['name']}", 0, 100)
        audience = nullish(
            prop(target, "audience"),
            nullish(prop(defaults, "audience"), {"everyone": False, "teams": [], "people": []}),
        )
        saved = self._sql.save_mapping_set(
            {"connectorId": connector_id, "name": name, "audience": audience, "definition": definition}, actor,
            prop(target, "id"),
        )  # fmt: skip
        active = not drafting
        # R6: the definition's author proposed it; whoever decided it approves the catalog version it makes.
        version = (
            self._sql.approve_mapping_set(
                saved["id"],
                actor,
                f"Published from the semantic registry: {row['kind']} {row['id']} v{row['version']}",
                {"proposers": [row["created_by"]]},
            )["version"]
            if active
            else saved["version"]
        )
        self._platform.run(
            "UPDATE semantic_definitions SET mapping_set_id = ?, published_version = ? "
            "WHERE workspace_id = ? AND id = ? AND version = ?",
            saved["id"], version, self._ws, row["id"], row["version"],
        )  # fmt: skip
        return {"mappingSetId": saved["id"], "version": version, "active": active}

    def _with_code(self, base: Json, obj: Json, body: Json) -> Json:
        """The catalog with a stored code's meaning in it."""
        mapped = _mapped_with(base, obj, [body["column"]], UNDEFINED, lambda _name: "dimension")
        column = _column_in(obj, body["column"])["name"]
        stored, label = body["value"]["stored"], body["value"]["label"]
        aliases = dict.fromkeys(js_trim(alias) for alias in [label, *body["value"]["aliases"]])
        value = {
            "id": concept_key_of(f"{column}_{stored}"), "object": mapped["name"], "column": column,
            "canonical": stored, "aliases": [alias for alias in aliases if alias][:30],
        }  # fmt: skip
        key, lowered = sql_object_key(mapped["name"]), to_lower(column)

        def here(entry: Json) -> bool:
            return sql_object_key(entry["object"]) == key and to_lower(entry["column"]) == lowered

        statuses = [entry for entry in base["statusMappings"] if not here(entry)]
        known = next((entry for entry in base["statusMappings"] if here(entry)), None)
        values = [
            entry for entry in nullish(prop(base, "values"), [])
            if not (same(entry["id"], value["id"]) or (here(entry) and same(entry["canonical"], value["canonical"])))
        ]  # fmt: skip
        return {
            **base, "objects": _published_into(base["objects"], mapped), "values": [*values, value],
            "statusMappings": [*statuses, {
                "object": mapped["name"], "column": column,
                "values": {**nullish(prop(known, "values"), {}), stored: label},
            }],
        }  # fmt: skip

    def _unpublish(self, row: Row, actor: Json) -> None:
        """Takes a deprecated metric out of its catalog, so a question no longer resolves to it."""
        if row["kind"] != "metric" or not row["mapping_set_id"]:
            return
        current = self._sql.mapping_set(row["mapping_set_id"], {"raw": True})
        metric_id = _loads(row["body_json"])["metric"]["id"]
        metrics: list[Json] = nullish(prop(prop(current, "definition"), "metrics"), [])
        carried = any(
            same(metric["id"], metric_id) and same(prop(prop(metric, "governed"), "definitionId"), row["id"])
            for metric in metrics
        )
        if not js_truthy(current) or not carried:
            return
        depends = [
            metric for metric in metrics
            if same(prop(metric, "numerator"), metric_id) or same(prop(metric, "denominator"), metric_id)
        ]  # fmt: skip
        if depends:
            names = ", ".join(metric["name"] for metric in depends)
            raise PlatformError(409, f"{names} is calculated from this metric. Deprecate that first.")
        drafting = same(prop(current, "status"), "draft")
        kept = [metric for metric in metrics if not same(metric["id"], metric_id)]
        saved = self._sql.save_mapping_set(
            {"connectorId": current["connectorId"], "name": current["name"], "audience": current["audience"],
             "definition": {**current["definition"], "metrics": kept}}, actor, current["id"],
        )  # fmt: skip
        # Taking a metric out only narrows what the catalog answers, so it needs no second approver (R6).
        if not drafting:
            self._sql.approve_mapping_set(
                saved["id"], actor, f"Removed a deprecated metric: {row['id']}", {"proposers": []}
            )

    def _filtered(self, wanted: Json = None) -> list[Row]:
        where = ["d.workspace_id = ?"]
        params: list[object] = [self._ws]
        for key, column in (("kind", "kind"), ("connectorId", "connector_id"), ("conceptKey", "concept_key")):
            if js_truthy(prop(wanted, key)):
                where.append(f"d.{column} = ?")
                params.append(wanted[key])
        status = prop(wanted, "status")
        statuses = cast("list[Json]", [] if status is UNDEFINED else status if isinstance(status, list) else [status])
        if statuses:
            where.append(f"d.status IN ({', '.join('?' for _ in statuses)})")
            params.extend(statuses)
        if prop(wanted, "latest") is not False:
            where.append("d.version = (SELECT MAX(version) FROM semantic_definitions m "
                         "WHERE m.workspace_id = d.workspace_id AND m.id = d.id)")  # fmt: skip
        sql = f"SELECT d.* FROM semantic_definitions d WHERE {' AND '.join(where)} ORDER BY d.created_at DESC, d.id LIMIT 1000"  # noqa: E501, S608
        rows = self._platform.all(sql, *params)
        name = prop(wanted, "object")
        if not js_truthy(name):
            return rows
        key = sql_object_key(name)
        return [row for row in rows if row["object_name"] is not None and sql_object_key(row["object_name"]) == key]

    def get(self, definition_id: str, version: Json = UNDEFINED) -> Json:
        row = self._latest_row(definition_id) if version is UNDEFINED else self._version_row(definition_id, version)
        return self._view(row) if row else None

    def _version_row(self, definition_id: str, version: Json) -> Row | None:
        return self._platform.get(
            "SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND version = ?",
            self._ws, definition_id, version,
        )  # fmt: skip

    def approved(self, definition_id: str) -> Json:
        """The version in force, or None: the latest may be a correction nobody has approved yet."""
        row = self._approved_row(definition_id)
        return self._view(row) if row else None

    def list(self, wanted: Json = None) -> list[Json]:
        """The latest version of each definition, newest first."""
        return [self._view(row) for row in self._filtered(wanted)]

    def approved_list(self, wanted: Json = None) -> list[Json]:
        """Every approved definition, whatever was proposed after it."""
        return self.list({**nullish(wanted, {}), "status": "approved", "latest": False})

    def versions(self, definition_id: str) -> list[Json]:
        rows = self._platform.all(
            "SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? ORDER BY version DESC",
            self._ws, definition_id,
        )  # fmt: skip
        return [self._view(row) for row in rows]

    def history(self, definition_id: str) -> list[Json]:
        rows = self._platform.all(
            "SELECT * FROM semantic_approvals WHERE workspace_id = ? AND definition_id = ? ORDER BY seq DESC LIMIT 200",
            self._ws, definition_id,
        )  # fmt: skip
        return [{
            "id": row["seq"], "definitionId": row["definition_id"], "version": row["version"], "kind": row["kind"],
            "decision": row["decision"], "actor": row["actor"], "role": row["role"], "comment": row["comment"],
            "evidence": _loads(row["evidence_json"]), "at": row["at"],
        } for row in rows]  # fmt: skip

    def concept_for(self, term: str) -> Json:
        """The approved concept a word names, by its key, its name or an approved synonym."""
        wanted = to_lower(js_trim(term))
        key = concept_key_of(wanted)
        for definition in self.approved_list({"kind": "concept"}):
            body = definition["body"]
            if (same(body["key"], key) or to_lower(body["name"]) == wanted
                    or any(to_lower(synonym) == wanted for synonym in body["synonyms"])):  # fmt: skip
                return definition
        return None

    def propose(self, kind: str, given: object, actor: Json, options: Json = None) -> Json:
        """Records what someone proposes a word, a column or a calculation means, checked against the views as they
        are now. The same content again is the same proposal; other content is a new version beside what is approved.
        `submit` asks an approver to decide."""
        if kind not in DEFINITION_KINDS:
            raise PlatformError(400, "Unknown kind of definition.")
        prepared = self._prepare(kind, given, prop(options, "mappingSetId"))
        definition_id = f"{kind[:3]}_{_hex(f'{self._ws}|{kind}|' + prepared['identity'])[:20]}"
        body_text = cast(str, js_json_dumps(prepared["body"]))
        digest = _hex(body_text)
        text_actor = isinstance(actor, str)
        label = actor if text_actor else principal_label(actor)
        submit = js_truthy(prop(options, "submit"))
        status = "blocked" if prepared["status"] == "blocked" else "pending_approval" if submit else "proposed"
        evidence: list[Json] = nullish(prop(options, "evidence"), [])[:30]
        source = nullish(prop(options, "sourceRef"), None)

        def submitted(row: Row) -> None:
            role = "system" if text_actor else nullish(self._roles.role_for(actor, "answer"), "member")
            self._log_decision(row, "submitted", actor, role, "")

        created = True
        with self._platform.transaction():
            latest = self._latest_row(definition_id)
            if latest is not None and latest["status"] in _LIVE and latest["body_hash"] == digest:
                # Nothing new: a retry, a resumed workflow or a second person saying the same thing.
                created = False
                if latest["status"] == "proposed" and status == "pending_approval":
                    self._platform.run(
                        "UPDATE semantic_definitions SET status = 'pending_approval' "
                        "WHERE workspace_id = ? AND id = ? AND version = ?",
                        self._ws, definition_id, latest["version"],
                    )  # fmt: skip
                    submitted(latest)
                row = cast(Row, self._latest_row(definition_id))
            else:
                undecided = latest is not None and latest["status"] in ("proposed", "pending_approval", "blocked")
                version = cast(Row, latest)["version"] if undecided else (latest["version"] if latest else 0) + 1
                signature = js_json_dumps(prepared["signature"])
                if undecided:
                    self._platform.run(
                        "UPDATE semantic_definitions SET status = ?, body_json = ?, body_hash = ?, signature_json = ?, "
                        "evidence_json = ?, mapping_set_id = ?, source_ref = ?, created_by = ?, created_at = ?, "
                        "concept_key = ?, connector_id = ?, object_name = ? "
                        "WHERE workspace_id = ? AND id = ? AND version = ?",
                        status, body_text, digest, signature, js_json_dumps(evidence), prepared["mappingSetId"],
                        source, label, self._now(), prepared["conceptKey"], prepared["connectorId"],
                        prepared["object"], self._ws, definition_id, version,
                    )  # fmt: skip
                else:
                    self._platform.run(
                        "INSERT INTO semantic_definitions (id, version, workspace_id, kind, identity_key, "
                        "concept_key, connector_id, object_name, status, body_json, body_hash, signature_json, "
                        "evidence_json, mapping_set_id, source_ref, created_by, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        definition_id, version, self._ws, kind, prepared["identity"], prepared["conceptKey"],
                        prepared["connectorId"], prepared["object"], status, body_text, digest, signature,
                        js_json_dumps(evidence), prepared["mappingSetId"], source, label, self._now(),
                    )  # fmt: skip
                row = cast(Row, self._latest_row(definition_id))
                if status == "pending_approval":
                    submitted(row)
        if created:
            self._audit.record({
                "actor": actor, "action": "semantic.propose", "targetKind": "semantic_definition",
                "targetId": definition_id, "outcome": "allowed", "detail": {
                    "kind": kind, "version": row["version"], "status": row["status"],
                    "concept": prepared["conceptKey"],
                },
            })  # fmt: skip
            self._notify(definition_id, "proposed")
        return self._view(row)

    def _record(self, actor: Json, action: str, definition_id: str, outcome: str, detail: Json) -> None:
        self._audit.record({
            "actor": actor, "action": action, "targetKind": "semantic_definition", "targetId": definition_id,
            "outcome": outcome, "detail": detail,
        })  # fmt: skip

    def _current(self, definition_id: str) -> Json:
        return self._view(cast(Row, self._latest_row(definition_id)))

    def submit(self, definition_id: str, actor: Json) -> Json:
        """A steward hands a proposal to the approvers."""
        role = self._roles.require(actor, "answer", {"kind": "semantic_definition", "id": definition_id})
        row = self._latest_row(definition_id)
        if row is None:
            raise PlatformError(404, "No such definition.")
        if row["status"] == "pending_approval":
            return self._view(row)
        if row["status"] != "proposed":
            raise PlatformError(409, "Only a proposal can be sent for approval.")
        with self._platform.transaction():
            self._platform.run(
                "UPDATE semantic_definitions SET status = 'pending_approval' "
                "WHERE workspace_id = ? AND id = ? AND version = ? AND status = 'proposed'",
                self._ws, definition_id, row["version"],
            )  # fmt: skip
            self._log_decision(row, "submitted", actor, role, "")
        self._record(actor, "semantic.submit", definition_id, "allowed", {"version": row["version"]})
        return self._current(definition_id)

    def decide(self, definition_id: str, version: Json, approve: bool, actor: Json, comment: str = "") -> Json:
        """An approver's decision on one version. Deciding again the same way changes nothing; deciding the other way
        is refused. On approval the earlier approved version is superseded and the definition published into its
        catalog in the same transaction."""
        role = self._roles.require(actor, "approve", {"kind": "semantic_definition", "id": definition_id})
        row = self._version_row(definition_id, version)
        if row is None:
            raise PlatformError(404, "No such definition version.")
        wanted = "approved" if approve else "rejected"
        action = "semantic.approve" if approve else "semantic.reject"
        if row["status"] == wanted:
            return self._view(row)
        if row["status"] not in ("proposed", "pending_approval"):
            self._record(actor, action, definition_id, "denied", {"version": version, "status": row["status"]})
            said = row["status"].replace("_", " ", 1)
            raise PlatformError(409, f"This version is already {said}. Decide the latest version instead.")
        if not same(cast(Row, self._latest_row(definition_id))["version"], version):
            raise PlatformError(409, "A newer version of this definition exists. Decide that one.")
        if approve and js_truthy(self._roles.get()["fourEyes"]) and row["created_by"] == principal_label(actor):
            self._record(actor, "semantic.approve", definition_id, "denied",
                         {"version": version, "reason": "four eyes"})  # fmt: skip
            raise PlatformError(403, "Someone other than the person who proposed this must approve it.")
        publication: Json = None
        superseded: Json = None
        with self._platform.transaction():
            if approve:
                previous = self._approved_row(definition_id)
                if previous is not None:
                    self._platform.run(
                        "UPDATE semantic_definitions SET status = 'superseded' "
                        "WHERE workspace_id = ? AND id = ? AND version = ?",
                        self._ws, definition_id, previous["version"],
                    )  # fmt: skip
                    superseded = previous["version"]
            changed = self._platform.run(
                "UPDATE semantic_definitions SET status = ?, decided_by = ?, decided_at = ?, stale_reason = NULL "
                "WHERE workspace_id = ? AND id = ? AND version = ? AND status IN ('proposed', 'pending_approval')",
                wanted, principal_label(actor), self._now(), self._ws, definition_id, version,
            )  # fmt: skip
            if not changed:
                raise PlatformError(409, "Someone else decided this version a moment ago.")
            self._log_decision(row, wanted, actor, role, comment, _loads(row["evidence_json"]))
            if approve:
                publication = self._publish({**row, "status": "approved"}, actor)
        self._record(actor, action, definition_id, "allowed", {
            "kind": row["kind"], "version": version, "role": role,
            **({"superseded": superseded} if js_truthy(superseded) else {}),
            **({"publication": publication} if js_truthy(publication) else {}),
        })  # fmt: skip
        self._notify(definition_id, wanted)
        return {**self._current(definition_id), "publication": publication}

    def deprecate(self, definition_id: str, actor: Json, comment: str = "") -> Json:
        """Withdraws an approved definition. Its history stays; a metric leaves its catalog."""
        role = self._roles.require(actor, "approve", {"kind": "semantic_definition", "id": definition_id})
        row = self._approved_row(definition_id) or self._latest_row(definition_id)
        if row is None:
            raise PlatformError(404, "No such definition.")
        if row["status"] == "deprecated":
            return self._view(row)
        if row["status"] not in ("approved", "stale", "blocked"):
            raise PlatformError(409, "Only a definition in force can be deprecated. Reject a proposal instead.")
        with self._platform.transaction():
            self._unpublish(row, actor)
            self._platform.run(
                "UPDATE semantic_definitions SET status = 'deprecated', decided_by = ?, decided_at = ? "
                "WHERE workspace_id = ? AND id = ? AND version = ?",
                principal_label(actor), self._now(), self._ws, definition_id, row["version"],
            )  # fmt: skip
            self._log_decision(row, "deprecated", actor, role, comment)
        self._record(actor, "semantic.deprecate", definition_id, "allowed", {"version": row["version"]})
        self._notify(definition_id, "deprecated")
        return self._current(definition_id)

    def mark_stale(self, connector_id: str, snapshot: Json, actor: Json) -> list[Json]:
        """After the connection's structure changed: every definition in force whose columns are gone or no longer
        what they were becomes stale, with the reason."""
        objects = {sql_object_key(obj["name"]): obj for obj in snapshot["objects"]}
        stale: list[Json] = []
        wanted = {"connectorId": connector_id, "status": ["approved", "pending_approval", "proposed"], "latest": False}
        for row in self._filtered(wanted):
            if row["kind"] == "concept":
                continue
            signature = _loads(row["signature_json"])
            problems_found: list[str] = []
            for name in js_keys(signature):
                was = signature[name]
                dotted = row["kind"] == "relationship"
                at = name.rfind(".")
                # `slice(0, lastIndexOf("."))` of a name with no dot drops its last character, as `slice(0, -1)`.
                object_name = name[:at] if dotted else row["object_name"]
                column_name = name[at + 1 :] if dotted else name
                obj = objects.get(sql_object_key(object_name))
                if obj is None:
                    problems_found.append(f"{object_name} can no longer be read")
                    break
                column = _column_in(obj, column_name)
                if column is None:
                    problems_found.append(f"{object_name}.{column_name} no longer exists")
                elif column_signature(column) != was:
                    problems_found.append(
                        f"{object_name}.{column_name} was {was} and is now {column_signature(column)}"
                    )
            if not problems_found:
                continue
            reason = js_slice("; ".join(problems_found), 0, 500)
            self._platform.run(
                "UPDATE semantic_definitions SET status = 'stale', stale_reason = ? "
                "WHERE workspace_id = ? AND id = ? AND version = ?",
                reason, self._ws, row["id"], row["version"],
            )  # fmt: skip
            self._record(actor, "semantic.stale", row["id"], "allowed",
                         {"version": row["version"], "snapshot": snapshot["id"], "reason": reason})  # fmt: skip
            stale.append({"id": row["id"], "reason": reason})
            self._notify(row["id"], "stale")
        return stale

    def revalidate(self, definition_id: str, actor: Json, comment: str = "") -> Json:
        """An approver confirms a stale definition still holds on the structure as it is now."""
        role = self._roles.require(actor, "approve", {"kind": "semantic_definition", "id": definition_id})
        row = self._platform.get(
            "SELECT * FROM semantic_definitions WHERE workspace_id = ? AND id = ? AND status = 'stale' "
            "ORDER BY version DESC LIMIT 1", self._ws, definition_id,
        )  # fmt: skip
        if row is None:
            raise PlatformError(409, "This definition is not stale.")
        if self._approved_row(definition_id) is not None:
            raise PlatformError(409, "A newer approved version already replaced this one.")
        prepared = self._prepare(row["kind"], _loads(row["body_json"]), row["mapping_set_id"])
        with self._platform.transaction():
            self._platform.run(
                "UPDATE semantic_definitions SET status = 'approved', stale_reason = NULL, signature_json = ?, "
                "decided_by = ?, decided_at = ? WHERE workspace_id = ? AND id = ? AND version = ?",
                js_json_dumps(prepared["signature"]), principal_label(actor), self._now(), self._ws, definition_id,
                row["version"],
            )  # fmt: skip
            self._log_decision(row, "revalidated", actor, role, comment)
            self._publish({**row, "status": "approved"}, actor)
        self._record(actor, "semantic.revalidate", definition_id, "allowed", {"version": row["version"]})
        self._notify(definition_id, "revalidated")
        return self._current(definition_id)

    def set_catalog_defaults(self, connector_id: str, given: Json, actor: Json) -> None:
        """Who a catalog that publishing creates on this connection is granted to, and what it is called. An
        administrator's to set."""
        self._roles.require(actor, "manage", {"kind": "sql_connector", "id": connector_id})
        if not js_truthy(self._sql.connector(connector_id)):
            raise PlatformError(404, "No such SQL connection.")
        parsed = zod.safe_parse(AUDIENCE, prop(given, "audience"))
        if parsed.issues:
            raise PlatformError(400, "Check who the new catalog is granted to.")
        audience = cast(Json, parsed.value)
        name = prop(given, "name")
        value = {"audience": audience, **({"name": js_slice(name, 0, 100)} if js_truthy(name) else {})}
        self._platform.run(
            "INSERT INTO platform_settings (workspace_id, key, value_json, updated_by, updated_at) "
            "VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, "
            "updated_by = excluded.updated_by, updated_at = excluded.updated_at",
            self._ws, f"semantic_catalog:{connector_id}", js_json_dumps(value), principal_label(actor), self._now(),
        )  # fmt: skip
        self._audit.record({
            "actor": actor, "action": "semantic.catalog_defaults", "targetKind": "sql_connector",
            "targetId": connector_id, "outcome": "allowed", "detail": {
                "everyone": audience["everyone"], "teams": len(audience["teams"]), "people": len(audience["people"]),
            },
        })  # fmt: skip

    def target_for(self, connector_id: str, obj: str, preferred: Json = None) -> Json:
        """The catalog a definition on this object would be published into, when that is already decided."""
        return nullish(prop(self._target(connector_id, obj, preferred), "id"), None)

    def counts(self) -> Json:
        # What is in force, or was until its data changed, counts whatever was proposed after it.
        def standing(status: str) -> int:
            row = self._platform.get(
                "SELECT COUNT(DISTINCT d.id) AS n FROM semantic_definitions d WHERE d.workspace_id = ? "
                "AND d.status = ? AND (d.status = 'approved' OR NOT EXISTS (SELECT 1 FROM semantic_definitions a "
                "WHERE a.workspace_id = d.workspace_id AND a.id = d.id AND a.status = 'approved'))",
                self._ws, status,
            )  # fmt: skip
            return row["n"] if row else 0

        per_status = self._platform.all(
            "SELECT d.status AS status, COUNT(*) AS n FROM semantic_definitions d WHERE d.workspace_id = ? "
            "AND d.version = (SELECT MAX(version) FROM semantic_definitions m "
            "WHERE m.workspace_id = d.workspace_id AND m.id = d.id) GROUP BY d.status",
            self._ws,
        )
        latest = {row["status"]: row["n"] for row in per_status}
        return {
            "approved": standing("approved"), "proposed": latest.get("proposed", 0),
            "pendingApproval": latest.get("pending_approval", 0), "blocked": latest.get("blocked", 0),
            "stale": standing("stale"),
        }  # fmt: skip
