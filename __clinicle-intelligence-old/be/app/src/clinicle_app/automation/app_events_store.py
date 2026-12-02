"""app-triggers.json owned by this app: the port of be/ai/server/app-triggers.ts's state and its batch decisions
(Slice 7f).

While the group `automation-app-events` is on, the Node server keeps the connected-apps service, its token, the poll
and reconciliation, the input checks, the prompts and the routine runs, and asks this store for every state change
(python-app/app-triggers-owner.ts). `receive` is TypeScript's `received`, `handle`, `record`, `setProblem` and
`countSkipped`, their steps in the same order; every other change is one the server made on its copy, applied here.

- The file is `JSON.stringify({version, pollerId, cursor, triggers, attempts, deleted}, null, 2)`, each record's keys in
  the order TypeScript holds them (zod's order after a load, creation order after), written by atomic.ts's temp file,
  fsync and rename at 0600.
- A file that cannot be read or is not what the schema takes loads as nothing and is never overwritten.
- The cursor (the service's ack) is saved with the batch's records, after every run it asked for was enqueued (the
  server commits routines.json), and moves in memory only once the file is written.
- A failed save leaves memory changed, as TypeScript's manager does.

Nothing here sees the service's token or an event's data: a batch brings each event's place in the queue, kind, id and
time, its preview and which record it names. The clock is the server's. Everything about runs and data is asked of the
server through `Ask`.
"""

from __future__ import annotations

import math
import re
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from ..core import zodlike as z
from ..core.host import HostError
from ..core.jscompat import UNDEFINED, JsonSyntaxError, iso_ms, js_json_dumps, js_json_loads, js_slice, js_truthy
from .app_events import DEFAULT_MAX_PENDING_RUNS, GMAIL_APP, POISON_TRIES, POISONED
from .webhooks_store import Ask, QuestionThrew

Row = dict[str, object]

MAX_ATTEMPTS: Final = 2_000
MAX_DELETED: Final = 50
RESTORE_WINDOW_MS: Final = 7 * 24 * 60 * 60_000
FILTER_MAX: Final = 200
# How deep a record may nest: it is written and answered by recursion. The server refuses a new one far shallower.
DEPTH_MAX: Final = 200


# ---- The file as app-triggers.ts reads it ----


def _caught(inner: z.Schema) -> z.Schema:
    """`.optional().catch(undefined)`."""

    def parse(value: object) -> z.Result:
        if value is UNDEFINED:
            return z.Result(UNDEFINED)
        result = inner(value)
        return z.Result(UNDEFINED) if result.issues else result

    return parse


_TEXT: Final = z.string()
_FILLED: Final = z.string(z.min_length(1))
_NUMBER: Final = z.number()
_COUNT: Final = z.number(z.whole(), z.nonnegative())
_SKIPPED: Final = z.obj(
    {"day": _TEXT, "dailyLimit": _NUMBER, "queueFull": _NUMBER, "expired": _NUMBER, "tooMany": _NUMBER}
)
_DROPPED: Final = z.record(_TEXT, _NUMBER)
_TRIGGER: Final = z.obj(
    {
        "id": _FILLED,
        "name": _TEXT,
        "prompt": _TEXT,
        "botId": _FILLED,
        "runOn": z.enum(["maus", "cloud"]),
        "enabled": z.boolean(),
        "app": _FILLED,
        "appName": _TEXT,
        "event": _FILLED,
        "eventName": _TEXT,
        "delivery": z.enum(["instant", "poll"]),
        "accountId": _FILLED,
        "accountLabel": z.optional(_TEXT),
        "config": z.record(_TEXT, z.unknown()),
        "filter": _caught(
            z.obj(
                {
                    key: z.optional(z.string(z.max_length(FILTER_MAX), trim=True))
                    for key in ("from", "subject", "label", "text")
                },
                mode="strict",
            )
        ),
        "remote": z.obj(
            {
                "triggerId": z.optional(_TEXT),
                "state": z.enum(["active", "pending", "error"]),
                "error": z.optional(_TEXT),
                "syncedAt": z.optional(_NUMBER),
            }
        ),
        "problem": _caught(
            z.union(
                [
                    z.obj({"kind": z.enum(["reconnect"]), "at": _NUMBER}),
                    z.obj({"kind": z.enum(["error"]), "text": _TEXT, "at": _NUMBER}),
                ]
            )
        ),
        "sourceThreadId": z.optional(_TEXT),
        "sameConversation": _caught(z.boolean()),
        "received": _COUNT,
        "filtered": _COUNT,
        "skipped": _caught(_SKIPPED),
        "lastEventAt": z.optional(_NUMBER),
        "lastRunId": z.optional(_TEXT),
        "createdAt": _NUMBER,
        "updatedAt": _NUMBER,
        "drops": _caught(z.obj({"day": _TEXT, "base": _DROPPED, "last": _DROPPED})),
    }
)
_ATTEMPT: Final = z.obj(
    {
        "id": _TEXT,
        "triggerId": _TEXT,
        "eventId": _TEXT,
        "at": _NUMBER,
        "outcome": z.enum(["started", "joined", "filtered", "duplicate", "skipped", "rejected"]),
        "reason": z.optional(_TEXT),
        "runId": z.optional(_TEXT),
        "preview": z.optional(_TEXT),
    }
)


def _defaulted(inner: z.Schema) -> z.Schema:
    """`.default([])`."""
    return lambda value: inner([] if value is UNDEFINED else value)


_FILE: Final = z.obj(
    {
        "version": z.literal(1),
        "pollerId": z.string(z.pattern(re.compile(r"\A[A-Za-z0-9_-]{8,64}\Z"), "/^[A-Za-z0-9_-]{8,64}$/")),
        "cursor": _COUNT,
        "triggers": z.array(_TRIGGER),
        "attempts": _defaulted(z.array(_ATTEMPT)),
        "deleted": _defaulted(z.array(z.obj({"at": _NUMBER, "trigger": _TRIGGER}))),
    }
)


def too_deep(value: object) -> bool:
    """Whether a value nests past DEPTH_MAX; walked without recursion."""
    left: list[tuple[object, int]] = [(value, 0)]
    while left:
        item, depth = left.pop()
        if isinstance(item, dict | list):
            if depth > DEPTH_MAX:
                return True
            inner = cast(Row, item).values() if isinstance(item, dict) else cast(list[object], item)
            left.extend((one, depth + 1) for one in inner)
    return False


@dataclass
class State:
    poller_id: str
    cursor: float = 0
    triggers: list[Row] = field(default_factory=list[Row])
    attempts: list[Row] = field(default_factory=list[Row])
    deleted: list[Row] = field(default_factory=list[Row])
    # Saves are refused while set, so an empty state never overwrites an unreadable file.
    unreadable: bool = False
    # Unreadable here alone: the server reads a record nested this deep, so it must not take this state for the file's.
    too_deep: bool = False


def parse_state(text: str, now: float, poller_id: str) -> State:
    """The constructor's read of the file's text; `poller_id` is the one the server holds for a file not yet written."""
    unreadable = State(poller_id, unreadable=True)
    try:
        value = js_json_loads(text)
    except JsonSyntaxError as error:
        # Nested past what Python's reader takes, which the server's may still read.
        return State(poller_id, unreadable=True, too_deep=isinstance(error.__cause__, RecursionError))
    if too_deep(value):
        return State(poller_id, unreadable=True, too_deep=True)
    parsed = _FILE(value)
    if parsed.issues:
        return unreadable
    found = cast(Row, parsed.value)
    return State(
        cast(str, found["pollerId"]),
        cast(float, found["cursor"]),
        cast(list[Row], found["triggers"]),
        cast(list[Row], found["attempts"])[-MAX_ATTEMPTS:],
        [entry for entry in cast(list[Row], found["deleted"]) if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS],
    )


def read_state(path: Path, now: float, poller_id: str) -> State:
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return State(poller_id)
    except OSError:
        return State(poller_id, unreadable=True)
    return parse_state(data.decode("utf-8", "replace"), now, poller_id)


def file_text(state: State, cursor: float) -> str:
    whole = {
        "version": 1,
        "pollerId": state.poller_id,
        "cursor": cursor,
        "triggers": state.triggers,
        "attempts": state.attempts,
        "deleted": state.deleted,
    }
    return cast(str, js_json_dumps(whole, indent=2))


def public(trigger: Row) -> Row:
    """publicTrigger: the record without the drop counts."""
    return {key: value for key, value in trigger.items() if key != "drops"}


def _checked(trigger: object) -> Row:
    if too_deep(trigger) or _TRIGGER(trigger).issues:
        raise HostError("the server sent an automation the file cannot hold")
    return cast(Row, trigger)


def _changed(trigger: Row, assign: Row, drop: list[object]) -> Row:
    """A record with the server's change applied: keys removed, then keys set (new ones last)."""
    out = {key: value for key, value in trigger.items() if key not in drop}
    out.update(assign)
    _checked(out)
    return out


def _answer(answer: Row, call: str, key: str, kind: type | tuple[type, ...], optional: bool = False) -> object:
    value = answer.get(key)
    if value is None and optional and key in answer:
        return None
    if not isinstance(value, kind) or (isinstance(value, bool) and kind is not bool):
        raise HostError(f"the server answered {call} with no {key}")
    return value


# ---- The manager ----

# `save(state, cursor)`: writes the file with that cursor.
Save = Callable[[State, float], Awaitable[None]]


class AppEventsStore:
    """The records in memory and every change to them. One operation at a time (the caller's lock)."""

    def __init__(self, state: State, save: Save, failures: dict[str, int]) -> None:
        self.state = state
        self._write = save
        # How often each event could not be handled. In memory only, as TypeScript's.
        self.failures = failures
        # The frames of this operation, in the order TypeScript emits them.
        self.frames: list[Row] = []

    async def save(self, cursor: float | None = None) -> None:
        if not self.state.unreadable:
            await self._write(self.state, self.state.cursor if cursor is None else cursor)

    # ---- The server's changes ----

    async def insert(self, record: Row) -> None:
        self.state.triggers.insert(0, _checked(record))
        await self.save()

    async def edit(self, at: int, ident: str, assign: Row, drop: list[object], save: bool) -> None:
        """A change to the record at `at`; -1 for one removed since, of which nothing is written."""
        if at != -1:
            triggers = self.state.triggers
            if not 0 <= at < len(triggers) or triggers[at]["id"] != ident:
                raise HostError("the server changed an automation that is not there")
            changed = _changed(triggers[at], assign, drop)
            # In place: the record keeps its identity, its keys now in the changed order.
            triggers[at].clear()
            triggers[at].update(changed)
        if save:
            await self.save()

    async def restore(self, ident: str, at: float, assign: Row, drop: list[object]) -> None:
        state = self.state
        found = next(
            (
                index
                for index, entry in enumerate(state.deleted)
                if entry["at"] == at and cast(Row, entry["trigger"])["id"] == ident
            ),
            None,
        )
        if found is None:
            raise HostError("the server restored an automation that was not removed")
        trigger = _changed(cast(Row, state.deleted[found]["trigger"]), assign, drop)
        del state.deleted[found]
        state.triggers.insert(0, trigger)
        await self.save()

    async def remove(self, ident: str, at: int, now: float) -> None:
        """The record at `at`; -1 for one removed by a change that ran meanwhile."""
        state = self.state
        if at == -1:
            # TypeScript keeps the copy it holds, again.
            trigger = next(
                (cast(Row, e["trigger"]) for e in state.deleted if cast(Row, e["trigger"])["id"] == ident), None
            )
        elif 0 <= at < len(state.triggers) and state.triggers[at]["id"] == ident:
            trigger = state.triggers.pop(at)
        else:
            raise HostError("the server removed an automation that is not there")
        if trigger is not None:
            kept = [
                entry
                for entry in state.deleted
                if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS and cast(Row, entry["trigger"])["id"] != ident
            ]
            removed: Row = {"at": now, "trigger": dict(trigger)}
            state.deleted = [*kept, removed][-MAX_DELETED:]
        await self.save()

    # ---- A batch ----

    async def receive(self, events: list[Row], ack: float, now: float, ask: Ask) -> None:
        """`received`: the cursor moves past what was handled, saved with its records whether or not an event threw."""
        reached = self.state.cursor
        try:
            for at, event in enumerate(events):
                try:
                    await self._handle(at, event, now, ask)
                except QuestionThrew as error:
                    key = cast(str, event["id"])
                    tries = self.failures.get(key, 0) + 1
                    self.failures[key] = tries
                    if tries < POISON_TRIES:
                        raise
                    del self.failures[key]
                    for _, trigger in self._bound(event.get("trigger")):
                        self._record(trigger, event, "rejected", js_slice(f"{POISONED}{error}", 0, 300))
                reached = cast(float, event["seq"])
            reached = max(reached, ack)
        except QuestionThrew:
            await self._acked(reached)
            raise
        await self._acked(reached)

    async def _acked(self, cursor: float) -> None:
        await self.save(cursor)
        self.state.cursor = cursor

    def _bound(self, remote: object) -> list[tuple[int, Row]]:
        if not js_truthy(remote):
            return []
        return [
            (at, one)
            for at, one in enumerate(self.state.triggers)
            if cast(Row, one["remote"]).get("triggerId") == remote
        ]

    async def _handle(self, at: int, event: Row, now: float, ask: Ask) -> None:
        kind = event["kind"]
        if kind == "account_expired":
            account = event.get("account")
            for trigger in [one for one in self.state.triggers if one["accountId"] == account]:
                self._set_problem(trigger, now)
            return
        if kind == "trigger_disabled":
            for _, trigger in self._bound(event.get("trigger")):
                self._set_problem(trigger, now)
            return
        for index, trigger in self._bound(event.get("trigger")):
            question: Row = {"event": at, "trigger": index}
            if not js_truthy(trigger["enabled"]):
                self._record(trigger, event, "skipped", "paused")
                continue
            if _answer(await ask("bot-state", question), "bot-state", "state", str) == "missing":
                self._record(trigger, event, "rejected", "its bot was deleted")
                continue
            # Without a filter, or where the app filtered at its source, every event matches.
            filtered = js_truthy(trigger.get("filter", UNDEFINED)) and trigger["app"] != GMAIL_APP
            if filtered and not _answer(await ask("matches", question), "matches", "matches", bool):
                trigger["filtered"] = cast(float, trigger["filtered"]) + 1
                self._record(trigger, event, "filtered", "did not match the filter")
                continue
            seen = _answer(await ask("receipt", question), "receipt", "run", str, optional=True)
            if seen is not None:
                self._record(trigger, event, "duplicate", run=seen)
                continue
            joined = _answer(await ask("merge", question), "merge", "run", str, optional=True)
            run = joined
            if run is None:
                pending = cast(float, _answer(await ask("pending", question), "pending", "pending", (int, float)))
                if pending >= DEFAULT_MAX_PENDING_RUNS:
                    self._count_skipped(trigger, now)
                    reason = f"it already had {DEFAULT_MAX_PENDING_RUNS} runs waiting"
                    self._record(trigger, event, "skipped", reason)
                    continue
                run = _answer(await ask("enqueue", question), "enqueue", "run", str)
            trigger["received"] = cast(float, trigger["received"]) + 1
            trigger["lastEventAt"] = event["receivedAt"]
            trigger["lastRunId"] = run
            problem = trigger.get("problem")
            if isinstance(problem, dict) and cast(Row, problem)["kind"] == "reconnect" and kind == "message":
                del trigger["problem"]
            self._record(trigger, event, "started" if joined is None else "joined", run=run)

    def _count_skipped(self, trigger: Row, now: float) -> None:
        day = iso_ms(math.trunc(now))[:10]
        skipped = trigger.get("skipped")
        current: Row = (
            cast(Row, skipped)
            if isinstance(skipped, dict) and cast(Row, skipped)["day"] == day
            else {"day": day, "dailyLimit": 0, "queueFull": 0, "expired": 0, "tooMany": 0}
        )
        trigger["skipped"] = {**current, "tooMany": cast(float, current["tooMany"]) + 1}

    def _set_problem(self, trigger: Row, now: float) -> None:
        trigger["problem"] = {"kind": "reconnect", "at": now}
        self._emit(trigger)

    def _record(self, trigger: Row, event: Row, outcome: str, reason: str | None = None, run: object = None) -> None:
        attempt: Row = {
            "id": str(uuid.uuid4()),
            "triggerId": trigger["id"],
            "eventId": js_slice(cast(str, event["id"]), 0, 200),
            "at": event["receivedAt"],
            "outcome": outcome,
        }
        for key, value in (("reason", reason), ("runId", run), ("preview", event.get("preview"))):
            if js_truthy(value):
                attempt[key] = value
        attempts = self.state.attempts
        attempts.append(attempt)
        del attempts[: max(0, len(attempts) - MAX_ATTEMPTS)]
        self.frames.append({"kind": "app-trigger.attempt", "botId": trigger["botId"], "attempt": attempt})
        self._emit(trigger)

    def _emit(self, trigger: Row) -> None:
        # The record as it is now: a later event of the batch changes it again.
        self.frames.append({"kind": "app-trigger", "botId": trigger["botId"], "trigger": public(trigger)})
