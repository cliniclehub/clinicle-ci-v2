from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Final, cast

from ..core.jscase import to_lower
from ..core.jscompat import UNDEFINED, is_js_number, js_keys, js_to_string, js_trim, js_truthy
from .replay import CallThrew, Diverged, Tape, Unknowable, number

Row = dict[str, object]

RATE_WINDOW_MS: Final = 60_000
RATE_LIMIT: Final = 10
DEFAULT_MAX_PENDING_RUNS: Final = 3
# JavaScript's `\d` matches the ASCII digits only.
_INDEX: Final = re.compile(r"[0-9]+")


class Failed(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def values_at(node: object, path: Sequence[str]) -> list[object]:
    if not path:
        return list(cast(list[object], node)) if isinstance(node, list) else [node]
    step, rest = path[0], path[1:]
    if isinstance(node, list):
        items = cast(list[object], node)
        if _INDEX.fullmatch(step):
            index = int(step)
            return values_at(items[index] if index < len(items) else UNDEFINED, rest)
        return [found for item in items for found in values_at(item, path)]
    if isinstance(node, dict) and step in node:
        return values_at(cast(dict[str, object], node)[step], rest)
    return []


def _primitive(value: object) -> bool:
    return value is None or isinstance(value, str | bool) or is_js_number(value)


def unmatched_payload_field(filter: Mapping[str, object] | None, payload: object) -> str | None:
    for field in js_keys(filter or {}):
        expected = cast(Mapping[str, object], filter)[field]
        if not isinstance(expected, str):
            raise Unknowable("shape")
        want = to_lower(js_trim(expected))
        found = any(
            _primitive(value) and to_lower(js_trim(js_to_string(value))) == want
            for value in values_at(payload, field.split("."))
        )
        if not found:
            return field
    return None


def _tasks(count: object) -> str:
    return "task" if count == 1 else "tasks"


class Admission:
    def __init__(self, fields: Mapping[str, object], calls: Sequence[object]) -> None:
        self.tape = Tape(calls)
        self.trigger = cast(Mapping[str, object], fields["trigger"])
        self.event = cast(Mapping[str, object], fields["event"])
        self.by_person = fields["byPerson"] is True
        self.now = number(fields["now"])
        self.options = frozenset(cast(list[str], fields["options"]))
        self.deliveries = cast(list[list[object]], fields["deliveries"])
        self.in_flight = cast(list[object], fields["inFlight"])
        rate = fields["rate"]
        self.rate: list[object] | None = None if rate is None else list(cast(list[object], rate))

    def _attempt(self, outcome: str, delivery: object, run: object, reason: str) -> None:
        self.tape.tell("attempt", outcome, 202, delivery, run, reason)
        if "emit" in self.options:
            self.tape.tell("emit")

    def _save(self) -> None:
        self.tape.tell("save")

    def _ignore(self, requested: object, reason: str) -> Row:
        delivery = "new" if requested is None else requested
        self._attempt("ignored", delivery, None, reason)
        self._save()
        return {"receipt": {"delivery": delivery, "duplicate": False, "ignored": True}}

    def decide(self) -> Row:
        trigger, event = self.trigger, self.event
        if not js_truthy(trigger["enabled"]) and not self.by_person:
            raise Failed(409, "This webhook is paused")
        if self.tape.ask("botState", trigger["bot"]) == "missing":
            raise Failed(410, "The assigned MAUS no longer exists")
        requested = event["delivery"]
        allowed = cast(list[object], trigger.get("eventTypes") or [])
        name = event.get("eventName", UNDEFINED)
        if allowed and (not js_truthy(name) or name not in allowed):
            reason = f"Event type “{js_to_string(name)}” is not enabled" if js_truthy(name) else "Event type is missing"
            return self._ignore(requested, reason)
        unmatched = None if self.by_person else self._unmatched()
        if unmatched is not None:
            return self._ignore(requested, f"Field “{unmatched}” does not match the payload filter")
        if requested is not None:
            committed = self.tape.ask("findRun", requested) if "findRun" in self.options else None
            run = (
                committed
                if committed is not None
                else next((one[1] for one in self.deliveries if one[0] == requested), None)
            )
            if run is not None:
                self._attempt("duplicate", requested, run, "Duplicate delivery ignored")
                self._save()
                return {"receipt": {"run": run, "delivery": requested, "duplicate": True}}
            if requested in self.in_flight:
                raise Failed(409, "This delivery is still being posted; retry shortly")
        limit = trigger.get("maxPendingRuns", DEFAULT_MAX_PENDING_RUNS)
        asked = self.tape.ask("pendingRuns") if "pendingRuns" in self.options else None
        pending = 0 if asked is None else asked
        if number(pending) >= number(limit):
            raise Failed(
                429,
                f"This webhook already has {js_to_string(pending)} unfinished {_tasks(pending)} "
                f"(its limit is {js_to_string(limit)}). "
                'Retry after one finishes, or raise "Unfinished tasks at once" in the webhook\'s settings.',
            )
        recent = [at for at in self.rate or [] if self.now - number(at) < RATE_WINDOW_MS]
        if len(recent) >= RATE_LIMIT:
            raise Failed(429, "Webhook rate limit exceeded")
        recent.append(self.now)
        self.rate = recent
        return {"admitted": "new" if requested is None else requested}

    def _unmatched(self) -> str | None:
        filter = self.trigger.get("payloadFilter")
        if filter is None:
            return None
        if "payload" not in self.event:
            raise Diverged
        return unmatched_payload_field(cast(Mapping[str, object], filter), self.event["payload"])


def admit(fields: Mapping[str, object], calls: Sequence[object]) -> Row:
    admission = Admission(fields, calls)
    try:
        result = admission.decide()
    except Failed as failed:
        result = {"failed": [failed.status, failed.message]}
    except CallThrew:
        result = {"threw": "call"}
    if not admission.tape.finished() and "threw" not in result:
        raise Diverged
    return {**result, "rate": admission.rate}
