from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Final, cast

from ..core.jscase import to_lower
from ..core.jscompat import (
    is_js_number,
    iso_ms,
    js_includes,
    js_json_dumps,
    js_keys,
    js_slice,
    js_to_string,
    js_trim,
    js_truthy,
)
from ..core.jsvalues import js_math_max
from .replay import CallThrew, Diverged, Span, Tape, Unknowable, canonical, number

Row = dict[str, object]

GMAIL_APP: Final = "gmail"
MAX_EVENT_CHARS: Final = 48_000
MAX_EVENTS_PER_RUN: Final = 20
DEFAULT_MAX_PENDING_RUNS: Final = 3
POISON_TRIES: Final = 5
POISONED: Final = "Could not be handled: "
FIELDS: Final[Mapping[str, tuple[str, ...]]] = {
    "from": ("sender", "from", "from_email", "author", "user", "user_name", "username", "email"),
    "subject": ("subject", "title", "name", "summary"),
    "label": ("label_ids", "labels", "label", "channel", "channel_name", "tags"),
    "text": (),
}
TRIGGER_ORDER: Final = (
    "key", "bot", "enabled", "app", "runOn", "remote", "account", "received", "filtered", "filter", "sameConversation",
    "skipped", "lastEventAt", "lastRun", "problem",
)  # fmt: skip
_MISSING: Final = object()


def _contains(value: object, wanted: str) -> bool:
    if isinstance(value, str) or is_js_number(value):
        return js_includes(to_lower(js_to_string(value)), wanted)
    if isinstance(value, list):
        return any(_contains(item, wanted) for item in cast(list[object], value))
    return False


def matches_filter(app: object, filter: object, data: object) -> bool:
    if not js_truthy(filter) or app == GMAIL_APP:
        return True
    if data is _MISSING:
        raise Diverged
    fields = cast(Mapping[str, object], filter)
    record = cast(Mapping[str, object], data)
    for key in js_keys(fields):
        raw = fields[key]
        if raw is None:
            continue
        if not isinstance(raw, str) or key not in FIELDS:
            raise Unknowable("shape")
        wanted = to_lower(js_trim(raw))
        if not wanted:
            continue
        if key == "text":
            if not js_includes(to_lower(cast(str, js_json_dumps(record))), wanted):
                return False
            continue
        if not any(_contains(record.get(field), wanted) for field in FIELDS[key]):
            return False
    return True


def merges(inner: Mapping[str, object]) -> bool:
    if not js_truthy(inner["open"]):
        return False
    block = inner["block"]
    if block is None:
        raise Diverged
    return not (
        number(inner["events"]) >= MAX_EVENTS_PER_RUN or number(inner["tail"]) + number(block) + 2 > MAX_EVENT_CHARS
    )


def _utc_day(at: object) -> str:
    if isinstance(at, Span):
        low, high = _utc_day(at.lo), _utc_day(at.hi)
        if low != high:
            raise Unknowable("clock")
        return low
    instant = number(at)
    if not math.isfinite(instant):
        raise Unknowable("shape")
    return iso_ms(math.trunc(instant))[:10]


class Batch:
    def __init__(self, fields: Mapping[str, object], output: Mapping[str, object]) -> None:
        self.tape = Tape(cast(list[object], output["calls"]))
        self.options = frozenset(cast(list[str], fields["options"]))
        self.triggers = [dict(cast(Row, one)) for one in cast(list[object], fields["triggers"])]
        self.events = cast(list[Row], fields["events"])
        self.cursor = fields["cursor"]
        self.ack = fields["ack"]
        self.failures: dict[object, object] = {one[0]: one[1] for one in cast(list[list[object]], fields["failures"])}
        clock = cast("list[object] | None", output.get("clock"))
        self.reads = None if clock is None else (number(clock[0]), number(clock[1]))
        self.merge_differs = False

    def _now(self) -> object:
        if self.reads is None:
            raise Diverged
        low, high = self.reads
        return low if low == high else Span(low, high)

    def _emit_trigger(self, trigger: Row) -> None:
        if "emit" in self.options:
            self.tape.tell("trigger", trigger["key"])

    def _record(self, trigger: Row, event: Row, outcome: str, reason: str | None = None, run: object = None) -> None:
        self.tape.tell("attempt", trigger["key"], event.get("cut", event["id"]), outcome, reason, run)
        if "emit" in self.options:
            self.tape.tell("frame", "app-trigger.attempt")
        self._emit_trigger(trigger)

    def _set_problem(self, trigger: Row) -> None:
        trigger["problem"] = {"kind": "reconnect", "at": self._now()}
        self._emit_trigger(trigger)

    def _bound(self, remote: object) -> list[Row]:
        return [one for one in self.triggers if one["remote"] == remote] if remote is not None else []

    def _count_skipped(self, trigger: Row) -> None:
        day = _utc_day(self._now())
        skipped = trigger.get("skipped")
        current = (
            cast(Row, skipped)
            if isinstance(skipped, dict) and cast(Row, skipped).get("day") == day
            else {"day": day, "dailyLimit": 0, "queueFull": 0, "expired": 0, "tooMany": 0}
        )
        trigger["skipped"] = {**current, "tooMany": number(current["tooMany"]) + 1}

    def _merge(self, trigger: Row, event: Row) -> object:
        same = trigger.get("sameConversation") is True
        expected = self.tape.expected[len(self.tape.calls)] if len(self.tape.calls) < len(self.tape.expected) else None
        if not isinstance(expected, list) or len(cast(list[object], expected)) != 6:
            raise Diverged
        recorded = cast(list[object], expected)
        inner: object = recorded[4]
        answer: object = recorded[5]
        if isinstance(inner, dict):
            measured = cast(Mapping[str, object], inner)
            verdict = merges(measured)
            if verdict != measured["merged"] or (not verdict and answer is not None):
                self.merge_differs = True
        return self.tape.ask("merge", trigger["key"], event["id"], same, cast(object, inner))

    def _handle(self, event: Row) -> None:
        kind = event["kind"]
        if kind == "account_expired":
            account = event["account"]
            for trigger in [one for one in self.triggers if account is not None and one["account"] == account]:
                self._set_problem(trigger)
            return
        if kind == "trigger_disabled":
            for trigger in self._bound(event["trigger"]):
                self._set_problem(trigger)
            return
        data = event.get("data", _MISSING)
        for trigger in self._bound(event["trigger"]):
            if not js_truthy(trigger["enabled"]):
                self._record(trigger, event, "skipped", "paused")
                continue
            if self.tape.ask("bot", trigger["bot"]) == "missing":
                self._record(trigger, event, "rejected", "its bot was deleted")
                continue
            if not matches_filter(trigger["app"], trigger.get("filter"), data):
                trigger["filtered"] = number(trigger["filtered"]) + 1
                self._record(trigger, event, "filtered", "did not match the filter")
                continue
            seen = self.tape.ask("receipt", trigger["key"], event["id"])
            if seen is not None:
                self._record(trigger, event, "duplicate", run=seen)
                continue
            joined = self._merge(trigger, event)
            run = joined
            if run is None:
                if number(self.tape.ask("pending", trigger["key"])) >= DEFAULT_MAX_PENDING_RUNS:
                    self._count_skipped(trigger)
                    self._record(trigger, event, "skipped", f"it already had {DEFAULT_MAX_PENDING_RUNS} runs waiting")
                    continue
                same = trigger.get("sameConversation", "absent")
                run = self.tape.ask(
                    "enqueue",
                    trigger["key"],
                    trigger["bot"],
                    trigger["runOn"],
                    event["id"],
                    event["receivedAt"],
                    "app",
                    same,
                )
            trigger["received"] = number(trigger["received"]) + 1
            trigger["lastEventAt"] = event["receivedAt"]
            trigger["lastRun"] = run
            problem = trigger.get("problem")
            if isinstance(problem, dict) and cast(Row, problem).get("kind") == "reconnect" and kind == "message":
                del trigger["problem"]
            self._record(trigger, event, "started" if joined is None else "joined", run=run)

    def receive(self) -> Row:
        next_seq = self.cursor
        threw = False
        try:
            for event in self.events:
                try:
                    self._handle(event)
                except CallThrew as error:
                    tries = number(self.failures.get(event["id"], 0)) + 1
                    self.failures[event["id"]] = tries
                    if tries < POISON_TRIES:
                        raise
                    del self.failures[event["id"]]
                    if error.message is None:
                        raise Unknowable("thrown") from error
                    for trigger in self._bound(event["trigger"]):
                        self._record(trigger, event, "rejected", js_slice(f"{POISONED}{error.message}", 0, 300))
                next_seq = event["seq"]
            next_seq = js_math_max(next_seq, self.ack)
        except CallThrew:
            threw = True
        self.tape.tell("save", next_seq)
        self.cursor = next_seq
        if not self.tape.finished():
            raise Diverged
        ids: list[object] = []
        for event in self.events:
            if event["id"] not in ids:
                ids.append(event["id"])
        return {
            "triggers": [canonical(one, TRIGGER_ORDER) for one in self.triggers],
            "cursor": self.cursor,
            "failures": [[key, self.failures[key]] for key in ids if key in self.failures],
            **({"threw": "call"} if threw else {}),
        }


def receive(fields: Mapping[str, object], output: Mapping[str, object]) -> tuple[Row, bool]:
    batch = Batch(fields, output)
    return batch.receive(), batch.merge_differs
