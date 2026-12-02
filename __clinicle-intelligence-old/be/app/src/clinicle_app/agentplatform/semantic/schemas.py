"""The zod schemas of the ported semantic modules: schemas.ts `audienceSchema`, `metricFilterSchema`,
`transitionRuleSchema` and `semanticMetricSchema`, roles.ts `rolesInput`, clarifications.ts `answerSchema` and
registry.ts's four definitions, on analytics/zod.py."""

from __future__ import annotations

import re
from typing import Final, cast

from ...analytics import zod
from ...core.jscase import to_lower
from ...core.jscompat import js_truthy
from ...core.jsregex import js_regex
from ..principal import OWNER_ENTRY
from ..values import Json, prop

# zod 4.6.7's `z.string().email()` (core/regexes.js `email`); ASCII, `$` only at the end.
_EMAIL: Final = re.compile(
    r"(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}"
)
FILTER_OPS: Final = ("eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null")
AGGREGATIONS: Final = ("count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count")
_NO_VALUE: Final = ("is_null", "not_null")
_COMPARES: Final = ("gt", "gte", "lt", "lte")
_NUMBER: Final = js_regex(r"^-?\d+(?:\.\d+)?$", "u")


def _text(maximum: int, minimum: int = 0, *, trimmed: bool = False) -> zod.Schema:
    checks: list[zod.Check] = [zod.Trim()] if trimmed else []
    if minimum:
        checks.append(zod.MinLength(minimum))
    return zod.String([*checks, zod.MaxLength(maximum)])


def _matching(source: str) -> zod.Schema:
    return zod.String([zod.Regex(js_regex(source, "u"), f"/{source}/u")])


def _list(element: zod.Schema, maximum: int, minimum: int = 0) -> zod.Schema:
    checks: list[zod.Check] = [zod.MinLength(minimum)] if minimum else []
    return zod.Array(element, [*checks, zod.MaxLength(maximum)])


def _unique(schema: zod.Schema) -> zod.Schema:
    return zod.Transform(schema, lambda items: list(dict.fromkeys(cast(list[str], items))))


def _opt(schema: zod.Schema) -> zod.Schema:
    return zod.Optional(schema)


_PERSON: Final = zod.String([
    zod.Trim(), zod.Overwrite(to_lower), zod.MaxLength(254),
    zod.Refine(lambda value: value == OWNER_ENTRY or _EMAIL.fullmatch(value) is not None, "Use an email address."),
])  # fmt: skip
AUDIENCE: Final = zod.Object(
    {
        "everyone": zod.Boolean(),
        "teams": _unique(_list(_matching(r"^[\w-]{1,80}$"), 32)),
        "people": _unique(_list(_PERSON, 500)),
    },
    strict=True,
)
ROLES_INPUT: Final = zod.Object(
    {"stewards": AUDIENCE, "approvers": AUDIENCE, "fourEyes": zod.Default(zod.Boolean(), lambda: False)}, strict=True
)

_SQL_NAME: Final = _text(256, 1, trimmed=True)


def _takes_no_value(rule: Json) -> bool:
    return rule["op"] not in _NO_VALUE or not rule["values"]


def _has_values(rule: Json) -> bool:
    return rule["op"] in _NO_VALUE or bool(rule["values"])


def _compares_one_number(rule: Json) -> bool:
    values = rule["values"]
    return rule["op"] not in _COMPARES or (len(values) == 1 and _NUMBER.search(values[0]) is not None)


METRIC_FILTER: Final = zod.Object(
    {
        "column": _SQL_NAME,
        "op": zod.Enum(FILTER_OPS),
        "values": zod.Default(_list(_text(200), 50), lambda: []),
    },
    strict=True,
    checks=[
        zod.Refine(_takes_no_value, "This condition takes no value.", ["values"]),
        zod.Refine(_has_values, "Give at least one value.", ["values"]),
        zod.Refine(_compares_one_number, "A comparison takes one number.", ["values"]),
    ],
)
_STATES: Final = _unique(_list(_text(200, 1), 20, 1))


def _states_apart(rule: Json) -> bool:
    return not any(value in rule["to"] for value in rule["from"])


TRANSITION_RULE: Final = zod.Object(
    {
        "entity": _SQL_NAME, "state": _SQL_NAME, "from": _STATES, "to": _STATES, "orderBy": _SQL_NAME,
        "tieBreakers": _opt(_list(_SQL_NAME, 4)),
        "count": zod.Default(zod.Enum(("transitions", "entities")), lambda: "transitions"),
        "duplicates": zod.Default(zod.Enum(("collapse", "keep")), lambda: "collapse"),
        "missingPrevious": zod.Default(zod.Enum(("exclude", "count")), lambda: "exclude"),
        "lookbackDays": zod.Default(zod.Number([zod.SafeInt(), zod.Between(0, True), zod.Between(3660, False)]),
                                    lambda: 30),
        "withinSeconds": _opt(zod.Number([zod.SafeInt(), zod.Between(1, True), zod.Between(366 * 86_400, False)])),
    },
    strict=True,
    checks=[zod.Refine(_states_apart, "A state cannot be both before and after the transition.")],
)  # fmt: skip

_NAME: Final = _SQL_NAME
_SYNONYMS: Final = _opt(_list(_text(100, 1, trimmed=True), 30))
ANSWER: Final = zod.Object(
    {
        "kind": zod.Enum(("definition", "option", "unknown", "ask_owner", "skip")),
        "text": _opt(_text(4000, trimmed=True)),
        "optionId": _opt(_text(256)),
        "values": _opt(zod.Record(_text(200), _text(200))),
        "metric": _opt(zod.Object(
            {
                "id": _opt(_matching(r"^[a-z][a-z0-9_]{0,63}$")),
                "name": _opt(_text(100, 1, trimmed=True)),
                "object": _opt(_NAME),
                "aggregation": _opt(zod.Enum(AGGREGATIONS)),
                "column": _opt(_NAME),
                "filters": _opt(_list(METRIC_FILTER, 10)),
                "numerator": _opt(_text(64)),
                "denominator": _opt(_text(64)),
                "synonyms": _SYNONYMS,
                "transition": _opt(TRANSITION_RULE),
                "unit": _opt(_text(40, trimmed=True)),
                "nullHandling": _opt(zod.Enum(("ignore", "zero"))),
            },
            strict=True,
        )),
        "object": _opt(_NAME),
        "concept": _opt(zod.Object(
            {
                "name": _opt(_text(100, 1, trimmed=True)),
                "description": _opt(_text(1000, trimmed=True)),
                "synonyms": _SYNONYMS,
            },
            strict=True,
        )),
        "missingSource": _opt(_text(500, 1, trimmed=True)),
        "time": _opt(zod.Object(
            {"column": _NAME, "storedAs": zod.Enum(("utc", "local")), "timezone": _text(64, 1)}, strict=True
        )),
        "idempotencyKey": _opt(_matching(r"^[\w.:-]{1,120}$")),
    },
    strict=True,
)  # fmt: skip


def _words() -> zod.Schema:
    return zod.Default(_list(_text(100, 1, trimmed=True), 30), lambda: [])


_SEMANTIC_ID: Final = zod.String([
    zod.Regex(js_regex(r"^[a-z][a-z0-9_]{0,63}$", "u"), "/^[a-z][a-z0-9_]{0,63}$/u",
              "Use lowercase letters, digits and underscores."),
])  # fmt: skip
_REF: Final = _matching(r"^[\w-]{1,80}$")
SEMANTIC_METRIC: Final = zod.Object(
    {
        "id": _SEMANTIC_ID, "name": _text(100, 1, trimmed=True),
        "description": zod.Default(_text(1000, trimmed=True), lambda: ""), "object": _SQL_NAME,
        "aggregation": zod.Enum(AGGREGATIONS), "column": _opt(_SQL_NAME),
        "filters": _opt(_list(METRIC_FILTER, 10)),
        "numerator": _opt(_SEMANTIC_ID), "denominator": _opt(_SEMANTIC_ID), "synonyms": _opt(_words()),
        "transition": _opt(TRANSITION_RULE), "unit": _opt(_text(40, trimmed=True)),
        "nullHandling": _opt(zod.Enum(("ignore", "zero"))),
        "governed": _opt(zod.Object(
            {"definitionId": _REF, "version": zod.Number([zod.SafeInt(), zod.Between(0, True, inclusive=False)])},
            strict=True,
        )),
    },
    strict=True,
)  # fmt: skip

# semantic/registry.ts's own schemas: `words` there also drops repeats.
_SYNONYM_SET: Final = _unique(_words())
_KEY: Final = _SEMANTIC_ID
_TIME_BASIS_SHAPE: Final = zod.Object(
    {"column": _SQL_NAME, "storedAs": zod.Enum(("utc", "local")), "timezone": _text(64, 1)}, strict=True
)
CONCEPT: Final = zod.Object(
    {
        "key": _KEY, "name": _text(100, 1, trimmed=True),
        "description": zod.Default(_text(1000, trimmed=True), lambda: ""), "synonyms": _SYNONYM_SET,
        "nature": zod.Default(zod.Enum(("metric", "value", "dimension", "entity", "term")), lambda: "term"),
    },
    strict=True,
)  # fmt: skip
_ROLES: Final = ("measure", "dimension", "time", "entity_key", "state", "code_value")


def _time_only_on_time(mapping: Json) -> bool:
    return not js_truthy(prop(mapping, "time")) or mapping["role"] == "time"


def _column_or_missing(mapping: Json) -> bool:
    return js_truthy(prop(mapping, "column")) != js_truthy(prop(mapping, "missing"))


def _code_has_value(mapping: Json) -> bool:
    return not js_truthy(prop(mapping, "value")) or mapping["role"] == "code_value"


MAPPING: Final = zod.Object(
    {
        "conceptKey": _KEY, "connectorId": _REF, "object": _SQL_NAME, "column": _opt(_SQL_NAME),
        "value": _opt(zod.Object(
            {"stored": _text(200, 1), "label": _text(200, 1, trimmed=True), "aliases": _SYNONYM_SET}, strict=True
        )),
        "role": zod.Enum(_ROLES), "missing": _opt(_text(500, 1, trimmed=True)),
        "time": _opt(zod.Object({"storedAs": zod.Enum(("utc", "local")), "timezone": _text(64, 1)}, strict=True)),
    },
    strict=True,
    checks=[
        zod.Refine(_time_only_on_time, "Only the time column says how time is stored."),
        zod.Refine(_column_or_missing, "Name the column, or say why no source holds this."),
        zod.Refine(_code_has_value, "Only a stored code has a value and a label."),
    ],
)  # fmt: skip
METRIC: Final = zod.Object(
    {
        "conceptKey": _KEY, "connectorId": _REF, "metric": SEMANTIC_METRIC, "time": _opt(_TIME_BASIS_SHAPE),
        "currency": _opt(_text(8, trimmed=True)), "grain": _opt(_text(200, trimmed=True)),
        "notes": _opt(_text(1000, trimmed=True)),
    },
    strict=True,
)  # fmt: skip
_SIDE: Final = zod.Object({"object": _SQL_NAME, "columns": _list(_SQL_NAME, 4, 1)}, strict=True)


def _sides_match(relationship: Json) -> bool:
    return len(relationship["from"]["columns"]) == len(relationship["to"]["columns"])


RELATIONSHIP: Final = zod.Object(
    {
        "connectorId": _REF, "from": _SIDE, "to": _SIDE,
        "cardinality": zod.Enum(("one_to_one", "many_to_one", "one_to_many", "many_to_many")),
        "description": zod.Default(_text(500, trimmed=True), lambda: ""),
    },
    strict=True,
    checks=[zod.Refine(_sides_match, "Both sides of a relationship name the same number of columns.")],
)  # fmt: skip


def problems(payload: zod.Payload) -> list[Json]:
    """`error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message }))`."""
    return [
        {"path": ".".join(str(part) for part in issue.path), "message": issue.message()}
        for issue in payload.issues[:10]
    ]
