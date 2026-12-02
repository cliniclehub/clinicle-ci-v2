"""The usage report's groups, totals and CSV: ports of summarizeUsage, triggerKey, triggerLabel and usageCsv in
be/ai/server/usage-ledger.ts, and personOf in usage-attribution.ts.

A row read from the ledger may hold anything JSON can in the fields isUsageRow does not check; each value is read as
JavaScript reads it (truthiness, `??`, template strings, String()), and where the Node handler throws a TypeError
on such a row, so does this, with V8's message.
"""

from __future__ import annotations

import functools
import math
from collections.abc import Mapping, Sequence
from typing import Final, NamedTuple, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_lower, js_number, js_slice, js_to_string, js_truthy, utf16_key
from ..records.common import csv_cell
from ..records.files import Row
from ..records.views import PRIVATE_ROUTINE, JsTypeError
from .prices import PriceList, billable_for

_SAFE: Final = 2**53 - 1
USAGE_GROUPINGS: Final = ("bot", "model", "user", "day", "engine", "routine", "department")
GROUP_BY_ERROR: Final = f"groupBy must be one of {', '.join(USAGE_GROUPINGS)}"


def _coalesce(*values: object) -> object:
    """`a ?? b ?? c`."""
    for value in values[:-1]:
        if value is not None and value is not UNDEFINED:
            return value
    return values[-1]


def _lower(value: object, expression: str) -> str:
    """`(expression).toLowerCase()`: only a string has it."""
    if not isinstance(value, str):
        raise JsTypeError(f"{expression}.toLowerCase is not a function")
    return js_lower(value)


def person_of(trigger: Row) -> object:
    """usage-attribution.ts personOf: the person a row was spent for, if any."""
    return trigger.get("email", UNDEFINED)


def trigger_key(trigger: Row) -> str:
    kind = trigger.get("kind")
    if kind == "user":
        who = _coalesce(trigger.get("email", UNDEFINED), trigger.get("label", UNDEFINED), "")
        return f"user:{_lower(who, '(trigger.email ?? trigger.label ?? "")') or 'unknown'}"
    if kind == "owner":
        return "owner"
    if kind == "routine":
        named = _coalesce(trigger.get("routineId", UNDEFINED), trigger.get("label", UNDEFINED), "unknown")
        return f"routine:{js_to_string(named)}"
    if kind == "helper":
        return "helper"
    return "bot"


def trigger_label(trigger: Row) -> object:
    kind = trigger.get("kind")
    if kind == "user":
        return _coalesce(trigger.get("email", UNDEFINED), trigger.get("label", UNDEFINED), "Signed-in user")
    if kind == "owner":
        return "This computer"
    if kind == "routine":
        if trigger.get("routineId", UNDEFINED) == PRIVATE_ROUTINE["routineId"]:
            return PRIVATE_ROUTINE["label"]
        label = _coalesce(trigger.get("label", UNDEFINED), trigger.get("routineId", UNDEFINED), "unknown")
        return f"Routine: {js_to_string(label)}"
    if kind == "helper":
        return "Helper model"
    return "Bot to bot"


def _group_of(row: Row, group_by: str) -> tuple[str, object]:
    trigger = cast(Row, row["trigger"])
    if group_by == "bot":
        name = row.get("botName", UNDEFINED)
        return f"bot:{row['botId']}", name if js_truthy(name) else row["botId"]
    if group_by == "model":
        return f"model:{js_to_string(row.get('driverKind', UNDEFINED))}/{row['model']}", row["model"]
    if group_by == "user":
        # A routine's or a teammate's work for a known person counts as theirs.
        email = person_of(trigger)
        if js_truthy(email):
            return f"user:{_lower(email, 'email')}", email
        return trigger_key(trigger), trigger_label(trigger)
    if group_by == "day":
        day = js_slice(cast(str, row["at"]), 0, 10)
        return f"day:{day}", day
    if group_by == "routine":
        if trigger.get("kind") == "routine":
            label = _coalesce(trigger.get("label", UNDEFINED), trigger.get("routineId", UNDEFINED), "unknown")
            return trigger_key(trigger), label
        return "manual", "Not from a routine"
    if group_by == "department":
        section = _coalesce(row.get("section", UNDEFINED), "")
        return f"department:{js_to_string(section)}", section
    driver = row.get("driverKind", UNDEFINED)
    return f"engine:{js_to_string(driver)}", driver


def _empty(key: str, label: object) -> Row:
    return {
        "key": key, "label": label, "turns": 0, "input": 0, "output": 0, "cachedInput": 0, "costUsd": None,
        "estimatedUsd": None, "unpriced": 0, "billableUsd": None,
    }  # fmt: skip


def clean(value: object) -> float:
    """usage-ledger.ts clean: a finite number, truncated, at least 0."""
    if type(value) is int and -_SAFE <= value <= _SAFE:
        return float(value) if value > 0 else 0.0
    if type(value) is float:
        return float(math.trunc(value)) if 0 < value < math.inf else 0.0
    if not is_js_number(value) or not math.isfinite(cast(float, value)):
        return 0.0
    return float(max(0, math.trunc(cast(float, value))))


def finite_or_null(value: object) -> object:
    """A finite amount of at least 0, as the row holds it, or None."""
    if type(value) is int and -_SAFE <= value <= _SAFE:
        return value if value >= 0 else None
    if type(value) is float:
        return value if 0 <= value < math.inf else None
    if is_js_number(value) and math.isfinite(cast(float, value)) and cast(float, value) >= 0:
        return value
    return None


def cost_source_of(row: Row) -> str | None:
    if finite_or_null(row.get("costUsd", UNDEFINED)) is None:
        return None
    return "estimated" if row.get("costSource", UNDEFINED) == "estimated" else "reported"


def _plus(total: object, amount: float) -> float:
    """`(total ?? 0) + amount`, as doubles."""
    return (0.0 if total is None else cast(float, total)) + amount


class _Amounts(NamedTuple):
    """What one row adds to a group: its tokens, its cost (None when it has none), and what is billed for it."""

    tokens_in: float
    tokens_out: float
    cached: float
    cost: float | None
    estimated: bool
    billable: float | None


def _amounts(row: Row, prices: PriceList | None) -> _Amounts:
    cost = finite_or_null(row.get("costUsd", UNDEFINED))
    return _Amounts(
        clean(row["input"]),
        clean(row["output"]),
        clean(row.get("cachedInput", UNDEFINED)),
        None if cost is None else float(cast(float, cost)),
        cost is not None and row.get("costSource", UNDEFINED) == "estimated",
        billable_for(row, prices) if prices is not None else None,
    )


def _add(group: Row, amounts: _Amounts) -> None:
    group["turns"] = cast(int, group["turns"]) + 1
    group["input"] = cast(float, group["input"]) + amounts.tokens_in
    group["output"] = cast(float, group["output"]) + amounts.tokens_out
    group["cachedInput"] = cast(float, group["cachedInput"]) + amounts.cached
    if amounts.cost is None:
        group["unpriced"] = cast(int, group["unpriced"]) + 1
    else:
        group["costUsd"] = _plus(group["costUsd"], amounts.cost)
        if amounts.estimated:
            group["estimatedUsd"] = _plus(group["estimatedUsd"], amounts.cost)
    if amounts.billable is not None:
        group["billableUsd"] = _plus(group["billableUsd"], amounts.billable)


def _by_cost(a: Row, b: Row) -> int:
    """`costB - costA || tokensB - tokensA`, with no cost below every cost; a NaN compares equal, as in Array.sort."""
    cost_a = -math.inf if a["costUsd"] is None else cast(float, a["costUsd"])
    cost_b = -math.inf if b["costUsd"] is None else cast(float, b["costUsd"])
    order = cost_b - cost_a
    if order == 0 or math.isnan(order):
        tokens_a = cast(float, a["input"]) + cast(float, a["output"])
        tokens_b = cast(float, b["input"]) + cast(float, b["output"])
        order = tokens_b - tokens_a
    if math.isnan(order) or order == 0:
        return 0
    return 1 if order > 0 else -1


def summarize_usage(rows: Sequence[Row], group_by: str, prices: PriceList | None = None) -> dict[str, object]:
    """usage-ledger.ts summarizeUsage: one group per key in first-seen order, then sorted, and the total."""
    groups: dict[str, Row] = {}
    total = _empty("total", "total")
    for row in rows:
        key, label = _group_of(row, group_by)
        group = groups.get(key)
        if group is None:
            group = _empty(key, label)
            groups[key] = group
        amounts = _amounts(row, prices)
        _add(group, amounts)
        _add(total, amounts)
    ordered = list(groups.values())
    if group_by == "day":
        # localeCompare. A day key is "day:" and the first ten characters of an ISO time, whose characters (digits,
        # "-", "+", "T", ":") sort in the same order by ICU's root collation and by code unit wherever two keys differ.
        ordered.sort(key=lambda group: utf16_key(cast(str, group["key"])))
    else:
        ordered.sort(key=functools.cmp_to_key(_by_cost))  # both sorts are stable
    return {"groups": ordered, "total": total}


def _cell(value: object) -> str:
    """csvCell(value): null is empty; anything else as String() prints it (undefined prints "undefined")."""
    if type(value) is str:
        return csv_cell(value)
    if (type(value) is float or type(value) is int) and value >= 0:
        return js_number(value)
    return "" if value is None else csv_cell(js_to_string(value))


def usage_csv(rows: Sequence[Row], prices: Mapping[str, object] | None = None) -> str:
    header = [
        "time", "bot", "model", "engine", "triggered_by", "input_tokens", "output_tokens", "cached_input_tokens",
        "cost_usd", "cost_source", *(["billable_usd"] if prices is not None else []), "thread", "department", "person",
    ]  # fmt: skip
    lines = [",".join(header)]
    for row in rows:
        trigger = cast(Row, row["trigger"])
        name = row.get("botName", UNDEFINED)
        cost = finite_or_null(row.get("costUsd", UNDEFINED))
        cells: list[object] = [
            row["at"],
            name if js_truthy(name) else row["botId"],
            row["model"],
            row.get("driverKind", UNDEFINED),
            trigger_label(trigger),
            clean(row["input"]),
            clean(row["output"]),
            clean(row.get("cachedInput", UNDEFINED)),
            cost,
            None if cost is None else "estimated" if row.get("costSource", UNDEFINED) == "estimated" else "reported",
        ]
        if prices is not None:
            cells.append(billable_for(row, prices))
        cells += [
            row.get("threadId", UNDEFINED),
            _coalesce(row.get("section", UNDEFINED), ""),
            _coalesce(person_of(trigger), ""),
        ]
        lines.append(",".join([_cell(value) for value in cells]))
    return "\n".join(lines) + "\n"
