"""analytics/catalog.ts: its lookups (an object by its SQL key, a column by its name in any case, a metric by its id;
each returns the entry, or None where the TypeScript returns undefined) and `validateSemantics`."""

from __future__ import annotations

from typing import Final, cast

from ..core.jscase import to_lower
from .jsonish import Json, items
from .resolver import sql_object_key


def object_of(definition: Json, name: str) -> Json:
    key = sql_object_key(name)
    return next((obj for obj in items(definition["objects"]) if sql_object_key(obj["name"]) == key), None)


def column_of(obj: Json, name: str) -> Json:
    wanted = to_lower(name)
    return next((column for column in items(obj["columns"]) if to_lower(column["name"]) == wanted), None)


def metric_of(definition: Json, metric_id: object) -> Json:
    return next((metric for metric in items(definition.get("metrics")) if metric["id"] == metric_id), None)


_RATIO_PARTS: Final = frozenset({"count", "count_distinct", "sum"})


def validate_semantics(definition: Json) -> list[Json]:
    """`validateSemantics`: every metric, value and time column must point at approved structure, and a rate must have
    an approved numerator and denominator of the same object. Errors block saving."""
    issues: list[Json] = []

    def error(path: str, message: str) -> None:
        issues.append({"level": "error", "path": path, "message": message})

    for index, obj in enumerate(definition["objects"]):
        time = obj.get("time")
        if time and column_of(obj, time["column"]) is None:
            error(f"objects.{index}.time.column",
                  f"{obj['name']}: the time column {time['column']} is not an approved column.")  # fmt: skip
    metric_ids: set[str] = set()
    for index, metric in enumerate(items(definition.get("metrics"))):
        path, name = f"metrics.{index}", metric["name"]
        if metric["id"] in metric_ids:
            error(f"{path}.id", f"Metric id {metric['id']} is used twice.")
        metric_ids.add(metric["id"])
        obj = object_of(definition, metric["object"])
        if obj is None:
            error(f"{path}.object", f"{name}: {metric['object']} is not an object of this mapping set.")
            continue
        aggregation = metric["aggregation"]
        if aggregation == "ratio":
            parts = [
                metric_of(definition, metric[role]) if metric.get(role) else None
                for role in ("numerator", "denominator")
            ]
            if any(part is None for part in parts):
                error(path, f"{name}: a rate needs approved numerator and denominator metrics.")
                continue
            for role, part in zip(("numerator", "denominator"), cast("list[Json]", parts), strict=True):
                if part["aggregation"] == "ratio":
                    error(f"{path}.{role}", f"{name}: the {role} cannot itself be a rate.")
                elif part["aggregation"] not in _RATIO_PARTS:
                    error(f"{path}.{role}", f"{name}: the {role} must be a count, a distinct count or a sum.")
                if sql_object_key(part["object"]) != sql_object_key(metric["object"]):
                    error(f"{path}.{role}",
                          f"{name}: the {role} must count the same object, so both share one grain.")  # fmt: skip
            continue
        rule = metric.get("transition")
        if aggregation == "transition_count":
            if not rule:
                error(f"{path}.transition",
                      f"{name}: a transition count needs its rule: the entity, the state, and the values before and "
                      "after.")  # fmt: skip
                continue
            named = [("entity", rule["entity"]), ("state", rule["state"]), ("orderBy", rule["orderBy"]),
                     *(("tieBreakers", column) for column in items(rule.get("tieBreakers")))]  # fmt: skip
            for role, column_name in named:
                column = column_of(obj, column_name)
                if column is None:
                    error(f"{path}.transition.{role}",
                          f"{name}: {column_name} is not an approved column of {obj['name']}.")  # fmt: skip
                elif column.get("role") == "text":
                    error(f"{path}.transition.{role}",
                          f"{name}: {column_name} is free text and cannot define a transition.")  # fmt: skip
            # A period and an entity's row order must be the same clock.
            time = obj.get("time")
            if not time:
                error(f"{path}.transition.orderBy",
                      f"{name}: {obj['name']} has no approved time column to order its rows by.")  # fmt: skip
            elif to_lower(time["column"]) != to_lower(rule["orderBy"]):
                error(f"{path}.transition.orderBy",
                      f"{name}: rows must be ordered by {obj['name']}'s time column {time['column']}, not "
                      f"{rule['orderBy']}.")  # fmt: skip
            if to_lower(rule["entity"]) == to_lower(rule["state"]):
                error(f"{path}.transition", f"{name}: the entity and the state cannot be the same column.")
        elif rule:
            error(f"{path}.transition", f"{name}: only a transition count has a transition rule.")
        elif aggregation != "count":
            if not metric.get("column"):
                error(f"{path}.column", f"{name}: {aggregation} needs a column.")
            elif column_of(obj, metric["column"]) is None:
                error(f"{path}.column", f"{name}: {metric['column']} is not an approved column of {obj['name']}.")
        for number, condition in enumerate(items(metric.get("filters"))):
            if column_of(obj, condition["column"]) is None:
                error(f"{path}.filters.{number}",
                      f"{name}: {condition['column']} is not an approved column of {obj['name']}.")  # fmt: skip
    value_ids: set[str] = set()
    for index, value in enumerate(items(definition.get("values"))):
        if value["id"] in value_ids:
            error(f"values.{index}.id", f"Value id {value['id']} is used twice.")
        value_ids.add(value["id"])
        obj = object_of(definition, value["object"])
        if obj is None or column_of(obj, value["column"]) is None:
            error(f"values.{index}",
                  f"{value['canonical']}: {value['object']}.{value['column']} is not an approved column.")  # fmt: skip
    return issues
