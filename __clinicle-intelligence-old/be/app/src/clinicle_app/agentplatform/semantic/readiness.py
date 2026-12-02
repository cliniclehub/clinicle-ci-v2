"""semantic/readiness.ts: the gate between a question and SQL. A metric may be compiled only when its business
definition is approved and in force, the catalog carries that version, every column it reads still exists as it was
approved, and its rule is complete."""

from __future__ import annotations

from typing import Protocol

from ...analytics.catalog import column_of, metric_of, object_of
from ...analytics.resolver import sql_object_key
from ...core.jscase import to_lower
from ...core.jscompat import js_keys, js_to_string, js_truthy
from ..discovery import column_signature
from ..values import Json, nullish, prop, same


class Registry(Protocol):
    def approved(self, definition_id: str) -> Json: ...
    def get(self, definition_id: str) -> Json: ...
    def versions(self, definition_id: str) -> list[Json]: ...


class Sql(Protocol):
    def approved_mapping_set(self, mapping_set_id: str) -> Json: ...


class Discovery(Protocol):
    def latest(self, connector_id: str) -> Json: ...


def _columns_of(metric: Json) -> list[str]:
    rule, column = prop(metric, "transition"), prop(metric, "column")
    names: list[str] = [column] if js_truthy(column) else []
    names += [entry["column"] for entry in nullish(prop(metric, "filters"), [])]
    if js_truthy(rule):
        names += [rule["entity"], rule["state"], rule["orderBy"], *nullish(prop(rule, "tieBreakers"), [])]
    return list(dict.fromkeys(names))


def _found(value: Json) -> Json:
    """`value ?? undefined` for a lookup: a definition or snapshot that is not there is None."""
    return nullish(value, None)


class ReadinessGate:
    def __init__(self, sql: Sql, discovery: Discovery, registry: Registry) -> None:
        self._sql, self._discovery, self._registry = sql, discovery, registry

    def _one(self, catalog: Json, metric: Json, connector_id: Json, timed: bool) -> Json:
        governed = prop(metric, "governed")
        definition_id: Json = nullish(prop(governed, "definitionId"), None)
        definition_version: Json = None
        name = js_to_string(metric["name"])

        def refused(reason: str, outcome: str = "blocked") -> Json:
            return {"ready": False, "outcome": outcome, "definitionId": definition_id, "reason": reason}

        if js_truthy(governed):
            approved = _found(self._registry.approved(governed["definitionId"]))
            latest = _found(self._registry.get(governed["definitionId"]))
            if approved is None:
                # The version that was in force says why it no longer is, whatever was proposed or rejected after it.
                lapsed = next((version for version in self._registry.versions(governed["definitionId"])
                               if version["status"] in ("stale", "deprecated")), None)  # fmt: skip
                status = nullish(prop(lapsed, "status"), nullish(prop(latest, "status"), "missing"))
                if status in ("pending_approval", "proposed"):
                    return refused(f"{name} is waiting for a data owner's approval.", "pending_approval")
                if status == "stale":
                    why = js_to_string(nullish(prop(lapsed, "staleReason"), "its columns changed"))
                    return refused(
                        f"{name} was approved against data that has since changed ({why}). "
                        "A data owner must confirm it again before it can be used."
                    )
                gone = "no longer defined" if status == "missing" else js_to_string(status)
                return refused(f"{name} is {gone}, so it cannot be used.")
            if not same(approved["version"], governed["version"]):
                return refused(
                    f"The catalog still carries version {js_to_string(governed['version'])} of {name}; version "
                    f"{js_to_string(approved['version'])} is the approved one. Publish the catalog again."
                )
            if sql_object_key(approved["body"]["metric"]["object"]) != sql_object_key(metric["object"]):
                return refused(f"{name} in the catalog reads another view than the approved definition does.")
            definition_version = approved["version"]
        obj = _found(object_of(catalog["definition"], metric["object"]))
        view = js_to_string(metric["object"])
        if obj is None:
            return refused(f"{view} is not an approved view of {js_to_string(catalog['name'])}.")
        aggregation = metric["aggregation"]
        if aggregation == "transition_count" and not js_truthy(prop(metric, "transition")):
            return refused(f"{name} has no transition rule, so there is nothing to calculate.")
        if aggregation not in ("count", "ratio", "transition_count") and not js_truthy(prop(metric, "column")):
            verb = "counts" if aggregation == "count_distinct" else "adds up"
            return refused(f"{name} does not say which column it {verb}.")
        # The structure as the connection last reported it: a column that is gone or retyped cannot be read as approved.
        snapshot = _found(self._discovery.latest(connector_id)) if js_truthy(connector_id) else None
        if snapshot is not None:
            live = next((entry for entry in snapshot["objects"]
                         if sql_object_key(entry["name"]) == sql_object_key(metric["object"])), None)  # fmt: skip
            if live is None:
                return refused(
                    f"{view} can no longer be read on this connection, so {name} cannot be calculated. "
                    "Read the schema again and review the catalog."
                )
            signature: Json = {}
            if js_truthy(governed):
                signature = nullish(prop(self._registry.approved(governed["definitionId"]), "signature"), {})
            times = prop(obj, "time")
            for wanted in [*_columns_of(metric), *([times["column"]] if timed and js_truthy(times) else [])]:
                lowered = to_lower(wanted)
                column = next((entry for entry in live["columns"] if to_lower(entry["name"]) == lowered), None)
                where = f"{view}.{js_to_string(wanted)}"
                if column is None:
                    return refused(f"{where} no longer exists, so {name} cannot be calculated. A data owner must "
                                   "review it.")  # fmt: skip
                was = next((signature[key] for key in js_keys(signature) if to_lower(key) == lowered), None)
                recorded = prop(nullish(column_of(obj, wanted), None), "type")
                if js_truthy(was) and not same(was, column_signature(column)):
                    return refused(
                        f"{where} was {js_to_string(was)} when {name} was approved and is now "
                        f"{column_signature(column)}. A data owner must confirm the definition again."
                    )
                if not js_truthy(was) and js_truthy(recorded) and to_lower(recorded) != to_lower(column["type"]):
                    return refused(
                        f"{where} was {recorded} when the catalog was approved and is now "
                        f"{js_to_string(column['type'])}. Review the catalog before using {name}."
                    )
        return {"ready": True, "definitionId": definition_id, "definitionVersion": definition_version}

    def check(self, catalog: Json, metric_id: str, timed: bool = False) -> Json:
        """Whether `metric_id` of this catalog may be compiled now. `timed`: the question names a period or a
        trend."""
        metric = _found(metric_of(catalog["definition"], metric_id))
        if metric is None:
            reason = f"{metric_id} is not an approved metric of {js_to_string(catalog['name'])}."
            return {"ready": False, "outcome": "blocked", "definitionId": None, "reason": reason}
        connector_id = nullish(prop(self._sql.approved_mapping_set(catalog["mappingSetId"]), "connectorId"), None)
        own = self._one(catalog, metric, connector_id, timed)
        if not own["ready"] or metric["aggregation"] != "ratio":
            return own
        # A rate is ready only when what it divides is.
        for part in (prop(metric, "numerator"), prop(metric, "denominator")):
            part_metric = _found(metric_of(catalog["definition"], part)) if js_truthy(part) else None
            if part_metric is None:
                reason = f"{js_to_string(metric['name'])} needs an approved numerator and denominator."
                return {"ready": False, "outcome": "blocked", "definitionId": own["definitionId"], "reason": reason}
            checked = self._one(catalog, part_metric, connector_id, timed)
            if not checked["ready"]:
                return checked
        return own
