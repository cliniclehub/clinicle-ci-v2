"""The records as a reader may see them, and their exports: ports of be/ai/server/host/private-records.ts and of the
read side of decision-log.ts and admin-activity.ts (actor labels, the merged activity list, both CSV files).

What a reader may see is the Node server's to say: `Visibility` holds its answers for the threads, bots and routines
the rows name (core/host.py asks for them), and the rules below apply them exactly as private-records.ts does.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Final, cast

from ..core.jscompat import (
    UNDEFINED,
    js_join,
    js_json_dumps,
    js_keys,
    js_lower,
    js_to_string,
    js_trim,
    js_truthy,
    utf16_key,
)
from ..core.jsvalues import JsTypeError as JsTypeError  # re-exported: the routes catch it from here
from ..core.redact import Held, TextRedactor, identity
from .common import csv_cell

Row = dict[str, object]

PRIVATE_BOT: Final = {"botId": "private", "botName": "Private bot"}


ADMIN_ACTIVITY_CATEGORIES: Final = (
    "config", "people", "session", "webhook", "bot-api", "mcp", "engine", "bot", "budget", "visibility",
    "conversation", "data",
)  # fmt: skip
WHAT_ERROR: Final = (
    "what must be all, approvals, decisions, config, people, session, webhook, mcp, engine, bot, budget, visibility, "
    "conversation or data"
)


@dataclass(frozen=True)
class Seen:
    exists: bool
    visible: bool


def odd_thread_key(value: object) -> str:
    """How a thread id that is not a string is told apart from another: its JSON, or `undefined` when there is none."""
    return "undefined" if value is UNDEFINED else cast(str, js_json_dumps(value))


@dataclass(frozen=True)
class Visibility:
    """One reader's view, as the Node server's VisibleSet answered it for the ids a report names."""

    filters_threads: bool
    hidden_threads: frozenset[str] = frozenset()
    bots: Mapping[str, Seen] = field(default_factory=dict[str, Seen])
    routines: Mapping[str, Seen] = field(default_factory=dict[str, Seen])
    # VisibleSet.hides of each non-string thread id a usage row held, by odd_thread_key.
    odd_hidden: Mapping[str, bool] = field(default_factory=dict[str, bool])

    def hides(self, thread_id: object) -> bool:
        return isinstance(thread_id, str) and thread_id in self.hidden_threads

    def hides_any(self, thread_id: object) -> bool:
        """VisibleSet.hides of whatever a usage row holds as its thread id. The host was asked of every non-string one;
        one it was not asked of (which the ask never leaves out) counts as hidden."""
        if isinstance(thread_id, str):
            return thread_id in self.hidden_threads
        return self.odd_hidden.get(odd_thread_key(thread_id), True)

    def hides_routine(self, routine_id: object) -> bool:
        """A routine this server has that the reader may not see (routineVisible). The server finds a routine by
        `id === routineId`, and its ids are strings."""
        seen = self.routines.get(routine_id) if isinstance(routine_id, str) else None
        return seen is not None and seen.exists and not seen.visible

    def hides_bot(self, bot_id: object, hidden_thread: bool) -> bool:
        """A bot that is someone else's alone; one since deleted counts when its conversation was theirs."""
        if bot_id is UNDEFINED:
            return False
        seen = self.bots.get(bot_id) if isinstance(bot_id, str) else None
        if seen is not None and seen.exists:
            return not seen.visible
        return hidden_thread


def decision_row(row: Row, visible: Visibility) -> Row:
    """A decision in a conversation the reader may not see keeps its when, which team bot, which tool and what was
    decided; never its words, where, or a bot that is someone else's alone."""
    if not visible.hides(row.get("threadId")):
        return row
    dropped = ("summary", "summaryCode", "summaryParams", "rule", "requestId")
    out: Row = {key: row[key] for key in js_keys(row) if key not in dropped}
    out["threadId"] = ""
    if visible.filters_threads and visible.hides_bot(row.get("botId", UNDEFINED), True):
        out.update(PRIVATE_BOT)
    return out


PRIVATE_ROUTINE: Final = {"routineId": "private", "label": "Private routine"}


def usage_row(row: Row, visible: Visibility) -> Row:
    """A usage row from someone else's private conversation, private routine or own MausBot keeps its amounts, time,
    model and person, and loses everything that says what it was: the conversation's id, the routine's name and id,
    the bot when it is theirs alone (private-records.ts usageRow)."""
    if not visible.filters_threads:
        return row
    hidden_thread = visible.hides_any(row.get("threadId", UNDEFINED))
    hidden_bot = visible.hides_bot(row.get("botId", UNDEFINED), hidden_thread)
    trigger = cast(Row, row["trigger"])
    kind = trigger["kind"]
    routine_id = trigger.get("routineId", UNDEFINED)
    routine_hidden = kind == "routine" and js_truthy(routine_id) and visible.hides_routine(routine_id)
    hidden_routine = kind == "routine" and (hidden_thread or hidden_bot or routine_hidden)
    if not hidden_thread and not hidden_bot and not hidden_routine:
        return row
    section = row.get("section", UNDEFINED)
    out: Row = {key: row[key] for key in js_keys(row) if key not in ("turnId", "parent", "section")}
    out["threadId"] = ""
    if hidden_bot:
        out.update(PRIVATE_BOT)
    elif section is not UNDEFINED:
        out["section"] = section
    email = trigger.get("email", UNDEFINED)
    person: Row = {"email": email} if js_truthy(email) else {}
    if hidden_routine:
        out["trigger"] = {"kind": "routine", **PRIVATE_ROUTINE, **person}
    elif kind in ("bot", "helper"):
        out["trigger"] = {"kind": kind, **person}
    else:
        out["trigger"] = trigger
    return out


def admin_action_shown(row: Row, visible: Visibility) -> bool:
    """An admin action on a bot the reader may not see is not theirs to read."""
    if not visible.filters_threads:
        return True
    target = row.get("target", UNDEFINED)
    if not isinstance(target, dict):
        return True
    target_row = cast(Row, target)
    if target_row.get("kind") != "bot" or not js_truthy(target_row.get("id", UNDEFINED)):
        return True
    return not visible.hides_bot(target_row["id"], False)


def actor_label(actor: object) -> object:
    """decision-log.ts actorLabel. A malformed actor gives what JavaScript would: possibly undefined."""
    if not js_truthy(actor):
        return ""
    if isinstance(actor, dict):
        record = cast(Row, actor)
        kind = record.get("kind")
        if kind == "loopback":
            return "This computer"
        if kind == "worker":
            return "Local service"
        email = record.get("email", UNDEFINED)
        return email if email is not UNDEFINED and email is not None else record.get("label", UNDEFINED)
    return UNDEFINED  # a string, number or array has no kind, email or label


def admin_actor_label(actor: object) -> object:
    if isinstance(actor, dict):
        record = cast(Row, actor)
        if record.get("kind") == "cli":
            return "Command line"
        return actor_label(record)
    return actor_label(actor)


def parse_activity_what(value: str | None) -> str | None:
    if not value:
        return "all"
    if value in ("all", "approvals", "decisions"):
        return value
    return value if value in ADMIN_ACTIVITY_CATEGORIES else None


def _put(entry: Row, key: str, value: object) -> None:
    if value is not UNDEFINED:
        entry[key] = value


def shows_decision(row: Row, what: str) -> bool:
    """Whether the activity list for `what` has this decision: every decision, or for all and approvals the answers."""
    return what == "decisions" or (what in ("all", "approvals") and row.get("source") == "user")


def activity_entries(
    decisions: Sequence[Row], actions: Sequence[Row], what: str, who: str, held: Held = identity
) -> list[Row]:
    """admin-activity.ts activityEntries: the answers (or every decision) and the admin actions, newest first."""
    wanted_who = js_lower(js_trim(who))
    entries: list[Row] = []
    texts = TextRedactor(held)
    for row in decisions:
        if not shows_decision(row, what):
            continue
        clean = cast(Row, texts.value(row))
        get = clean.get
        entry: Row = {"type": "approval", "at": get("at")}
        actor = get("actor", UNDEFINED)
        _put(entry, "who", actor_label(actor) if js_truthy(actor) else "")
        entry["what"] = get("decision")
        entry["source"] = get("source")
        bot_name, bot_id = get("botName", UNDEFINED), get("botId", UNDEFINED)
        if js_truthy(bot_name) or js_truthy(bot_id):
            entry["bot"] = bot_name if js_truthy(bot_name) else bot_id
        if js_truthy(get("tool", UNDEFINED)):
            entry["tool"] = get("tool")
        if js_truthy(get("summary", UNDEFINED)):
            entry["summary"] = get("summary")
            _put(entry, "summaryCode", get("summaryCode", UNDEFINED))
            _put(entry, "summaryParams", get("summaryParams", UNDEFINED))
        entry["threadId"] = get("threadId")
        if js_truthy(get("requestId", UNDEFINED)):
            entry["requestId"] = get("requestId")
        entries.append(entry)
    if what not in ("approvals", "decisions"):
        for row in actions:
            if what != "all" and row.get("category") != what:
                continue
            entry = {"type": "admin", "at": row.get("at")}
            _put(entry, "who", admin_actor_label(row.get("actor", UNDEFINED)))
            entry["what"] = row.get("category")
            entry["action"] = row.get("action")
            for key in ("target", "changed", "before", "after"):
                if js_truthy(row.get(key, UNDEFINED)):
                    entry[key] = row[key]
            entries.append(entry)
    if wanted_who:
        matched: list[Row] = []
        for entry in entries:
            label = entry.get("who", UNDEFINED)
            if not isinstance(label, str):
                raise JsTypeError("Cannot read properties of undefined (reading 'toLowerCase')")
            if wanted_who in js_lower(label):
                matched.append(entry)
    else:
        matched = entries
    return sorted(matched, key=lambda entry: utf16_key(cast(str, entry["at"])), reverse=True)


def actor_cell(row: Row) -> str:
    label = js_to_string(actor_label(row.get("actor", UNDEFINED)))
    via = row.get("via", UNDEFINED)
    if js_truthy(via):
        return f"{label} ({'by voice' if via == 'call' else 'by reaction'})"
    return label


def _or_empty(value: object) -> object:
    """`value ?? ""`."""
    return "" if value is UNDEFINED or value is None else value


def _cell(value: object) -> str:
    """csvCell(value) for any value a row may hold: null is empty, anything else as String() prints it."""
    if type(value) is str:
        return csv_cell(value)
    if value is None:
        return ""
    return csv_cell(value if isinstance(value, str) else js_to_string(value))


def decisions_csv(rows: Sequence[Row], held: Held = identity) -> str:
    """Cells are formula-neutralised and every row redacted again, so an export never carries more than the log."""
    header = [
        "time",
        "decision",
        "source",
        "bot",
        "tool",
        "summary",
        "rule",
        "unattended",
        "answered_by",
        "thread",
        "request",
    ]
    lines = [",".join(header)]
    texts = TextRedactor(held)
    for raw in rows:
        row = cast(Row, texts.value(raw))
        get = row.get
        bot = get("botName", UNDEFINED)
        if not js_truthy(bot):
            bot = get("botId", UNDEFINED)
        if not js_truthy(bot):
            bot = ""
        cells = [
            get("at"), get("decision"), get("source"), bot, _or_empty(get("tool", UNDEFINED)),
            _or_empty(get("summary", UNDEFINED)), _or_empty(get("rule", UNDEFINED)),
            "yes" if js_truthy(get("unattended", UNDEFINED)) else "", actor_cell(row), get("threadId"),
            _or_empty(get("requestId", UNDEFINED)),
        ]  # fmt: skip
        lines.append(",".join([_cell(cell) for cell in cells]))
    return "\n".join(lines) + "\n"


def _target_cell(target: object) -> object:
    if not js_truthy(target):
        return ""
    if not isinstance(target, dict):
        return UNDEFINED  # a string or number has no name, id or kind
    record = cast(Row, target)
    for key in ("name", "id", "kind"):
        value = record.get(key, UNDEFINED)
        if value is not UNDEFINED and value is not None:
            return value
    return record.get("kind", UNDEFINED)


def activity_csv(entries: Sequence[Row]) -> str:
    header = [
        "time",
        "type",
        "who",
        "what",
        "action",
        "target",
        "changed",
        "before",
        "after",
        "bot",
        "tool",
        "summary",
        "thread",
    ]
    lines = [",".join(header)]
    for entry in entries:
        get = entry.get
        if get("type") == "approval":
            cells: list[object] = [
                get("at"), "approval", get("who", UNDEFINED), get("what"), get("source"), "", "", "", "",
                _or_empty(get("bot", UNDEFINED)), _or_empty(get("tool", UNDEFINED)),
                _or_empty(get("summary", UNDEFINED)), get("threadId"),
            ]  # fmt: skip
        else:
            changed = get("changed", UNDEFINED)
            before, after = get("before", UNDEFINED), get("after", UNDEFINED)
            if changed is UNDEFINED or changed is None:
                changed_cell = ""
            elif isinstance(changed, list):
                changed_cell = js_join(cast(list[object], changed), " ")
            else:  # Node's `(entry.changed ?? []).join(" ")` throws for a row whose `changed` is no list
                raise JsTypeError("(entry.changed ?? []).join is not a function")
            cells = [
                get("at"), "admin", get("who", UNDEFINED), get("what"), get("action"),
                _target_cell(get("target", UNDEFINED)), changed_cell,
                js_json_dumps(before) if js_truthy(before) else "",
                js_json_dumps(after) if js_truthy(after) else "",
                "", "", "", "",
            ]  # fmt: skip
        lines.append(",".join([_cell(cell) for cell in cells]))
    return "\n".join(lines) + "\n"
