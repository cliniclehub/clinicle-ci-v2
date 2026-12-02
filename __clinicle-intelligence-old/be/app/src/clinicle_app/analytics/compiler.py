"""analytics/compiler.ts: a validated plan to one parameterized SELECT (`compilePlan`), parameter for parameter.

Parameters are bound in the order Node binds them (`p0`, `p1`, ...: a rate's parts are bound again when a ranking
orders by the rate itself), and a comparison binds `Number(value)`, NaN included (JSON prints it null). A plan the
catalog does not approve raises `PlanRefused` with Node's PlatformError status and message.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Final

from ..core.jscase import to_upper
from ..core.jscompat import UNDEFINED, js_number, js_to_string
from ..core.jsvalues import js_to_number
from .catalog import column_of, metric_of, object_of
from .dates import add_days, explicit_days, preset_days, time_window
from .jsonish import Json, items

TIE_MARGIN: Final = 10


class PlanRefused(Exception):
    """compiler.ts throws a PlatformError (status 400) for a plan it cannot compile."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status, self.message = status, message


def _quote(name: str) -> str:
    return "[" + name.replace("]", "]]") + "]"


def series_bucket(series: str, time: str) -> str:
    if series == "day":
        return f"CAST({time} AS DATE)"
    if series == "week":
        return f"DATEADD(day, -(DATEDIFF(day, 0, {time}) % 7), CAST({time} AS DATE))"
    return f"DATEFROMPARTS(YEAR({time}), MONTH({time}), 1)"


class _Binder:
    def __init__(self) -> None:
        self.parameters: dict[str, object] = {}

    def __call__(self, value: object) -> str:
        name = f"p{len(self.parameters)}"
        self.parameters[name] = value
        return f"@{name}"


def _first(values: Sequence[object]) -> object:
    return values[0] if values else UNDEFINED


_COMPARE: Final = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}


def _condition(column: Callable[[str], str], bind: _Binder) -> Callable[[Json], str]:
    def condition(one: Json) -> str:
        target = column(one["column"])
        op = one["op"]
        values = one["values"]
        if op == "is_null":
            return f"{target} IS NULL"
        if op == "not_null":
            return f"{target} IS NOT NULL"
        if op in _COMPARE:
            return f"{target} {_COMPARE[op]} {bind(js_to_number(_first(values)))}"
        if op == "in" or len(values) > 1:
            return f"{target} {'NOT IN' if op == 'neq' else 'IN'} ({', '.join(bind(value) for value in values)})"
        return f"{target} {'<>' if op == 'neq' else '='} {bind(_first(values))}"

    return condition


def _min(*numbers: object) -> str:
    """`Math.min(...)` of numbers, as a template literal prints it."""
    values = [float(js_to_number(number)) for number in numbers]
    if any(value != value for value in values):
        return "NaN"
    return js_number(min(values))


def _top(plan: Json, ranked: Json, cap: int, max_rows: object) -> str:
    limit = plan.get("limit")
    first = ranked["limit"] + TIE_MARGIN if ranked else (limit if limit is not None else cap)
    return _min(first, cap, max_rows)


def _window_and_days(plan: Json, now: float, zone: str) -> object:
    time = plan["time"]
    if "preset" in time:
        return preset_days(time["preset"], now, zone)
    return explicit_days(time["from"], time["to"])


def _compile_transition(plan: Json, catalog: Json, metric: Json, now: float, max_rows: object) -> dict[str, object]:
    obj = object_of(catalog["definition"], metric["object"])
    rule = metric.get("transition")
    if not rule:
        raise PlanRefused(f"{metric['name']} has no transition rule.")
    time_column = obj.get("time")
    if not time_column:
        raise PlanRefused(f"{metric['name']} has no approved time column.")
    bind = _Binder()

    def approved(name: str) -> str:
        column = column_of(obj, name)
        if column is None:
            raise PlanRefused(f"{js_to_string(name)} is not an approved column of {obj['name']}.")
        return column["name"]

    condition = _condition(lambda name: f"t.{_quote(approved(name))}", bind)
    entity = approved(rule["entity"])
    state = approved(rule["state"])
    order = approved(rule["orderBy"])
    ties = [approved(name) for name in items(rule.get("tieBreakers"))]

    days = _window_and_days(plan, now, time_column["timezone"])
    window = time_window(days, time_column) if days else None  # type: ignore[arg-type]
    reach = time_window((add_days(days[0], -rule["lookbackDays"]), days[1]), time_column) if days else None  # type: ignore[index]

    planned: dict[str, list[object]] = {}
    for one in plan["filters"]:
        if "valueId" in one:
            value = next(entry for entry in catalog["definition"]["values"] if entry["id"] == one["valueId"])
            name = approved(value["column"])
            planned[name] = [*planned.get(approved(value["column"]), []), value["canonical"]]
        else:
            name = approved(one["column"])
            planned[name] = [*planned.get(approved(one["column"]), []), *one["values"]]
    group = approved(plan["groupBy"]) if plan.get("groupBy") else None
    fixed = [entity, state, order, *ties]
    grouped: list[str] = [group] if group else []
    carried = [name for name in dict.fromkeys([*planned, *grouped]) if name not in fixed]
    carry = {name: f"c{index}" for index, name in enumerate(carried)}

    def outer(name: str) -> str:
        if name == entity:
            return "s.entity"
        if name == state:
            return "s.state_now"
        if name == order:
            return "s.moved_at"
        return f"s.{carry.get(name) or _quote(name)}"

    events = [
        f"t.{_quote(entity)}",
        f"t.{_quote(order)}",
        f"t.{_quote(state)}",
        *(f"t.{_quote(name)}" for name in ties),
        *(f"t.{_quote(name)}" for name in carried),
    ]
    event_where = [condition(one) for one in items(metric.get("filters"))]
    if reach:
        event_where.extend([f"t.{_quote(order)} >= {bind(reach['from'])}", f"t.{_quote(order)} < {bind(reach['to'])}"])
    source = ".".join(_quote(part) for part in obj["name"].split("."))
    distinct = " DISTINCT" if rule.get("duplicates") == "collapse" else ""
    filtered = f" WHERE {' AND '.join(event_where)}" if event_where else ""
    e = f"(SELECT{distinct} {', '.join(events)} FROM {source} AS t{filtered}) AS e"
    tied = "".join(f", e.{_quote(name)}" for name in ties)
    sequence = f"PARTITION BY e.{_quote(entity)} ORDER BY e.{_quote(order)}{tied}, e.{_quote(state)}"
    within = rule.get("withinSeconds")
    # Identifiers come from the approved catalog, quoted; every value is a bound parameter (compiler.ts).
    s = (
        f"(SELECT e.{_quote(entity)} AS entity, e.{_quote(order)} AS moved_at, "  # noqa: S608
        f"e.{_quote(state)} AS state_now, "
        f"LAG(e.{_quote(state)}) OVER ({sequence}) AS state_before"
        f"{f', LAG(e.{_quote(order)}) OVER ({sequence}) AS moved_before' if within else ''}"
        f"{''.join(f', e.{_quote(name)} AS {carry[name]}' for name in carried)} FROM {e}) AS s"
    )

    def in_list(column: str, values: Sequence[object]) -> str:
        if len(values) > 1:
            return f"{column} IN ({', '.join(bind(value) for value in values)})"
        return f"{column} = {bind(_first(values))}"

    arrives = in_list("s.state_now", rule["to"])
    before = in_list("s.state_before", rule["from"])
    moved_parts = [
        arrives,
        f"({before} OR s.state_before IS NULL)" if rule.get("missingPrevious") == "count" else before,
    ]
    if within:
        moved_parts.append(f"DATEDIFF(second, s.moved_before, s.moved_at) <= {bind(within)}")
    moved = " AND ".join(moved_parts)
    scope = [f"s.moved_at >= {bind(window['from'])}", f"s.moved_at < {bind(window['to'])}"] if window else []
    labels: list[str] = []
    conditions: list[dict[str, object]] = []
    for name, values in planned.items():
        scope.append(in_list(outer(name), values))
        labels.append(
            f"{name} {'is one of' if len(values) > 1 else 'is'} {', '.join(js_to_string(value) for value in values)}"
        )
        conditions.append({"column": name, "values": values})
    measure = f"{'COUNT_BIG(DISTINCT s.entity)' if rule.get('count') == 'entities' else 'COUNT_BIG(*)'} AS value"
    source_from = f"FROM {s} WHERE {' AND '.join([moved, *scope])}"
    direction = "ASC" if plan.get("order") == "asc" else "DESC"
    ranked = {"limit": plan["limit"]} if plan.get("order") and plan.get("limit") else None
    shape = "value"
    if group:
        tail = f", {outer(group)}" if ranked else ""
        sql = (
            f"SELECT TOP ({_top(plan, ranked, 50, max_rows)}) {outer(group)} AS group_value, {measure} {source_from} "
            f"GROUP BY {outer(group)} ORDER BY value {direction}{tail}"
        )
        shape = "breakdown"
    elif plan.get("series"):
        bucket = series_bucket(plan["series"], "s.moved_at")
        if plan.get("order"):
            sql = (
                f"SELECT TOP ({_top(plan, ranked, 400, max_rows)}) {bucket} AS period, {measure} {source_from} "
                f"GROUP BY {bucket} ORDER BY value {direction}, period"
            )
        else:
            sql = (
                f"SELECT TOP ({_min(400, max_rows)}) {bucket} AS period, {measure} {source_from} "
                f"GROUP BY {bucket} ORDER BY period"
            )
        shape = "series"
    else:
        if rule.get("count") == "entities":
            counted = f"COUNT_BIG(DISTINCT CASE WHEN {moved} THEN s.entity END)"
        else:
            counted = f"COALESCE(SUM(CASE WHEN {moved} THEN 1 ELSE 0 END), 0)"
        arrived = in_list("s.state_now", rule["to"])
        unknown = f"COALESCE(SUM(CASE WHEN {arrived} AND s.state_before IS NULL THEN 1 ELSE 0 END), 0)"
        scoped = f" WHERE {' AND '.join(scope)}" if scope else ""
        sql = f"SELECT {counted} AS value, {unknown} AS unknown_before FROM {s}{scoped}"  # noqa: S608
    compiled: dict[str, object] = {
        "sql": sql,
        "parameters": bind.parameters,
        "shape": shape,
        "metric": metric,
        "window": window,
        "labels": labels,
        "conditions": conditions,
    }
    if ranked and shape != "value":
        compiled["ranked"] = ranked
    return compiled


def compile_plan(plan: Json, catalog: Json, now: float, max_rows: object = 200) -> dict[str, object]:
    """compiler.ts `compilePlan`."""
    definition = catalog["definition"]
    metric = metric_of(definition, plan["metric"])
    if metric is None:
        raise PlanRefused(f"{js_to_string(plan['metric'])} is not an approved metric.")
    if metric["aggregation"] == "transition_count":
        return _compile_transition(plan, catalog, metric, now, max_rows)
    obj = object_of(definition, metric["object"])
    bind = _Binder()

    def column(name: str) -> str:
        approved = column_of(obj, name)
        if approved is None:
            raise PlanRefused(f"{js_to_string(name)} is not an approved column of {obj['name']}.")
        return f"t.{_quote(approved['name'])}"

    condition = _condition(column, bind)
    where: list[str] = []
    labels: list[str] = []
    conditions: list[dict[str, object]] = []
    planned: dict[str, list[object]] = {}
    for one in plan["filters"]:
        if "valueId" in one:
            value = next(entry for entry in definition["values"] if entry["id"] == one["valueId"])
            planned[value["column"]] = [*planned.get(value["column"], []), value["canonical"]]
        else:
            planned[one["column"]] = [*planned.get(one["column"], []), *one["values"]]
    for name, values in planned.items():
        where.append(condition({"column": name, "op": "in" if len(values) > 1 else "eq", "values": values}))
        label = column_of(obj, name)["name"]  # pyright: ignore[reportOptionalSubscript]
        labels.append(
            f"{label} {'is one of' if len(values) > 1 else 'is'} {', '.join(js_to_string(value) for value in values)}"
        )
        conditions.append({"column": label, "values": values})

    window: dict[str, object] | None = None
    time_column = obj.get("time")
    days = _window_and_days(plan, now, time_column["timezone"] if time_column else "UTC")
    if days:
        if not time_column:
            raise PlanRefused(f"{metric['name']} has no approved time column.")
        window = time_window(days, time_column)  # type: ignore[arg-type]
        time = column(time_column["column"])
        where.extend([f"{time} >= {bind(window['from'])}", f"{time} < {bind(window['to'])}"])

    def part_of(part: Json) -> str:
        when = " AND ".join(condition(one) for one in part["filters"]) if part.get("filters") else None
        if part["aggregation"] == "count":
            return f"SUM(CASE WHEN {when} THEN 1 ELSE 0 END)" if when else "COUNT_BIG(*)"
        target = column(part.get("column", UNDEFINED))
        if part["aggregation"] == "count_distinct":
            return f"COUNT_BIG(DISTINCT {f'CASE WHEN {when} THEN {target} END' if when else target})"
        return f"SUM({f'CASE WHEN {when} THEN {target} END' if when else target})"

    rank_by = "value"
    if metric["aggregation"] == "ratio":
        numerator = metric_of(definition, metric["numerator"])
        denominator = metric_of(definition, metric["denominator"])
        measures = f"{part_of(numerator)} AS numerator, {part_of(denominator)} AS denominator"
        rank_by = (
            f"CAST({part_of(numerator)} AS FLOAT) / NULLIF({part_of(denominator)}, 0)"
            if plan.get("order")
            else "denominator"
        )
        shape = "ratio"
    else:
        for one in items(metric.get("filters")):
            where.append(condition(one))
        raw = column(metric["column"]) if metric.get("column") else ""
        target = f"COALESCE({raw}, 0)" if metric.get("nullHandling") == "zero" and raw else raw
        aggregation = metric["aggregation"]
        if aggregation == "count":
            measure = "COUNT_BIG(*)"
        elif aggregation == "count_distinct":
            measure = f"COUNT_BIG(DISTINCT {raw})"
        elif aggregation == "avg":
            measure = f"AVG(CAST({target} AS FLOAT))"
        else:
            measure = f"{to_upper(aggregation)}({target})"
        measures = f"{measure} AS value"
        shape = "value"

    named = ".".join(_quote(part) for part in obj["name"].split("."))
    source = f"FROM {named} AS t{f' WHERE {" AND ".join(where)}' if where else ''}"
    direction = "ASC" if plan.get("order") == "asc" else "DESC"
    ranked = {"limit": plan["limit"]} if plan.get("order") and plan.get("limit") else None
    if plan.get("groupBy"):
        group = column(plan["groupBy"])
        tail = f", {group}" if ranked else ""
        sql = (
            f"SELECT TOP ({_top(plan, ranked, 50, max_rows)}) {group} AS group_value, {measures} {source} "
            f"GROUP BY {group} "
            f"ORDER BY {rank_by} {direction}{tail}"
        )
        shape = "breakdown"
    elif plan.get("series"):
        if not time_column:
            raise PlanRefused(f"{metric['name']} has no approved time column.")
        bucket = series_bucket(plan["series"], column(time_column["column"]))
        if plan.get("order"):
            sql = (
                f"SELECT TOP ({_top(plan, ranked, 400, max_rows)}) {bucket} AS period, {measures} {source} "
                f"GROUP BY {bucket} "
                f"ORDER BY {rank_by} {direction}, period"
            )
        else:
            sql = (
                f"SELECT TOP ({_min(400, max_rows)}) {bucket} AS period, {measures} {source} "
                f"GROUP BY {bucket} ORDER BY period"
            )
        shape = "series"
    else:
        sql = f"SELECT {measures} {source}"
    compiled: dict[str, object] = {
        "sql": sql,
        "parameters": bind.parameters,
        "shape": shape,
        "metric": metric,
        "window": window,
        "labels": labels,
        "conditions": conditions,
    }
    if ranked and shape not in ("value", "ratio"):
        compiled["ranked"] = ranked
    return compiled
