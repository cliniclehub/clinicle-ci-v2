"""agent-platform/analytics/discovery.ts: `fingerprint` and `columnSignature`."""

from __future__ import annotations

import hashlib
from typing import cast

from ..analytics.resolver import sql_object_key
from ..core.jscase import to_lower
from ..core.jscollate import locale_compare
from ..core.jscompat import UNDEFINED, js_json_dumps, js_to_string, js_truthy
from ..core.jssort import js_sort
from .values import Json, prop


def _by_name(a: Json, b: Json) -> float:
    return locale_compare(a["name"], b["name"])


def _canonical(objects: list[Json]) -> list[Json]:
    """discovery.ts `canonical`: each object's columns, then the objects, sorted by name."""
    out = [{**obj, "columns": js_sort(list(obj["columns"]), _by_name)} for obj in objects]
    return js_sort(out, _by_name)


def _size(column: Json) -> str | None:
    precision, scale, length = prop(column, "precision"), prop(column, "scale"), prop(column, "maxLength")
    if precision is not UNDEFINED:
        return js_to_string(precision) + ("," + js_to_string(scale) if scale is not UNDEFINED else "")
    if length is not UNDEFINED and length is not None:
        return js_to_string(length)
    return None


def column_signature(column: Json) -> str:
    """`columnSignature(column)`: `decimal(10,2) null`."""
    size = _size(column)
    nullable = prop(column, "nullable")
    tail = "" if nullable is UNDEFINED else " null" if js_truthy(nullable) else " not null"
    return to_lower(cast(str, column["type"])) + (f"({size})" if js_truthy(size) else "") + tail


def structure_text(objects: list[Json]) -> str:
    """The JSON fingerprint hashes."""
    structure = [
        {
            "name": sql_object_key(obj["name"]), "type": prop(obj, "type"),
            "columns": [[to_lower(column["name"]), column_signature(column)] for column in obj["columns"]],
        }
        for obj in _canonical(objects)
    ]  # fmt: skip
    return cast(str, js_json_dumps(structure))


def fingerprint(objects: list[Json]) -> str:
    """`fingerprint(objects)`."""
    return hashlib.sha256(structure_text(objects).encode("utf-8")).hexdigest()
