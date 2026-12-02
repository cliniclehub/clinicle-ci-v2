"""Trace roots and span trees from usage rows, their spans and the turns still running: a port of
be/ai/server/usage-trace/build.ts.

A ledger row is checked only for the fields isUsageRow names; the builder then computes on whatever the other fields
hold, as JavaScript does (core/jsvalues.py): a token count read as a string concatenates, a missing time is NaN. The
one sort whose comparator can contradict itself (two steps starting in the same millisecond) runs V8's algorithm
(core/jssort.py).
"""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_slice, js_to_string, js_truthy
from ..core.jssort import js_sort
from ..core.jsvalues import (
    encode_uri_component,
    js_add,
    js_get,
    js_math_max,
    js_math_min,
    js_to_number,
    object_lookup,
    same_value_zero_key,
)
from ..records.files import Row
from .files import RowTimes, row_times
from .look import trace_tool_look

GROUP_MIN: Final = 3
_SOURCES: Final = {"user": "person", "owner": "owner", "routine": "routine", "bot": "bot", "helper": "helper"}

LiveBot = Callable[[object], Mapping[str, object] | None]


def _nullish(value: object) -> bool:
    return value is None or value is UNDEFINED


def _coalesce(value: object, fallback: object) -> object:
    """`value ?? fallback`."""
    return fallback if _nullish(value) else value


def _finite(value: object) -> bool:
    if type(value) is float or type(value) is int:
        return math.isfinite(value)
    return is_js_number(value) and math.isfinite(cast(float, value))


def turn_key(thread_id: object, turn_id: object) -> str:
    return f"{js_to_string(thread_id)}:{js_to_string(turn_id)}"


def usage_row_key(row: Row) -> str:
    """usage-ledger.ts usageRowKey: `${at}|${threadId}|${botId}`."""
    return "|".join(js_to_string(row.get(name, UNDEFINED)) for name in ("at", "threadId", "botId"))


@dataclass(eq=False, slots=True)
class TurnNode:
    key: str
    thread_id: object
    bot_id: object
    bot_name: object
    model: object
    driver_kind: object
    started_at: float
    timed: bool
    running: bool
    status: object
    cost_usd: object  # a finite number or None
    tokens: dict[str, object]
    usage_status: object
    steps: object
    tools: object
    tool_errors: object
    turn_id: object = UNDEFINED
    ended_at: object = UNDEFINED
    reason: object = UNDEFINED
    cost_source: object = UNDEFINED
    context_tokens: object = UNDEFINED
    context_window: object = UNDEFINED
    parent: object = UNDEFINED
    trigger: object = UNDEFINED
    children: list[TurnNode] = field(default_factory=list["TurnNode"])
    live_spans: list[Row] | None = None


def _row_status(row: Row) -> object:
    status = row.get("usageStatus", UNDEFINED)
    if js_truthy(status):
        return status
    if not js_truthy(row.get("input")) and not js_truthy(row.get("output")):
        return "unavailable"
    return "complete" if is_js_number(row.get("cachedInput", UNDEFINED)) else "partial"


def node_from_row(row: Row, times: RowTimes | None = None) -> TurnNode:
    """The row's turn; `times` is row_times(row), when the caller has it."""
    at, started, ended = row_times(row) if times is None else times
    turn_id = row.get("turnId", UNDEFINED)
    thread_id = row.get("threadId", UNDEFINED)
    outcome = row.get("outcome", UNDEFINED)
    status = UNDEFINED if _nullish(outcome) else js_get(outcome, "status")
    reason = UNDEFINED if _nullish(outcome) else js_get(outcome, "reason")
    name = row.get("botName", UNDEFINED)
    cost = row.get("costUsd", UNDEFINED)
    tokens: dict[str, object] = {
        "input": row["input"],
        "cachedInput": _coalesce(row.get("cachedInput", UNDEFINED), 0),
        "output": row["output"],
    }
    for optional in ("cacheWrite", "reasoning"):
        if _finite(row.get(optional, UNDEFINED)):
            tokens[optional] = row[optional]
    node = TurnNode(
        key=turn_key(thread_id, turn_id) if js_truthy(turn_id) else f"row:{usage_row_key(row)}",
        thread_id=thread_id,
        bot_id=row["botId"],
        bot_name=name if js_truthy(name) else row["botId"],
        model=row["model"],
        driver_kind=row.get("driverKind", UNDEFINED),
        started_at=started if started is not None else at,
        ended_at=ended if ended is not None else at,
        timed=started is not None,
        running=False,
        status=_coalesce(status, "ok"),
        cost_usd=cost if _finite(cost) else None,
        tokens=tokens,
        usage_status=_row_status(row),
        steps=_coalesce(row.get("steps", UNDEFINED), 1),
        tools=_coalesce(row.get("tools", UNDEFINED), 0),
        tool_errors=_coalesce(row.get("toolErrors", UNDEFINED), 0),
        trigger=row["trigger"],
    )
    if js_truthy(turn_id):
        node.turn_id = turn_id
    if js_truthy(reason):
        node.reason = reason
    if js_truthy(row.get("costSource", UNDEFINED)):
        node.cost_source = row["costSource"]
    for name_in_row, attribute in (("contextTokens", "context_tokens"), ("contextWindow", "context_window")):
        if _finite(row.get(name_in_row, UNDEFINED)):
            setattr(node, attribute, row[name_in_row])
    if js_truthy(row.get("parent", UNDEFINED)):
        node.parent = row["parent"]
    return node


def _merge_row(into: TurnNode, row: Row, times: RowTimes | None) -> None:
    other = node_from_row(row, times)
    if into.cost_usd is None and other.cost_usd is None:
        into.cost_usd = None
    else:
        into.cost_usd = js_to_number(_coalesce(into.cost_usd, 0)) + js_to_number(_coalesce(other.cost_usd, 0))
    for name in ("input", "cachedInput", "output"):
        into.tokens[name] = js_add(into.tokens[name], other.tokens[name])
    into.ended_at = js_math_max(_coalesce(into.ended_at, 0), _coalesce(other.ended_at, 0))


def node_from_live(turn: Mapping[str, object], bot: Mapping[str, object] | None) -> TurnNode:
    spans = cast(list[Row], turn["spans"])
    steps = [span for span in spans if span.get("kind") == "step"]
    tools = [span for span in spans if span.get("kind") == "tool"]
    tokens: dict[str, object] = {"input": 0, "cachedInput": 0, "output": 0}
    for step in steps:
        step_tokens = step.get("tokens", UNDEFINED)
        for name in ("input", "cachedInput", "output"):
            count = UNDEFINED if _nullish(step_tokens) else js_get(step_tokens, name)
            tokens[name] = js_add(tokens[name], _coalesce(count, 0))
    ended = turn.get("endedAt", UNDEFINED)
    bot_value = UNDEFINED if bot is None else bot
    node = TurnNode(
        key=turn_key(turn["threadId"], turn["turnId"]),
        thread_id=turn["threadId"],
        turn_id=turn["turnId"],
        bot_id=_coalesce(UNDEFINED if bot_value is UNDEFINED else js_get(bot_value, "botId"), ""),
        bot_name=_coalesce(UNDEFINED if bot_value is UNDEFINED else js_get(bot_value, "botName"), ""),
        model=_coalesce(UNDEFINED if bot_value is UNDEFINED else js_get(bot_value, "model"), ""),
        driver_kind=_coalesce(
            UNDEFINED if bot_value is UNDEFINED else js_get(bot_value, "driverKind"), turn.get("provider", UNDEFINED)
        ),
        started_at=cast(float, turn["startedAt"]),
        timed=True,
        running=ended is UNDEFINED,
        status=_coalesce(turn.get("status", UNDEFINED), "ok"),
        cost_usd=None,
        tokens=tokens,
        usage_status="partial" if js_truthy(tokens["input"]) or js_truthy(tokens["output"]) else "unavailable",
        steps=len(steps),
        tools=len(tools),
        tool_errors=sum(1 for tool in tools if tool.get("status") == "error"),
        live_spans=spans,
    )
    if ended is not UNDEFINED:
        node.ended_at = ended
    if js_truthy(turn.get("parent", UNDEFINED)):
        node.parent = turn["parent"]
    return node


def link_turns(
    rows: Sequence[Row],
    live: Sequence[Mapping[str, object]],
    live_bot: LiveBot,
    times: Sequence[RowTimes] | None = None,
) -> tuple[list[TurnNode], list[TurnNode]]:
    """Every turn as a node, linked under its parent when the parent is among them: (roots, every node). `times`, when
    given, holds row_times of each row."""
    nodes: dict[str, TurnNode] = {}
    for index, row in enumerate(rows):
        row_time = None if times is None else times[index]
        node = node_from_row(row, row_time)
        existing = nodes.get(node.key)
        if existing is not None:
            _merge_row(existing, row, row_time)
        else:
            nodes[node.key] = node
    for turn in live:
        key = turn_key(turn["threadId"], turn["turnId"])
        if key not in nodes:
            nodes[key] = node_from_live(turn, live_bot(turn["threadId"]))

    def parent_of(node: TurnNode) -> TurnNode | None:
        if not js_truthy(node.parent):
            return None
        return nodes.get(turn_key(js_get(node.parent, "threadId"), js_get(node.parent, "turnId")))

    def loops(node: TurnNode) -> bool:
        ancestor = parent_of(node)
        hops = 0
        while ancestor is not None:
            if ancestor is node or hops > len(nodes):
                return True
            ancestor = parent_of(ancestor)
            hops += 1
        return False

    roots: list[TurnNode] = []
    for node in nodes.values():
        parent = parent_of(node)
        if parent is not None and not loops(node):
            parent.children.append(node)
        else:
            roots.append(node)
    for node in nodes.values():
        node.children.sort(key=lambda child: child.started_at)
    return roots, list(nodes.values())


def subtree(root: TurnNode) -> list[TurnNode]:
    out: list[TurnNode] = []

    def visit(node: TurnNode) -> None:
        out.append(node)
        for child in node.children:
            visit(child)

    visit(root)
    return out


def root_id_of(node: TurnNode) -> str:
    if js_truthy(node.turn_id):
        return f"{encode_uri_component(node.thread_id)}~{encode_uri_component(node.turn_id)}"
    return f"row~{encode_uri_component(js_slice(node.key, 4))}"


def empty_totals() -> dict[str, object]:
    return {
        "durationMs": 0, "costUsd": None, "tokens": 0, "input": 0, "cachedInput": 0, "output": 0, "steps": 0,
        "tools": 0, "errors": 0,
    }  # fmt: skip


def add_totals(into: dict[str, object], add: Mapping[str, object]) -> None:
    into["durationMs"] = js_add(into["durationMs"], add["durationMs"])
    if add["costUsd"] is not None:
        into["costUsd"] = js_to_number(_coalesce(into["costUsd"], 0)) + js_to_number(add["costUsd"])
    for name in ("tokens", "input", "cachedInput", "output", "steps", "tools", "errors"):
        into[name] = js_add(into[name], add[name])


_UNAVAILABLE: Final = same_value_zero_key("unavailable")
_PARTIAL: Final = same_value_zero_key("partial")


def _usage_status(nodes: Sequence[TurnNode]) -> object:
    statuses: dict[object, object] = {}
    for node in nodes:
        statuses.setdefault(same_value_zero_key(node.usage_status), node.usage_status)
    if len(statuses) == 1:
        return next(iter(statuses.values()))
    return "partial" if _UNAVAILABLE in statuses or _PARTIAL in statuses else "complete"


def summarize_root(root: TurnNode, title: str, now: float) -> dict[str, object]:
    nodes = subtree(root) if root.children else [root]
    ends = [now if node.running else _coalesce(node.ended_at, node.started_at) for node in nodes]
    started_at = js_math_min(*[node.started_at for node in nodes])
    ended_at = js_math_max(*ends)
    cost: object = None
    inputs: object = 0
    cached: object = 0
    outputs: object = 0
    steps: object = 0
    tools: object = 0
    errors: object = 0
    for node in nodes:
        if node.cost_usd is not None:
            cost = js_to_number(_coalesce(cost, 0)) + js_to_number(node.cost_usd)
        tokens = node.tokens
        inputs = js_add(inputs, tokens["input"])
        cached = js_add(cached, tokens["cachedInput"])
        outputs = js_add(outputs, tokens["output"])
        steps = js_add(steps, node.steps)
        tools = js_add(tools, node.tools)
        errors = js_add(errors, js_add(node.tool_errors, 1 if node.status == "error" else 0))
    timed = [index for index, node in enumerate(nodes) if node.timed]
    duration: object = 0
    if timed:
        duration = js_math_max(*[ends[index] for index in timed]) - js_math_min(
            *[nodes[index].started_at for index in timed]
        )
    bots: dict[object, object] = {}
    for node in nodes:
        if js_truthy(node.bot_id) and node.bot_id not in bots:
            bots[node.bot_id] = node.bot_name
    trigger = root.trigger
    source = object_lookup(_SOURCES, cast(str, js_get(trigger, "kind"))) if js_truthy(trigger) else "owner"
    return {
        "id": root_id_of(root),
        "title": title,
        "source": source,
        "startedAt": started_at,
        "endedAt": ended_at,
        "running": any(node.running for node in nodes),
        "timed": root.timed,
        "bots": [{"id": bot_id, "name": name} for bot_id, name in bots.items()],
        "usageStatus": nodes[0].usage_status if len(nodes) == 1 else _usage_status(nodes),
        "durationMs": duration,
        "costUsd": cost,
        "tokens": js_add(inputs, outputs),
        "input": inputs,
        "cachedInput": cached,
        "output": outputs,
        "steps": steps,
        "tools": tools,
        "errors": errors,
    }


def _step_weight(tokens: object) -> float:
    count_in = js_to_number(js_get(tokens, "input"))
    cached = js_to_number(js_get(tokens, "cachedInput"))
    written = js_to_number(_coalesce(js_get(tokens, "cacheWrite"), 0))
    output = js_to_number(js_get(tokens, "output"))
    return js_math_max(0, count_in - cached - written) + 0.1 * cached + 1.25 * written + 5 * output


def _steps_of(node: TurnNode, spans: Sequence[Row]) -> list[Row]:
    recorded = [span for span in spans if span.get("kind") == "step"]
    steps: list[Row] = []
    if recorded:
        for span in recorded:
            step: Row = {"kind": "step", "id": span.get("id", UNDEFINED), "startedAt": span.get("startedAt", UNDEFINED)}
            if span.get("endedAt", UNDEFINED) is not UNDEFINED:
                step["endedAt"] = span["endedAt"]
            if js_truthy(span.get("tokens", UNDEFINED)):
                step["tokens"] = span["tokens"]
            for name in ("contextTokens", "contextWindow"):
                if span.get(name, UNDEFINED) is not UNDEFINED:
                    step[name] = span[name]
            if js_truthy(span.get("running", UNDEFINED)):
                step["running"] = True
            steps.append(step)
    elif node.timed and not node.running:
        step = {"kind": "step", "id": f"{node.key}:step", "startedAt": node.started_at}
        if node.ended_at is not UNDEFINED:
            step["endedAt"] = node.ended_at
        step["tokens"] = node.tokens
        steps.append(step)
    if node.cost_usd is None or not steps:
        return steps
    cost = js_to_number(node.cost_usd)
    by_tokens = all(js_truthy(step.get("tokens", UNDEFINED)) for step in steps)
    weights = [
        _step_weight(step["tokens"])
        if by_tokens
        else js_math_max(
            1,
            js_to_number(_coalesce(step.get("endedAt", UNDEFINED), step["startedAt"]))
            - js_to_number(step["startedAt"]),
        )
        for step in steps
    ]
    total = 0.0
    for weight in weights:
        total = total + weight
    for index, step in enumerate(steps):
        step["costUsd"] = cost * weights[index] / total if total > 0 else cost / len(steps)
    return steps


def _tool_of(span: Row) -> Row:
    name = span.get("name", UNDEFINED)
    tool: Row = {"kind": "tool", "id": span.get("id", UNDEFINED), "name": name}
    tool.update(trace_tool_look(name))
    if js_truthy(span.get("detail", UNDEFINED)):
        tool["detail"] = span["detail"]
    tool["startedAt"] = span.get("startedAt", UNDEFINED)
    if span.get("endedAt", UNDEFINED) is not UNDEFINED:
        tool["endedAt"] = span["endedAt"]
    tool["status"] = span.get("status", UNDEFINED)
    if js_truthy(span.get("error", UNDEFINED)):
        tool["error"] = span["error"]
    tool["timedBy"] = span.get("timedBy", UNDEFINED)
    if js_truthy(span.get("running", UNDEFINED)):
        tool["running"] = True
    return tool


def _group_key(tool: Row) -> str:
    icon = tool["icon"]
    named = tool["name"] if icon in ("tool", "mcp") else ""
    rest = _coalesce(tool.get("app", UNDEFINED), _coalesce(tool.get("server", UNDEFINED), named))
    return f"{js_to_string(icon)}:{js_to_string(rest)}"


def group_runs(items: Sequence[Row]) -> list[Row]:
    """Folds each run of GROUP_MIN or more same-kind tools, with the AI steps between them, into one group."""
    out: list[Row] = []
    index = 0
    while index < len(items):
        first = items[index]
        if first["kind"] != "tool":
            out.append(first)
            index += 1
            continue
        key = _group_key(first)
        last = index
        count = 1
        for probe in range(index + 1, len(items)):
            item = items[probe]
            if item["kind"] == "step":
                continue
            if _group_key(item) != key:
                break
            last = probe
            count += 1
        if count < GROUP_MIN:
            out.append(first)
            index += 1
            continue
        children = list(items[index : last + 1])
        running = any(js_truthy(child.get("running", UNDEFINED)) for child in children)
        ends = [_coalesce(child.get("endedAt", UNDEFINED), child["startedAt"]) for child in children]
        group: Row = {
            "kind": "group",
            "id": f"group:{js_to_string(first['id'])}",
            "icon": first["icon"],
            "name": first["name"],
        }
        if js_truthy(first.get("app", UNDEFINED)):
            group["app"] = first["app"]
        if js_truthy(first.get("server", UNDEFINED)):
            group["server"] = first["server"]
        group["count"] = count
        group["errors"] = sum(1 for child in children if child["kind"] == "tool" and child.get("status") == "error")
        group["startedAt"] = first["startedAt"]
        if running:
            group["running"] = True
        else:
            group["endedAt"] = js_math_max(*ends)
        group["children"] = children
        out.append(group)
        index = last + 1
    return out


def _item_order(a: Row, b: Row) -> float:
    """`a.startedAt - b.startedAt || (a.kind === "step" ? -1 : 1)`: two steps at the same time each come first."""
    difference = js_to_number(a["startedAt"]) - js_to_number(b["startedAt"])
    if difference == 0 or math.isnan(difference):
        return -1.0 if a["kind"] == "step" else 1.0
    return difference


def _start_order(a: Row, b: Row) -> float:
    return js_to_number(a["startedAt"]) - js_to_number(b["startedAt"])


def trace_turn(node: TurnNode, spans: Mapping[str, list[Row]]) -> Row:
    own = node.live_spans if node.live_spans is not None else spans.get(node.key, [])
    tools = [_tool_of(span) for span in own if span.get("kind") == "tool"]
    items = js_sort([*_steps_of(node, own), *tools], _item_order)
    children = js_sort([*group_runs(items), *(trace_turn(child, spans) for child in node.children)], _start_order)
    turn: Row = {"kind": "turn", "id": node.key, "threadId": node.thread_id}
    if js_truthy(node.turn_id):
        turn["turnId"] = node.turn_id
    turn.update({
        "botId": node.bot_id, "botName": node.bot_name, "model": node.model, "driverKind": node.driver_kind,
        "startedAt": node.started_at,
    })  # fmt: skip
    if node.ended_at is not UNDEFINED and not node.running:
        turn["endedAt"] = node.ended_at
    turn["timed"] = node.timed
    if node.running:
        turn["running"] = True
    turn["status"] = node.status
    if js_truthy(node.reason):
        turn["reason"] = node.reason
    turn["costUsd"] = node.cost_usd
    if js_truthy(node.cost_source):
        turn["costSource"] = node.cost_source
    turn["tokens"] = node.tokens
    turn["usageStatus"] = node.usage_status
    if node.context_tokens is not UNDEFINED:
        turn["contextTokens"] = node.context_tokens
    if node.context_window is not UNDEFINED:
        turn["contextWindow"] = node.context_window
    turn["children"] = children
    return turn
