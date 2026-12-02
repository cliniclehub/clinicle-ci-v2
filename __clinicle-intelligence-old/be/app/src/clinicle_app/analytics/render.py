"""answers.ts `render`: an answer's words and numbers from a compiled plan and its rows. No model, nothing recorded.

Cells are what the SQL driver gave as JSON (numbers, strings, booleans, null); `Number(cell)` and `String(cell)` are
JavaScript's (core.jsvalues.js_to_number, core.jscompat.js_to_string), and a label is cut at 100 UTF-16 units.
"""

from __future__ import annotations

import math
from typing import Any, Final

from ..core.jscompat import UNDEFINED, js_number, js_slice, js_to_string, js_truthy
from ..core.jsregex import js_regex
from ..core.jsvalues import js_to_number
from .catalog import column_of, metric_of, object_of
from .language import label_in, language_of, messages
from .numbers import format_number, format_percent

Json = Any

_MIDNIGHT: Final = js_regex("^\\d{4}-\\d{2}-\\d{2}T00:00:00(?:\\.0+)?Z?$", "u")


def cell_label(value: object) -> str:
    """A date a driver returned as an ISO timestamp at midnight reads as the date alone."""
    if isinstance(value, str) and _MIDNIGHT.search(value):
        return value[:10]
    return js_slice(js_to_string(value), 0, 100)


def _number(value: object) -> float:
    """`Number(value ?? 0)`."""
    return 0.0 if value is None or value is UNDEFINED else js_to_number(value)


def _truthy_number(value: float) -> bool:
    return value != 0 and not math.isnan(value)


def _at(row: Json, index: int) -> object:
    return row[index] if 0 <= index < len(row) else UNDEFINED


def _same(a: float | None, b: float | None) -> bool:
    """`a === b` for two numbers or nulls."""
    if a is None or b is None:
        return a is b
    return a == b


def _divide(a: float, b: float) -> float:
    try:
        return a / b
    except ZeroDivisionError:  # never: the callers divide only by a truthy number
        return math.nan


def render(
    question: str,
    plan: Json,
    catalog: Json,
    compiled: Json,
    result: Json,
    ignored: Json = None,
    interpreted: Json = None,
) -> dict[str, object]:
    metric = compiled["metric"]
    language = language_of(question)
    say = messages(language)
    obj = object_of(catalog["definition"], metric["object"])

    def column_label(name: str) -> str:
        column = column_of(obj, name) if obj is not None else None
        return label_in(
            language,
            column["name"] if column is not None else name,
            column.get("synonyms") if column is not None else None,
        )

    def metric_label(metric_id: Json) -> str:
        found = metric_of(catalog["definition"], metric_id) if metric_id else None
        if found is not None:
            return label_in(language, found["name"], found.get("synonyms"))
        return metric_id if metric_id is not None and metric_id is not UNDEFINED else ""

    name = label_in(language, metric["name"], metric.get("synonyms"))
    window = compiled["window"]["label"] if compiled.get("window") else None
    scope: list[str] = []
    if compiled["conditions"]:
        scope.append(
            say.where([say.is_(column_label(entry["column"]), entry["values"]) for entry in compiled["conditions"]])
        )
    if window:
        same = window["from"] == window["to"]
        scope.append(
            say.on(window["from"], window["timezone"])
            if same
            else say.range(window["from"], window["to"], window["timezone"])
        )

    def name_of(column: str) -> str:
        if column == "group_value":
            return plan["groupBy"] if plan.get("groupBy") is not None else column
        if column == "period":
            return js_to_string(plan["series"]) if plan.get("series") is not None else "period"
        if column == "value":
            return metric["name"]
        if column in ("numerator", "denominator"):
            found = metric_of(catalog["definition"], metric.get(column, UNDEFINED))
            return found["name"] if found is not None and found.get("name") is not None else column
        return column

    columns: list[str] = result["columns"]
    all_rows: list[Json] = result["rows"]

    def rank_of(row: Json) -> float | None:
        if "numerator" in columns:
            whole = _number(_at(row, 2))
            return _divide(_number(_at(row, 1)), js_to_number(_at(row, 2))) if _truthy_number(whole) else None
        return _number(_at(row, 1))

    ranked = compiled.get("ranked")
    if ranked and len(all_rows) > ranked["limit"]:
        limit = ranked["limit"]
        last = rank_of(all_rows[limit - 1])
        rows = [row for index, row in enumerate(all_rows) if index < limit or _same(rank_of(row), last)]
    else:
        rows = all_rows
    answer: dict[str, object] = {
        "status": "answered",
        "outcome": "completed",
        "text": "",
        "plan": plan,
        "columns": [name_of(column) for column in columns],
        "rows": rows,
    }
    shape = compiled["shape"]
    first_row: Json = all_rows[0] if all_rows else None
    if shape == "ratio":
        numerator = _number(_at(first_row, 0) if first_row is not None else UNDEFINED)
        denominator = _number(_at(first_row, 1) if first_row is not None else UNDEFINED)
        answer.update(
            {
                "numerator": numerator,
                "denominator": denominator,
                "value": _divide(numerator, denominator) if _truthy_number(denominator) else None,
            }
        )
        if _truthy_number(denominator):
            answer["text"] = say.rate(
                name,
                format_percent(_divide(numerator, denominator)),
                format_number(numerator),
                metric_label(metric.get("numerator")),
                format_number(denominator),
                metric_label(metric.get("denominator")),
            )
        else:
            answer["text"] = say.no_rate(name, metric_label(metric.get("denominator")))
    elif shape == "value":
        raw = _at(first_row, 0) if first_row is not None else UNDEFINED
        value = None if raw is None or raw is UNDEFINED else js_to_number(raw)
        answer["value"] = value
        answer["text"] = f"{name}: {say.no_data if value is None else format_number(value)}"
        unknown_at = columns.index("unknown_before") if "unknown_before" in columns else -1
        unseen = _number(_at(first_row, unknown_at) if first_row is not None else UNDEFINED)
        transition = metric.get("transition")
        if transition and "unknown_before" in columns:
            answer["columns"] = [metric["name"]]
            answer["rows"] = [[value]]
            if unseen > 0:
                answer["caveats"] = [
                    say.unseen_before(
                        js_number(unseen),
                        js_to_string(transition.get("lookbackDays", UNDEFINED)),
                        transition.get("missingPrevious") == "count",
                        bool(compiled.get("window")),
                    )
                ]
    else:
        ratio = "numerator" in columns
        entries: list[str] = []
        for row in rows:
            head = _at(row, 0)
            label = say.none if head is None or head is UNDEFINED else cell_label(head)
            if not ratio:
                entries.append(f"{label} {format_number(_number(_at(row, 1)))}")
                continue
            numerator, denominator = _number(_at(row, 1)), _number(_at(row, 2))
            share = (
                format_percent(_divide(numerator, denominator)) if _truthy_number(denominator) else say.no_rate_short
            )
            entries.append(f"{label} {share}")
        shown = say.separator.join(entries[:10]) + (say.more(str(len(entries) - 10)) if len(entries) > 10 else "")
        by = say.period(plan["series"]) if shape == "series" else column_label(plan["groupBy"])
        order = say.ranked(plan["order"]) if plan.get("order") else ""
        truncated = js_truthy(result.get("truncated", UNDEFINED)) and not ranked
        answer["text"] = f"{say.by(name, by)}{order}: {shown or say.no_data}{say.cut if truncated else ''}"
    text = str(answer["text"])
    if scope:
        text += f"{say.separator}{say.separator.join(scope)}"
    text += "."
    caveats = answer.get("caveats")
    if caveats:
        text += f" {' '.join(caveats)}"  # type: ignore[arg-type]
    answer["text"] = text
    if interpreted:
        answer["interpreted"] = interpreted
        for read in interpreted:
            answer["text"] = str(answer["text"]) + say.read_as(read["said"], read["as"], column_label(read["column"]))
    if ignored:
        answer["ignored"] = ignored
        answer["text"] = str(answer["text"]) + say.ignored(ignored)
    answer["sql"] = result.get("sql", UNDEFINED)
    return answer
