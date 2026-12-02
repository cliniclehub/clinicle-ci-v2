"""webhooks.json owned by this app: the port of be/ai/server/webhooks.ts's state and decisions (Slice 7e).

While the group `automation-webhooks` is on, the Node server builds no WebhookManager. It keeps the 8800 listener,
every secret (webhook-key, plaintext secrets and their check), the input checks of a new or changed webhook, the
prompts, the posts and the routine runs, and asks this store for every state change (python-app/webhooks-owner.ts).
Each method is the TypeScript method of the same name, its steps in the same order:

- The file is `JSON.stringify({version, webhooks, deliveries, attempts, deleted}, null, 2)`, each record's keys in the
  order TypeScript holds them (zod's order after a load, creation order after), written by atomic.ts's temp file, fsync
  and rename at 0600.
- A file that cannot be read or is not what the schema takes loads as nothing and is never overwritten; changes are 503.
- A run is enqueued (the server commits routines.json) before its receipt is saved here, so a stop between the two is a
  duplicate on retry.
- A change a person asked for that cannot be saved is not made; a pause, a delete, a gone bot's webhooks and what a
  delivery already did stay in memory, as in TypeScript's manager (`saveOr`).

Nothing here sees a secret, a key or a payload: a delivery brings the preview TypeScript keeps, its event name and
content type, and the payload filter's verdict. The clock is the server's: every operation is given its `Date.now()`.
Runs, posts and cancellations are asked of the server through `Ask`.
"""

from __future__ import annotations

import errno
import math
import re
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from ..core.host import HostError
from ..core.jscompat import (
    UNDEFINED,
    JsonSyntaxError,
    js_json_dumps,
    js_json_loads,
    js_keys,
    js_number,
    js_slice,
    js_truthy,
)
from .webhooks import DEFAULT_MAX_PENDING_RUNS, RATE_LIMIT, RATE_WINDOW_MS, Failed

Row = dict[str, object]

MAX_DELIVERIES: Final = 2_000
RESTORE_WINDOW_MS: Final = 7 * 24 * 60 * 60_000
MAX_DELETED: Final = 50
MAX_ATTEMPTS: Final = 2_000
UNAUTHORIZED_REASON: Final = "Invalid webhook URL or secret"
UNAUTHORIZED_BURST_MS: Final = 15 * 60_000
UNREADABLE: Final = "Saved webhooks could not be read. Repair webhooks.json before changing them."
_COUNTED: Final = re.compile(r"\(([0-9]+) requests\)\Z")
_HASH: Final = re.compile(r"[a-f0-9]{64}")
_SAFE: Final = 2**53 - 1


class QuestionThrew(RuntimeError):
    """The server's own step threw (as the TypeScript callback would), with its status when it had one."""

    def __init__(self, message: str, status: int | None) -> None:
        super().__init__(message)
        self.status = status


# `ask(call, question)`: the server's answer; raises QuestionThrew where its step threw.
Ask = Callable[[str, Row], Awaitable[Row]]


# ---- The file as webhooks.ts reads it (zod strips unknown keys and keeps its own key order) ----

Check = Callable[[object], object]
_INVALID: Final = object()


def _string(value: object) -> object:
    return value if isinstance(value, str) else _INVALID


def _filled(value: object) -> object:
    return value if isinstance(value, str) and value else _INVALID


def _boolean(value: object) -> object:
    return value if isinstance(value, bool) else _INVALID


def _stamp(value: object) -> object:
    """`z.number().finite().nonnegative()`."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return _INVALID
    return value if (isinstance(value, int) or math.isfinite(value)) and value >= 0 else _INVALID


def _whole(low: int, high: int) -> Check:
    def check(value: object) -> object:
        if isinstance(value, bool) or not isinstance(value, int | float):
            return _INVALID
        if not (isinstance(value, int) or value.is_integer()):
            return _INVALID
        return value if low <= value <= high else _INVALID

    return check


def _one_of(*allowed: str) -> Check:
    return lambda value: value if isinstance(value, str) and value in allowed else _INVALID


def _list(item: Check, longest: int | None = None) -> Check:
    def check(value: object) -> object:
        if not isinstance(value, list):
            return _INVALID
        items = [item(one) for one in cast(list[object], value)]
        if any(one is _INVALID for one in items) or (longest is not None and len(items) > longest):
            return _INVALID
        return items

    return check


def _payload_filter(value: object) -> object:
    """`z.record(z.string().max(200), z.string().max(200))` with at most 10 fields; zod counts code points."""
    if not isinstance(value, dict):
        return _INVALID
    found = cast(Row, value)
    out: Row = {}
    for key in js_keys(found):
        if key == "__proto__":
            continue
        word = found[key]
        if len(key) > 200 or not isinstance(word, str) or len(word) > 200:
            return _INVALID
        out[key] = word
    return out if len(out) <= 10 else _INVALID


# (key, check, mode): "req", "opt", or "catch" (`.optional().catch(undefined)`: an invalid value reads as undefined).
Shape = Sequence[tuple[str, Check, str]]


def _object(shape: Shape) -> Check:
    def check(value: object) -> object:
        if not isinstance(value, dict):
            return _INVALID
        found = cast(Row, value)
        out: Row = {}
        for key, rule, mode in shape:
            if key not in found:
                if mode == "req":
                    return _INVALID
                continue
            parsed = rule(found[key])
            if parsed is _INVALID:
                if mode != "catch":
                    return _INVALID
                parsed = UNDEFINED
            out[key] = parsed
        return out

    return check


_SAMPLE: Final = _object(
    (
        ("receivedAt", _stamp, "req"),
        ("eventName", _string, "opt"),
        ("contentType", _string, "opt"),
        ("preview", _string, "req"),
    )
)
_WEBHOOK: Final = _object(
    (
        ("id", _filled, "req"),
        ("endpointId", _filled, "req"),
        ("name", _string, "req"),
        ("prompt", _string, "req"),
        ("botId", _filled, "req"),
        ("runOn", _one_of("maus", "cloud"), "req"),
        ("delivery", _one_of("run", "post"), "opt"),
        ("groupId", _filled, "opt"),
        ("enabled", _boolean, "req"),
        ("createdAt", _stamp, "req"),
        ("updatedAt", _stamp, "req"),
        ("lastReceivedAt", _stamp, "opt"),
        ("lastRunId", _string, "opt"),
        ("resultsThreadId", _filled, "opt"),
        ("deliveryCount", _whole(0, _SAFE), "req"),
        ("verificationPending", _boolean, "opt"),
        ("verifiedAt", _stamp, "opt"),
        ("verificationSample", _SAMPLE, "opt"),
        ("eventTypes", _list(_string, 20), "opt"),
        ("payloadFilter", _payload_filter, "catch"),
        ("maxPendingRuns", _whole(1, 50), "catch"),
        ("sameConversation", _boolean, "catch"),
        ("secretHash", lambda value: value if isinstance(value, str) and _HASH.fullmatch(value) else _INVALID, "req"),
        ("sealedSecret", _filled, "opt"),
    )
)
_RECEIPT: Final = _object(
    (("key", _filled, "req"), ("runId", _filled, "req"), ("threadId", _filled, "opt"), ("at", _stamp, "req"))
)
_ATTEMPT: Final = _object(
    (
        ("id", _filled, "req"),
        ("webhookId", _filled, "req"),
        ("receivedAt", _stamp, "req"),
        ("outcome", _one_of("accepted", "captured", "duplicate", "ignored", "rejected"), "req"),
        ("statusCode", _whole(100, 599), "req"),
        ("eventName", _string, "opt"),
        ("preview", _string, "opt"),
        ("deliveryId", _string, "opt"),
        ("runId", _string, "opt"),
        ("threadId", _string, "opt"),
        ("reason", _string, "opt"),
    )
)
_FILE: Final = _object(
    (
        (
            "version",
            lambda value: value if not isinstance(value, bool) and value == 1 else _INVALID,
            "req",
        ),
        ("webhooks", _list(_WEBHOOK), "req"),
        ("deliveries", _list(_RECEIPT), "req"),
        ("attempts", _list(_ATTEMPT), "opt"),
        ("deleted", _list(_object((("at", _stamp, "req"), ("webhook", _WEBHOOK, "req")))), "opt"),
    )
)


@dataclass
class State:
    webhooks: list[Row] = field(default_factory=list[Row])
    deliveries: list[Row] = field(default_factory=list[Row])
    attempts: list[Row] = field(default_factory=list[Row])
    deleted: list[Row] = field(default_factory=list[Row])
    # Saves are refused while set, so an empty state never overwrites an unreadable file.
    unreadable: bool = False


def parse_state(text: str, now: float) -> State:
    """The constructor's read of the file's text."""
    try:
        # schema.ts parseJson drops one byte-order mark before JSON.parse.
        parsed = _FILE(js_json_loads(text.removeprefix("\ufeff")))
    except JsonSyntaxError:
        return State(unreadable=True)
    if parsed is _INVALID:
        return State(unreadable=True)
    found = cast(Row, parsed)
    return State(
        webhooks=cast(list[Row], found["webhooks"]),
        deliveries=cast(list[Row], found["deliveries"])[-MAX_DELIVERIES:],
        attempts=cast(list[Row], found.get("attempts", []))[-MAX_ATTEMPTS:],
        deleted=[
            entry
            for entry in cast(list[Row], found.get("deleted", []))
            if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS
        ],
    )


def read_state(path: Path, now: float) -> State:
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return State()
    except OSError:
        return State(unreadable=True)
    return parse_state(data.decode("utf-8", "replace"), now)


def file_text(state: State) -> str:
    whole = {
        "version": 1,
        "webhooks": state.webhooks,
        "deliveries": state.deliveries,
        "attempts": state.attempts,
        "deleted": state.deleted,
    }
    return cast(str, js_json_dumps(whole, indent=2))


def public(trigger: Row) -> Row:
    """publicTrigger: the record without its secret's hash and seal."""
    return {key: value for key, value in trigger.items() if key not in ("secretHash", "sealedSecret")}


def _put_back(record: Row, before: Row) -> None:
    """The record's fields as `before` held them, in their order and in the same object: a room post under way holds
    it."""
    record.clear()
    record.update(before)


def build_attempt(webhook: object, event: Mapping[str, object], details: Row, now: float, attempt_id: str) -> Row:
    attempt: Row = {
        "id": attempt_id,
        "webhookId": webhook,
        "receivedAt": now,
        "outcome": details["outcome"],
        "statusCode": details["statusCode"],
    }
    name, preview = event.get("eventName"), event.get("preview")
    if js_truthy(name):
        attempt["eventName"] = js_slice(cast(str, name), 0, 200)
    if preview is not None:
        attempt["preview"] = preview
    if js_truthy(details.get("deliveryId")):
        attempt["deliveryId"] = js_slice(cast(str, details["deliveryId"]), 0, 200)
    for key in ("runId", "threadId", "reason"):
        if js_truthy(details.get(key)):
            attempt[key] = details[key]
    return attempt


def _answer(answer: Row, call: str, key: str, kind: type | tuple[type, ...], optional: bool = False) -> object:
    value = answer.get(key)
    if value is None and optional and key in answer:
        return None
    if not isinstance(value, kind) or (isinstance(value, bool) and kind is not bool):
        raise HostError(f"the server answered {call} with no {key}")
    return value


# ---- The manager ----

Save = Callable[[State], Awaitable[None]]


class WebhooksStore:
    """The records in memory and every change to them. One operation at a time (the caller's lock)."""

    def __init__(self, state: State, save: Save) -> None:
        self.state = state
        self._write = save
        # In memory only, so a restart starts it again, as TypeScript's.
        self.rate: dict[str, list[float]] = {}
        # The record each room post under way was admitted for, by its receipt's key.
        self.posting: dict[str, Row] = {}
        # The frames of this operation, in the order TypeScript emits them.
        self.frames: list[Row] = []

    async def save(self) -> None:
        if not self.state.unreadable:
            await self._write(self.state)

    async def _save_or(self, undo: Callable[[], object]) -> None:
        """`saveOr`: a change a person asked for that cannot be saved is not made."""
        try:
            await self.save()
        except Exception:
            undo()
            raise

    def _assert_writable(self) -> None:
        if self.state.unreadable:
            raise Failed(503, UNREADABLE)

    def _emit(self, trigger: Row) -> None:
        self.frames.append({"kind": "webhook", "webhook": trigger})

    def _emit_deleted(self, webhook: object) -> None:
        self.frames.append({"kind": "webhook.deleted", "webhookId": webhook})

    def _find(self, webhook: object) -> Row | None:
        return next((one for one in self.state.webhooks if one["id"] == webhook), None)

    def _append(self, webhook: object, event: Mapping[str, object], details: Row, now: float) -> Row:
        attempt = build_attempt(webhook, event, details, now, str(uuid.uuid4()))
        attempts = self.state.attempts
        attempts.append(attempt)
        del attempts[: max(0, len(attempts) - MAX_ATTEMPTS)]
        self.frames.append({"kind": "webhook.attempt", "attempt": attempt})
        return attempt

    def _receipt(self, receipt: Row) -> None:
        deliveries = self.state.deliveries
        deliveries.append(receipt)
        del deliveries[: max(0, len(deliveries) - MAX_DELIVERIES)]

    @staticmethod
    def _delivered(trigger: Row, at: float, run: object = None) -> None:
        trigger["lastReceivedAt"] = at
        if run is not None:
            trigger["lastRunId"] = run
        trigger["deliveryCount"] = cast(float, trigger["deliveryCount"]) + 1
        trigger["updatedAt"] = at

    async def create(self, record: Row) -> Row:
        self._assert_writable()
        if _WEBHOOK(record) is _INVALID:
            raise HostError("the server sent a webhook the file cannot hold")
        self.state.webhooks.insert(0, record)
        await self._save_or(lambda: self.state.webhooks.pop(0))
        self._emit(record)
        return public(record)

    async def patch(self, patch: Row, ask: Ask) -> Row | None:
        """`update`, and `adopt` of a webhook already here: the fields the server removed, set and cleared."""
        self._assert_writable()
        trigger = self._find(patch["id"])
        if trigger is None:
            return None
        before = dict(trigger)
        for key in cast(list[str], patch.get("drop", [])):
            trigger.pop(key, None)
        trigger.update(cast(Row, patch["assign"]))
        for key in cast(list[str], patch.get("unset", [])):
            trigger[key] = UNDEFINED
        for key in cast(list[str], patch.get("thenDrop", [])):
            trigger.pop(key, None)
        if patch.get("cancel") is True:
            await ask("cancel-queued", {"webhookId": trigger["id"]})
        # A pause only takes away: it stays, saved or not.
        await self._save_or(lambda: None if patch.get("cancel") is True else _put_back(trigger, before))
        self._emit(trigger)
        return public(trigger)

    async def remove(self, webhook: str, now: float, ask: Ask) -> bool:
        self._assert_writable()
        state = self.state
        trigger = self._find(webhook)
        if trigger is None:
            return False
        state.webhooks.remove(trigger)
        kept = [
            entry
            for entry in state.deleted
            if cast(float, entry["at"]) >= now - RESTORE_WINDOW_MS and cast(Row, entry["webhook"])["id"] != webhook
        ]
        removed: Row = {"at": now, "webhook": trigger}
        state.deleted = [*kept, removed][-MAX_DELETED:]
        prefix = f"{trigger['endpointId']}:"
        state.deliveries = [one for one in state.deliveries if not cast(str, one["key"]).startswith(prefix)]
        state.attempts = [one for one in state.attempts if one["webhookId"] != webhook]
        self.rate.pop(cast(str, trigger["endpointId"]), None)
        await ask("cancel-queued", {"webhookId": webhook})
        await self.save()
        self._emit_deleted(webhook)
        return True

    async def restore(self, webhook: str, now: float, ask: Ask) -> Row | None:
        self._assert_writable()
        state = self.state
        entry = next(
            (
                one
                for one in state.deleted
                if cast(Row, one["webhook"])["id"] == webhook and cast(float, one["at"]) >= now - RESTORE_WINDOW_MS
            ),
            None,
        )
        if entry is None:
            return None
        gone = cast(Row, entry["webhook"])
        if any(one["id"] == webhook or one["endpointId"] == gone["endpointId"] for one in state.webhooks):
            return None
        answer = await ask("bot-state", {"botId": gone["botId"]})
        if _answer(answer, "bot-state", "state", str) == "missing":
            raise Failed(410, "The assigned bot no longer exists")
        trigger: Row = {**gone, "updatedAt": now}
        deleted = state.deleted
        state.deleted = [one for one in deleted if one is not entry]
        state.webhooks.insert(0, trigger)

        def undo() -> None:
            state.webhooks.pop(0)
            state.deleted = deleted

        await self._save_or(undo)
        self._emit(trigger)
        return public(trigger)

    async def rotate(self, webhook: str, secret_hash: str, sealed: str, now: float) -> Row | None:
        self._assert_writable()
        trigger = self._find(webhook)
        if trigger is None:
            return None
        before = dict(trigger)
        trigger["secretHash"] = secret_hash
        trigger["sealedSecret"] = sealed
        trigger["updatedAt"] = now
        await self._save_or(lambda: _put_back(trigger, before))
        self._emit(trigger)
        return public(trigger)

    async def remove_for_bot(self, bot: str, ask: Ask) -> None:
        state = self.state
        gone = [one for one in state.webhooks if one["botId"] == bot]
        if not gone and not any(cast(Row, entry["webhook"])["botId"] == bot for entry in state.deleted):
            return
        self._assert_writable()
        ids = {cast(str, one["id"]) for one in gone}
        prefixes = tuple(f"{one['endpointId']}:" for one in gone)
        state.webhooks = [one for one in state.webhooks if one["id"] not in ids]
        state.deleted = [entry for entry in state.deleted if cast(Row, entry["webhook"])["botId"] != bot]
        state.attempts = [one for one in state.attempts if one["webhookId"] not in ids]
        state.deliveries = [one for one in state.deliveries if not cast(str, one["key"]).startswith(prefixes)]
        for trigger in gone:
            self.rate.pop(cast(str, trigger["endpointId"]), None)
            await ask("cancel-queued", {"webhookId": trigger["id"]})
        await self.save()
        for trigger in gone:
            self._emit_deleted(trigger["id"])

    # ---- Deliveries ----

    async def deliver(self, delivery: Row, ask: Ask) -> Row:
        """`receive` and `test` from the point the server has found the webhook and checked its secret."""
        trigger = self._find(delivery["id"])
        if trigger is None or trigger["endpointId"] != delivery["endpointId"]:
            raise Failed(401, UNAUTHORIZED_REASON)
        by_person = delivery["byPerson"] is True
        event = cast(Row, delivery["event"])
        now = cast(float, delivery["now"])
        if (
            not by_person
            and delivery.get("again") is not True
            and js_truthy(trigger.get("verificationPending", UNDEFINED))
            and not js_truthy(trigger["enabled"])
        ):
            return await self._capture(trigger, delivery, event, now)
        try:
            return await self._deliver(trigger, delivery, event, by_person, now, ask)
        except (Failed, QuestionThrew, OSError) as error:
            if not by_person:
                await self._reject(trigger["id"], event, error, now)
            raise

    async def _reject(self, webhook: object, event: Row, error: Exception, now: float) -> None:
        status = error.status if isinstance(error, Failed | QuestionThrew) else None
        await self.record_rejected(webhook, 500 if status is None else status, error_message(error), event, now)

    async def record_rejected(self, webhook: object, status: object, reason: str, event: Row, now: float) -> None:
        details: Row = {
            "outcome": "rejected",
            "statusCode": status,
            "reason": js_slice(reason, 0, 500),
            "deliveryId": event.get("deliveryId"),
        }
        self._append(webhook, event, details, now)
        await self.save()

    async def _ignore(self, trigger: Row, delivery: Row, event: Row, reason: str, now: float) -> Row:
        delivery_id = delivery["requested"] or delivery["freshId"]
        details: Row = {"outcome": "ignored", "statusCode": 202, "deliveryId": delivery_id, "reason": reason}
        self._append(trigger["id"], event, details, now)
        await self.save()
        return {"deliveryId": delivery_id, "duplicate": False, "ignored": True}

    async def _admit(
        self, trigger: Row, delivery: Row, event: Row, by_person: bool, now: float, ask: Ask
    ) -> tuple[str, Row | None]:
        """Everything a delivery must clear before it can touch anything. The id to deliver under, or the finished
        receipt of an ignored or duplicate event."""
        if not js_truthy(trigger["enabled"]) and not by_person:
            raise Failed(409, "This webhook is paused")
        state = _answer(await ask("bot-state", {}), "bot-state", "state", str)
        if state == "missing":
            raise Failed(410, "The assigned MAUS no longer exists")
        allowed = cast(list[object], trigger.get("eventTypes") or [])
        name = event.get("eventName")
        if allowed and (not js_truthy(name) or name not in allowed):
            reason = f"Event type “{name}” is not enabled" if js_truthy(name) else "Event type is missing"
            return "", await self._ignore(trigger, delivery, event, reason, now)
        # The server looks for no unmatched field in the person's own test.
        found = cast("Row | None", delivery.get("filter"))
        if found is not None:
            if "threw" in found:
                raise QuestionThrew(str(found["threw"]), None)
            reason = f"Field “{found['field']}” does not match the payload filter"
            return "", await self._ignore(trigger, delivery, event, reason, now)

        requested = cast(str, delivery["requested"])
        if requested:
            key = f"{trigger['endpointId']}:{requested}"
            committed = _answer(await ask("find-run", {}), "find-run", "run", str, optional=True)
            run = (
                committed
                if committed is not None
                else next((one["runId"] for one in self.state.deliveries if one["key"] == key), None)
            )
            if run is not None:
                details: Row = {
                    "outcome": "duplicate",
                    "statusCode": 202,
                    "deliveryId": requested,
                    "runId": run,
                    "reason": "Duplicate delivery ignored",
                }
                self._append(trigger["id"], event, details, now)
                await self.save()
                return "", {"runId": run, "deliveryId": requested, "duplicate": True}
            if delivery.get("inFlight") is True:
                raise Failed(409, "This delivery is still being posted; retry shortly")

        limit = trigger.get("maxPendingRuns", UNDEFINED)
        limit = DEFAULT_MAX_PENDING_RUNS if limit is UNDEFINED or limit is None else cast(float, limit)
        pending = cast(float, _answer(await ask("pending-runs", {}), "pending-runs", "pending", (int, float)))
        if pending >= limit:
            tasks = "task" if pending == 1 else "tasks"
            raise Failed(
                429,
                f"This webhook already has {js_number(pending)} unfinished {tasks} (its limit is {js_number(limit)}). "
                'Retry after one finishes, or raise "Unfinished tasks at once" in the webhook\'s settings.',
            )
        endpoint = cast(str, trigger["endpointId"])
        recent = [at for at in self.rate.get(endpoint, []) if now - at < RATE_WINDOW_MS]
        if len(recent) >= RATE_LIMIT:
            raise Failed(429, "Webhook rate limit exceeded")
        recent.append(now)
        self.rate[endpoint] = recent
        return requested or cast(str, delivery["freshId"]), None

    async def _deliver(self, trigger: Row, delivery: Row, event: Row, by_person: bool, now: float, ask: Ask) -> Row:
        delivery_id, receipt = await self._admit(trigger, delivery, event, by_person, now, ask)
        if receipt is not None:
            return receipt
        key = f"{trigger['endpointId']}:{delivery_id}"
        if trigger.get("delivery") == "post" and js_truthy(trigger.get("groupId", UNDEFINED)):
            if delivery.get("canRoom") is not True:
                raise Failed(503, "This server cannot post webhook messages to rooms")
            # The server posts it, then asks for its record (`room_done`).
            self.posting[key] = trigger
            return {"room": {"deliveryId": delivery_id}}
        run: object = None
        reason: str | None = None
        if trigger.get("delivery") == "post":
            # Never fall through to a task run.
            answer = await ask("resolve-thread", {})
            thread = _answer(answer, "resolve-thread", "threadId", str, optional=True)
            if not thread:
                raise Failed(503, "This server could not resolve a destination thread for this delivery")
            if thread != trigger.get("resultsThreadId", UNDEFINED):
                trigger["resultsThreadId"] = thread
                trigger["updatedAt"] = now
            await ask("post", {})
            reason = "Posted to chat (no task run)"
        else:
            run = _answer(await ask("enqueue", {}), "enqueue", "run", str)
        self._receipt({"key": key, "runId": "post" if run is None else run, "at": now})
        self._delivered(trigger, now, run)
        details: Row = {
            "outcome": "accepted",
            "statusCode": 202,
            "deliveryId": delivery_id,
            "runId": run,
            "reason": reason,
        }
        self._append(trigger["id"], event, details, now)
        await self.save()
        self._emit(trigger)
        answered: Row = {"deliveryId": delivery_id, "duplicate": False}
        return answered if run is None else {"runId": run, **answered}

    async def _capture(self, trigger: Row, delivery: Row, event: Row, now: float) -> Row:
        delivery_id = delivery["requested"] or delivery["freshId"]
        trigger["verificationPending"] = False
        trigger["verifiedAt"] = now
        trigger["lastReceivedAt"] = now
        trigger["updatedAt"] = now
        sample: Row = {"receivedAt": now, "preview": event.get("preview")}
        for key in ("eventName", "contentType"):
            if js_truthy(event.get(key)):
                sample[key] = js_slice(cast(str, event[key]), 0, 200)
        trigger["verificationSample"] = sample
        details: Row = {
            "outcome": "captured",
            "statusCode": 202,
            "deliveryId": delivery_id,
            "reason": "Test event captured; enable the webhook to start MAUS tasks",
        }
        self._append(trigger["id"], event, details, now)
        await self.save()
        self._emit(trigger)
        return {"deliveryId": delivery_id, "duplicate": False, "captured": True}

    async def room_done(self, done: Row) -> Row | None:
        """The end of `deliverRoom`: the receipt of a posted message, or the refusal of one that failed."""
        event = cast(Row, done["event"])
        now = cast(float, done["now"])
        webhook = done["id"]
        key = f"{done['endpointId']}:{done['deliveryId']}"
        admitted = self.posting.pop(key, None)
        if done["ok"] is not True:
            await self.record_rejected(webhook, done["status"], cast(str, done["message"]), event, now)
            return None
        delivery_id, at, thread = cast(str, done["deliveryId"]), cast(float, done["at"]), done["threadId"]
        result: Row = {"threadId": thread, "deliveryId": delivery_id, "duplicate": False}
        # Sent again after a reply that never arrived: recorded already.
        if any(one["key"] == key and one["at"] == at for one in self.state.deliveries):
            return result
        # TypeScript changes the record it admitted, wherever that has gone since (deleted, or with its bot). An app
        # started since the post began looks it up, and takes the server's copy of one gone for good.
        trigger = (
            admitted
            or self._find(webhook)
            or next(
                (
                    cast(Row, entry["webhook"])
                    for entry in self.state.deleted
                    if cast(Row, entry["webhook"])["id"] == webhook
                ),
                None,
            )
        )
        if trigger is None:
            if _WEBHOOK(done["snapshot"]) is _INVALID:
                raise HostError("the server sent a webhook the file cannot hold")
            trigger = cast(Row, done["snapshot"])
        try:
            self._receipt({"key": key, "runId": "post", "threadId": thread, "at": at})
            self._delivered(trigger, at)
            count = cast(int, done["attachments"])
            noun = "attachment" if count == 1 else "attachments"
            details: Row = {
                "outcome": "accepted",
                "statusCode": 202,
                "deliveryId": delivery_id,
                "threadId": thread,
                "reason": f"Posted to the room with {count} {noun} (no task run)"
                if count
                else "Posted to the room (no task run)",
            }
            self._append(webhook, event, details, now)
            await self.save()
        except OSError as error:
            await self._reject(webhook, event, error, now)
            raise
        self._emit(trigger)
        return result

    def record_unauthorized(self, webhook: str, count: int, event: Row, now: float) -> None:
        """`recordUnauthorized`, `count` requests at once. Saved with the next real change."""
        if self._find(webhook) is None:
            return
        attempts = self.state.attempts
        at = next((i for i in range(len(attempts) - 1, -1, -1) if attempts[i]["webhookId"] == webhook), -1)
        burst = None if at == -1 else attempts[at]
        fresh = (
            burst is None
            or burst["outcome"] != "rejected"
            or burst["statusCode"] != 401
            or now - cast(float, burst["receivedAt"]) > UNAUTHORIZED_BURST_MS
        )
        if burst is not None and not fresh:
            counted = _COUNTED.search(cast(str, burst.get("reason") or ""))
            count += int(counted[1]) if counted else 1
        reason = f"{UNAUTHORIZED_REASON} ({count} requests)" if count > 1 else UNAUTHORIZED_REASON
        details: Row = {
            "outcome": "rejected",
            "statusCode": 401,
            "reason": reason,
            "deliveryId": event.get("deliveryId"),
        }
        if burst is None or fresh:
            self._append(webhook, event, details, now)
            return
        attempt = build_attempt(webhook, event, details, now, cast(str, burst["id"]))
        attempts[at] = attempt
        self.frames.append({"kind": "webhook.attempt", "attempt": attempt})


def error_message(error: Exception) -> str:
    """What a refused delivery's record says: the thrown message, or the save's error code."""
    if isinstance(error, OSError):
        return f"{errno.errorcode.get(error.errno or 0, 'unknown')}: webhooks.json could not be saved"
    return str(error)
