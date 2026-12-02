"""Stored rows as the Node server's schemas read them (agent-platform/schemas.ts, builder-policy.ts).

The TypeScript reads parse a stored configuration, mapping definition and Bot Builder policy with zod, which returns a
new object (its keys in the schema's order, defaults filled in) after trimming, lower-casing and de-duplicating. The
platform writes only what those schemas returned, so a stored row is already its own parse. This module accepts exactly
such a row, rebuilding it in the schema's key order with its defaults, and answers `Defer` for anything a transform
would change or a rule would refuse: the Node server then answers that request itself. It never accepts what zod would
refuse or returns what zod would not; where a rule could be read two ways it is the stricter one here (a maximum
counts UTF-16 units, a minimum code points).
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from typing import Final, cast

from ..core import jstime
from ..core.jscase import to_lower
from ..core.jscompat import js_len, js_trim
from ..core.nodetables import jsunicode
from .values import Json

Check = Callable[[Json], Json]


class Defer(Exception):
    """This app cannot be sure of the Node server's answer: the server answers the request itself. The message is a
    short fixed reason, never a value read from the store."""


BOT_TYPES: Final = ("document", "analytics", "workflow", "hybrid", "orchestrator", "custom")
CAPABILITY_KEYS: Final = (
    "conversationMemory", "longTermMemory", "rag", "sqlKnowledge", "sqlExecution", "workflowContext",
    "episodicMemory", "sharedTaskMemory", "taskExecution", "delegation",
)  # fmt: skip
BUILDER_MODES: Final = ("publish", "review", "hidden")
CLASSIFICATIONS: Final = ("internal", "confidential", "restricted")
COLUMN_ROLES: Final = ("dimension", "measure", "time", "identifier", "text")
AGGREGATIONS: Final = ("count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count")
FILTER_OPS: Final = ("eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null")
_MAX_SAFE: Final = 2**53 - 1

_BOT_ID: Final = re.compile(r"[A-Za-z0-9_-]{1,128}")
_REF_ID: Final = re.compile(r"[A-Za-z0-9_-]{1,80}")
_TEMPLATE_ID: Final = re.compile(r"[A-Za-z0-9_-]{1,60}")
_PARAMETER: Final = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,40}")
_SEMANTIC_ID: Final = re.compile(r"[a-z][a-z0-9_]{0,63}")
_NUMBER: Final = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
_COLLECTION: Final = re.compile(f"[{jsunicode.LETTER}{jsunicode.NUMBER} _-]{{1,40}}")
# zod 4's default e-mail pattern.
_EMAIL: Final = re.compile(
    r"(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}"
)


def refuse() -> Defer:
    return Defer("stored-shape")


def string(
    minimum: int = 0, maximum: int | None = None, *, trimmed: bool = False, pattern: re.Pattern[str] | None = None
) -> Check:
    def check(value: Json) -> Json:
        if not isinstance(value, str) or (trimmed and js_trim(value) != value) or len(value) < minimum:
            raise refuse()
        if maximum is not None and js_len(value) > maximum:
            raise refuse()
        if pattern is not None and pattern.fullmatch(value) is None:
            raise refuse()
        return value

    return check


def enum(*options: str) -> Check:
    def check(value: Json) -> Json:
        if not isinstance(value, str) or value not in options:
            raise refuse()
        return value

    return check


def boolean(value: Json) -> Json:
    if not isinstance(value, bool):
        raise refuse()
    return value


def integer(minimum: int = -_MAX_SAFE, maximum: int = _MAX_SAFE) -> Check:
    def check(value: Json) -> Json:
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise refuse()
        if isinstance(value, float) and not value.is_integer():
            raise refuse()
        if not minimum <= value <= maximum:
            raise refuse()
        return value

    return check


def literal(expected: int | str) -> Check:
    def check(value: Json) -> Json:
        if isinstance(value, bool) or type(value) not in (type(expected), float) or value != expected:
            raise refuse()
        return value

    return check


def nullable(inner: Check) -> Check:
    return lambda value: None if value is None else inner(value)


def array(item: Check, *, minimum: int = 0, maximum: int | None = None, unique: bool = False) -> Check:
    """`z.array(item)`; `unique` for one that `[...new Set(items)]` transforms: a repeat would be dropped there."""

    def check(value: Json) -> Json:
        if not isinstance(value, list):
            raise refuse()
        items = cast(list[Json], value)
        if len(items) < minimum or (maximum is not None and len(items) > maximum):
            raise refuse()
        parsed = [item(entry) for entry in items]
        if unique and len(set(cast(list[str], parsed))) != len(parsed):
            raise refuse()
        return parsed

    return check


class Field:
    def __init__(self, check: Check, *, optional: bool = False, default: Callable[[], Json] | None = None) -> None:
        self.check = check
        self.optional = optional
        self.default = default


def optional(check: Check) -> Field:
    return Field(check, optional=True)


def default(check: Check, make: Callable[[], Json]) -> Field:
    """`.default(value)`, `.optional()` after it included: zod 4 fills it in either way."""
    return Field(check, default=make)


def obj(
    shape: Sequence[tuple[str, Check | Field]], *, refine: Callable[[dict[str, Json]], bool] | None = None
) -> Check:
    """A `.strict()` object: the shape's keys in its order, no other key."""
    fields = [(name, entry if isinstance(entry, Field) else Field(entry)) for name, entry in shape]
    names = {name for name, _ in fields}

    def check(value: Json) -> Json:
        if not isinstance(value, dict):
            raise refuse()
        mapping = cast(dict[str, Json], value)
        if not names.issuperset(mapping):
            raise refuse()
        out: dict[str, Json] = {}
        for name, field in fields:
            if name in mapping:
                out[name] = field.check(mapping[name])
            elif field.default is not None:
                out[name] = field.default()
            elif not field.optional:
                raise refuse()
        if refine is not None and not refine(out):
            raise refuse()
        return out

    return check


def record(key: Check, item: Check) -> Check:
    def check(value: Json) -> Json:
        if not isinstance(value, dict):
            raise refuse()
        mapping = cast(dict[str, Json], value)
        if "__proto__" in mapping:
            raise refuse()
        return {key(name): item(entry) for name, entry in mapping.items()}

    return check


def _person(value: Json) -> Json:
    entry = cast(str, string(0, 254, trimmed=True)(value))
    if to_lower(entry) != entry or (entry != "owner" and _EMAIL.fullmatch(entry) is None):
        raise refuse()
    return entry


def _time_zone(value: Json) -> Json:
    # zod asks Intl, so Intl's names as Node wrote them decide, never this machine's tzdata: that lists names Intl
    # refuses. Bare names but "UTC" stay the Node server's to answer.
    zone = cast(str, string(0, 64)(value))
    if zone != "UTC" and ("/" not in zone or jstime.resolve_zone(zone) is None):
        raise refuse()
    return zone


_REFS: Final = array(string(pattern=_REF_ID), maximum=32, unique=True)
AUDIENCE: Final = obj([("everyone", boolean), ("teams", _REFS), ("people", array(_person, maximum=500, unique=True))])
_DAYS: Final = nullable(integer())
_ACCESS: Final = enum("read", "read_write")

CAPABILITY_CONFIG: Final = obj([
    ("schemaVersion", literal(1)),
    ("botType", enum(*BOT_TYPES)),
    ("orchestratorId", nullable(string(pattern=_BOT_ID))),
    ("capabilities", obj([
        ("conversationMemory", obj([
            ("enabled", boolean), ("recentMessageLimit", integer()), ("summaryStrategy", enum("rolling", "none")),
            ("retentionDays", _DAYS),
        ])),
        ("longTermMemory", obj([
            ("enabled", boolean), ("access", _ACCESS),
            ("scopes", array(enum("user", "team", "organization"), maximum=3, unique=True)),
            ("collections", array(string(trimmed=True, pattern=_COLLECTION), maximum=16, unique=True)),
            ("retentionDays", _DAYS),
        ])),
        ("rag", obj([
            ("enabled", boolean), ("knowledgeSpaceIds", _REFS), ("maxResults", integer()),
            ("strategy", enum("hybrid", "lexical")), ("citations", enum("required", "optional")),
        ])),
        ("sqlKnowledge", obj([("enabled", boolean), ("mappingSetIds", _REFS)])),
        ("sqlExecution", obj([
            ("enabled", boolean), ("connectorId", nullable(string(pattern=_REF_ID))), ("mappingSetIds", _REFS),
            ("allowedObjects", array(string(1, 256, trimmed=True), maximum=200, unique=True)),
            ("access", literal("read_only")), ("maxRows", integer()), ("timeoutMs", integer()),
        ])),
        ("workflowContext", obj([("enabled", boolean), ("history", enum("own", "team"))])),
        ("episodicMemory", obj([
            ("enabled", boolean), ("access", _ACCESS), ("scope", enum("own", "team")), ("retentionDays", _DAYS),
        ])),
        ("sharedTaskMemory", obj([("enabled", boolean), ("access", enum("read", "read_publish"))])),
        ("taskExecution", obj([("enabled", boolean), ("toolIds", _REFS)])),
        ("delegation", obj([
            ("enabled", boolean), ("agentIds", array(string(pattern=_BOT_ID), maximum=32, unique=True)),
            ("scope", optional(enum("listed", "accessible"))),
        ])),
    ])),
    ("access", AUDIENCE),
])  # fmt: skip

_SQL_NAME: Final = string(1, 256, trimmed=True)
_SEMANTIC: Final = string(pattern=_SEMANTIC_ID)
_WORDS: Final = default(array(string(1, 100, trimmed=True), maximum=30), list)


def _text(maximum: int) -> Field:
    return default(string(0, maximum, trimmed=True), str)


def _object_name(value: Json) -> Json:
    name = cast(str, _SQL_NAME(value))
    if len(name.split(".")) > 2:
        raise refuse()
    return name


def _filter_holds(entry: dict[str, Json]) -> bool:
    op, values = cast(str, entry["op"]), cast(list[str], entry["values"])
    if op in ("is_null", "not_null"):
        return not values
    if not values:
        return False
    return op not in ("gt", "gte", "lt", "lte") or (len(values) == 1 and _NUMBER.fullmatch(values[0]) is not None)


_METRIC_FILTER: Final = obj([
    ("column", _SQL_NAME), ("op", enum(*FILTER_OPS)), ("values", default(array(string(0, 200), maximum=50), list)),
], refine=_filter_holds)  # fmt: skip
_STATES: Final = array(string(1, 200), minimum=1, maximum=20, unique=True)
_TRANSITION: Final = obj([
    ("entity", _SQL_NAME), ("state", _SQL_NAME), ("from", _STATES), ("to", _STATES), ("orderBy", _SQL_NAME),
    ("tieBreakers", optional(array(_SQL_NAME, maximum=4))),
    ("count", default(enum("transitions", "entities"), lambda: "transitions")),
    ("duplicates", default(enum("collapse", "keep"), lambda: "collapse")),
    ("missingPrevious", default(enum("exclude", "count"), lambda: "exclude")),
    ("lookbackDays", default(integer(0, 3660), lambda: 30)),
    ("withinSeconds", optional(integer(1, 366 * 86_400))),
], refine=lambda rule: not set(cast(list[str], rule["from"])) & set(cast(list[str], rule["to"])))  # fmt: skip
_METRIC: Final = obj([
    ("id", _SEMANTIC), ("name", string(1, 100, trimmed=True)), ("description", _text(1000)), ("object", _SQL_NAME),
    ("aggregation", enum(*AGGREGATIONS)), ("column", optional(_SQL_NAME)),
    ("filters", optional(array(_METRIC_FILTER, maximum=10))),
    ("numerator", optional(_SEMANTIC)), ("denominator", optional(_SEMANTIC)), ("synonyms", _WORDS),
    ("transition", optional(_TRANSITION)), ("unit", optional(string(0, 40, trimmed=True))),
    ("nullHandling", optional(enum("ignore", "zero"))),
    ("governed", optional(obj([("definitionId", string(pattern=_REF_ID)), ("version", integer(1))]))),
])  # fmt: skip
_COLUMN: Final = obj([
    ("name", _SQL_NAME), ("description", _text(500)), ("type", optional(string(0, 64))),
    ("role", optional(enum(*COLUMN_ROLES))), ("classification", optional(enum(*CLASSIFICATIONS))), ("synonyms", _WORDS),
])  # fmt: skip
_ROW_FILTER: Final = obj([("column", _SQL_NAME), ("source", enum("workspace", "person_email"))])
_OBJECT: Final = obj([
    ("name", _object_name), ("description", _text(1000)), ("columns", array(_COLUMN, minimum=1, maximum=300)),
    ("rowFilter", optional(_ROW_FILTER)), ("grain", optional(string(0, 200, trimmed=True))),
    ("time", optional(obj([("column", _SQL_NAME), ("storedAs", enum("utc", "local")), ("timezone", _time_zone)]))),
])  # fmt: skip

MAPPING_DEFINITION: Final = obj([
    ("domain", _text(100)),
    ("objects", array(_OBJECT, minimum=1, maximum=100)),
    ("entities", default(array(obj([
        ("name", string(1, 100, trimmed=True)), ("object", _SQL_NAME), ("key", _SQL_NAME), ("description", _text(500)),
    ]), maximum=100), list)),
    ("relationships", default(array(obj([
        ("from", _SQL_NAME), ("to", _SQL_NAME), ("on", string(1, 500, trimmed=True)), ("description", _text(500)),
    ]), maximum=100), list)),
    ("definitions", default(array(obj([
        ("term", string(1, 100, trimmed=True)), ("meaning", string(1, 1000, trimmed=True)),
    ]), maximum=200), list)),
    ("statusMappings", default(array(obj([
        ("object", _SQL_NAME), ("column", _SQL_NAME), ("values", record(string(0, 100), string(0, 200))),
    ]), maximum=100), list)),
    ("templates", default(array(obj([
        ("id", string(pattern=_TEMPLATE_ID)), ("title", string(1, 200, trimmed=True)), ("sql", string(1, 10_000)),
        ("parameters", default(array(string(pattern=_PARAMETER), maximum=20), list)),
    ]), maximum=50), list)),
    ("metrics", optional(array(_METRIC, maximum=200))),
    ("values", optional(array(obj([
        ("id", _SEMANTIC), ("object", _SQL_NAME), ("column", _SQL_NAME), ("canonical", string(0, 200)),
        ("aliases", _WORDS),
    ]), maximum=2000))),
])  # fmt: skip

BUILDER_POLICY: Final = obj([
    ("revision", integer(0)),
    ("modes", record(enum(*CAPABILITY_KEYS), enum(*BUILDER_MODES))),
    ("sqlAgentTemplate", optional(boolean)),
])  # fmt: skip
