"""waits.json owned by this app: the port of be/ai/server/waits.ts's state and decisions (Slice 7d).

While the group `automation-waits` is on, the Node server builds no WaitManager: it keeps the timer, the probes (the
SSRF-guarded page fetch, file stats, `ps`), the posts, the cards and the follow-up runs, and asks this store for every
state change (python-app/waits-owner.ts). Each method is the TypeScript method of the same name, its steps in the same
order:

- The file is `JSON.stringify({version: 1, waits}, null, 2)`, each record's keys in the order TypeScript holds them
  (zod's order after a load, creation order after a create), written by atomic.ts's temp file, fsync and rename at 0600.
- A missing file is no waits. One that is there and cannot be read (no JSON, not what the schema takes, any record
  of it) is damaged, as TypeScript's manager takes it: nothing is read from it or written over it, and a new wait is
  refused. One difference: a file only this runtime cannot parse (nested past CPython's limit) refuses every operation,
  since Node would have read it.
- `settle` saves the endings before anything is posted; a posted wait's follow-up run is asked for while the wait is
  still saved, then it is removed and saved, and its card settled. A stop before the removal posts nothing twice and
  asks for the follow-up again, which the server's receipt for the wait's id answers with the same run (7 days).
- A failed save inside a commit restores the list and every record; a failed save elsewhere leaves memory changed.

The clock is the server's: every operation that reads it is given the server's `Date.now()`. Nothing here posts, probes
or enqueues: those are asked of the server through `WaitHost`.
"""

from __future__ import annotations

import copy
import errno
import math
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Protocol, cast

from ..core.host import HostError
from ..core.jscompat import JsonSyntaxError, iso_ms, js_json_dumps, js_json_loads, js_number, js_round, js_truthy
from .waits import HOUR_MS, interval

Row = dict[str, object]

PER_BOT: Final = 10
TOTAL: Final = 50
DEFAULT_HOURS: Final = 24
UNREADABLE_WAITS: Final = "Saved waits could not be read. Repair waits.json before changing them."
NO_PROCESS_LIST: Final = (
    "This computer can't list its programs, so a program wait can't work here. Wait for a file or a page instead."
)
_PAGES: Final = frozenset({"url_contains", "url_missing"})
_STATUSES: Final = ("fired", "expired", "stopped")
_MAX_TIME_MS: Final = 8.64e15


class Unreadable(RuntimeError):
    """A file Node would parse and this runtime cannot: nothing may be read from it or written over it."""


class Damaged(RuntimeError):
    """A file that is there and holds no waits this server can read: it is kept as it is, never written over."""


class HostThrew(RuntimeError):
    """The server's own step threw (as the TypeScript callback would): the caller handles it as TypeScript does."""


class InvalidTime(ValueError):
    """`new Date(ms).toISOString()` of a time out of range: RangeError("Invalid time value")."""


class WaitHost(Protocol):
    """The TypeScript manager's callbacks, answered by the server."""

    async def post(self, wait: Row, notice: Row) -> bool:
        """False while the chat is busy. Raises HostThrew where the TypeScript `post` threw."""
        ...

    async def follow_up(self, wait: Row) -> None: ...

    async def settle_card(self, wait: Row, how: str) -> None: ...

    async def show_card(self, wait: Row) -> str | None:
        """The card's message id. Raises HostThrew where the TypeScript `showCard` threw."""
        ...


@dataclass(eq=False)
class Wait:
    """One record, and the number this process knows it by (two records of a hand-edited file may share an id)."""

    serial: int
    data: Row


# ---- The file as waits.ts reads it (zod strips unknown keys and keeps its own key order) ----


def _string(value: object) -> bool:
    return isinstance(value, str)


def _number(value: object) -> bool:
    """`z.number()`: finite numbers only."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return isinstance(value, int) or math.isfinite(value)


def _boolean(value: object) -> bool:
    return isinstance(value, bool)


Check = Callable[[object], bool]


def _shape(value: object, fields: Sequence[tuple[str, Check]]) -> Row | None:
    if not isinstance(value, dict):
        return None
    found = cast(Row, value)
    out: Row = {}
    for key, check in fields:
        if key not in found or not check(found[key]):
            return None
        out[key] = found[key]
    return out


def _stamp(value: object) -> Row | None:
    return _shape(value, (("size", _number), ("mtimeMs", _number)))


def _condition(value: object) -> Row | None:
    if not isinstance(value, dict):
        return None
    found = cast(Row, value)
    kind = found.get("kind")

    def kinds(given: object) -> bool:
        return given == kind

    if kind == "url_contains":
        return _shape(found, (("kind", kinds), ("url", _string), ("text", _string)))
    if kind == "url_missing":
        return _shape(found, (("kind", kinds), ("url", _string), ("text", _string), ("sawText", _boolean)))
    if kind in ("file_exists", "file_missing"):
        return _shape(found, (("kind", kinds), ("path", _string)))
    if kind == "file_changed":
        before = found.get("before")
        if "before" not in found or (before is not None and _stamp(before) is None):
            return None
        shaped = _shape(found, (("kind", kinds), ("path", _string)))
        return None if shaped is None else {**shaped, "before": None if before is None else _stamp(before)}
    if kind in ("process_running", "process_gone"):
        return _shape(found, (("kind", kinds), ("process", _string)))
    if kind == "bot_idle":
        return _shape(found, (("kind", kinds), ("botId", _string), ("botName", _string), ("sawBusy", _boolean)))
    return None


def parse_record(value: object) -> Row | None:
    """`recordSchema.safeParse(value)`: the record as zod returns it, or None."""
    if not isinstance(value, dict):
        return None
    found = cast(Row, value)
    out: Row = {}
    fields: tuple[tuple[str, Check, bool], ...] = (
        ("id", _string, False),
        ("botId", _string, False),
        ("threadId", _string, False),
        ("label", _string, False),
        ("condition", lambda given: _condition(given) is not None, False),
        ("followUp", _string, True),
        ("createdAt", _number, False),
        ("expiresAt", _number, False),
        ("nextCheckAt", _number, False),
        ("errors", _number, False),
        ("cardMessageId", _string, True),
        ("ending", lambda given: _ending(given) is not None, True),
    )
    for key, check, optional in fields:
        if key not in found:
            if optional:
                continue
            return None
        if not check(found[key]):
            return None
        if key == "condition":
            out[key] = _condition(found[key])
        elif key == "ending":
            out[key] = _ending(found[key])
        else:
            out[key] = found[key]
    return out


def _ending(value: object) -> Row | None:
    return _shape(value, (("status", lambda given: given in _STATUSES), ("text", _string)))


def parse_waits(text: str) -> list[Row]:
    """The constructor's read of the file's text. Raises Damaged where TypeScript's manager takes the file as damaged,
    and Unreadable where only this runtime cannot parse it."""
    try:
        parsed = js_json_loads(text)
    except JsonSyntaxError as error:
        if str(error) == "nested too deeply":
            raise Unreadable("waits.json is nested too deeply for this runtime") from error
        raise Damaged("invalid JSON") from error
    found = cast(Row, parsed) if isinstance(parsed, dict) else {}
    version, waits = found.get("version"), found.get("waits")
    if isinstance(version, bool) or version != 1 or not isinstance(waits, list):
        raise Damaged("not what a waits file holds")
    records = [parse_record(candidate) for candidate in cast(list[object], waits)]
    kept = [record for record in records if record is not None]
    if len(kept) != len(records):
        raise Damaged("not what a waits file holds")
    return kept


def read_waits(path: Path) -> list[Row]:
    """`readFileSync(path, "utf8")` parsed; only a missing file is no waits, as the TypeScript constructor's catch."""
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return []
    except OSError as error:
        raise Damaged(errno.errorcode.get(error.errno or 0, "unknown")) from error
    return parse_waits(data.decode("utf-8", "replace"))


def file_text(waits: Sequence[Row]) -> str:
    return cast(str, js_json_dumps({"version": 1, "waits": list(waits)}, indent=2))


# ---- The words (waits.ts) ----


def _text(value: object) -> str:
    """A string in a template, or what JavaScript prints for a value a condition does not hold."""
    return value if isinstance(value, str) else "undefined"


def describe_condition(condition: Mapping[str, object]) -> str:
    kind = condition.get("kind")
    url, text, path = (_text(condition.get(key)) for key in ("url", "text", "path"))
    process, name = _text(condition.get("process")), _text(condition.get("botName"))
    match kind:
        case "url_contains":
            return f"{url} says “{text}”"
        case "url_missing":
            return f"{url} no longer says “{text}”"
        case "file_exists":
            return f"{path} exists"
        case "file_missing":
            return f"{path} is gone"
        case "file_changed":
            return f"{path} changes"
        case "process_running":
            return f"{process} is running"
        case "process_gone":
            return f"{process} has stopped"
        case "bot_idle":
            return f"{name} finishes its work"
        case _:
            return "undefined"


def fired_detail(condition: Mapping[str, object]) -> str:
    kind = condition.get("kind")
    url, text, path = (_text(condition.get(key)) for key in ("url", "text", "path"))
    process, name = _text(condition.get("process")), _text(condition.get("botName"))
    match kind:
        case "url_contains":
            return f"{url} now says “{text}”."
        case "url_missing":
            return f"{url} no longer says “{text}”."
        case "file_exists":
            return f"{path} is there now."
        case "file_missing":
            return f"{path} is gone."
        case "file_changed":
            return f"{path} changed."
        case "process_running":
            return f"{process} is running."
        case "process_gone":
            return f"{process} stopped."
        case "bot_idle":
            return f"{name} finished."
        case _:
            return "undefined"


def _number_of(value: object) -> float:
    return float(cast(float, value))


def _iso(value: object) -> str:
    ms = _number_of(value)
    if not math.isfinite(ms) or abs(ms) > _MAX_TIME_MS:
        raise InvalidTime("Invalid time value")
    return iso_ms(math.trunc(ms))


def wait_list(waits: Sequence[Row]) -> str:
    lines: list[str] = []
    for wait in waits:
        follow = f" · follow_up: {wait['followUp']}" if js_truthy(wait.get("followUp")) else ""
        lines.append(
            f"- {wait['id']} · {wait['label']} · until {describe_condition(cast(Row, wait['condition']))}"
            f" · made {_iso(wait['createdAt'])} · stops {_iso(wait['expiresAt'])}{follow}"
        )
    return "\n".join(lines)


def expired_notice(wait: Mapping[str, object]) -> Row:
    span = (_number_of(wait["expiresAt"]) - _number_of(wait["createdAt"])) / HOUR_MS
    hours: float = js_round(span) if math.isfinite(span) else span
    plural = "" if hours == 1 else "s"
    return {
        "status": "expired",
        "text": f"Stopped waiting for {wait['label']} after {js_number(hours)} hour{plural}.",
    }


# ---- The manager ----

Save = Callable[[str], Awaitable[None]]


class WaitsStore:
    """The records in memory and every change to them. One operation at a time (the caller's lock)."""

    def __init__(
        self, records: Sequence[Row], save: Save, log: Callable[[str], None] = lambda _: None, *, damaged: bool = False
    ) -> None:
        # The file is there and cannot be read: nothing is saved over it.
        self.damaged = damaged
        self._serial = 0
        self.waits: list[Wait] = [self._wrap(record) for record in records]
        self._write = save
        self._log = log
        # A commit happened since the last reply: the server pokes its timer, as TypeScript's commit does.
        self.poke = False

    def _wrap(self, record: Row) -> Wait:
        self._serial += 1
        return Wait(self._serial, record)

    def records(self) -> list[Row]:
        return [wait.data for wait in self.waits]

    async def _save(self) -> None:
        if self.damaged:
            raise Damaged(UNREADABLE_WAITS)
        await self._write(file_text(self.records()))

    async def _commit(self, mutate: Callable[[], None]) -> None:
        before = [copy.deepcopy(wait.data) for wait in self.waits]
        identity = list(self.waits)
        try:
            mutate()
            await self._save()
            self.poke = True
        except BaseException:
            for wait, old in zip(identity, before, strict=True):
                wait.data.clear()
                wait.data.update(old)
            self.waits = identity
            raise

    def _remove(self, gone: Callable[[Wait], bool]) -> None:
        self.waits = [wait for wait in self.waits if not gone(wait)]

    def limit_refusal(self, bot: str, thread: str) -> Row | None:
        mine = [w for w in self.waits if w.data["botId"] == bot and not js_truthy(w.data.get("ending"))]
        if len(mine) >= PER_BOT:
            here = [w for w in mine if w.data["threadId"] == thread]
            others = len(mine) - len(here)
            full = f"You already keep {PER_BOT} waits, the most one bot may"
            if here:
                more = f"\n{others} more in other chats." if others else ""
                listed = wait_list([w.data for w in here])
                error = f"{full}. In this chat:\n{listed}{more}\nCancel one with cancel_wait first."
            else:
                error = f"{full}, all in other chats. Ask the person to stop one in the chat it was made in."
            return {"state": "refused", "status": 409, "error": error}
        if len(self.waits) >= TOTAL:
            error = f"This computer already keeps {TOTAL} waits, the most it holds. Ask the person which ones to stop."
            return {"state": "refused", "status": 409, "error": error}
        return None

    async def create(self, asked: Row, condition: Row, verdict: Row, now: float, host: WaitHost) -> Row:
        """The rest of `create` once the server has read the starting condition and probed it."""
        if self.damaged:
            raise Damaged(UNREADABLE_WAITS)
        if js_truthy(verdict.get("gone")):
            name = _text(condition.get("botName"))
            error = f"{name} no longer exists. Use a name or id from list_bots."
            return {"state": "refused", "status": 400, "error": error}
        if js_truthy(verdict.get("unlisted")):
            return {"state": "refused", "status": 400, "error": NO_PROCESS_LIST}
        page = cast("Row | None", verdict.get("page"))
        if page is not None and not js_truthy(page.get("ok")) and js_truthy(page.get("refused")):
            return {"state": "refused", "status": 400, "error": page.get("error")}
        if js_truthy(verdict.get("met")):
            return {
                "state": "already",
                "text": f"{describe_condition(condition)} already. Nothing was set up: tell the person now.",
            }
        crowded = self.limit_refusal(cast(str, asked["botId"]), cast(str, asked["threadId"]))
        if crowded is not None:
            return crowded
        hours = asked.get("hours")
        record: Row = {
            "id": str(uuid.uuid4()),
            "botId": asked["botId"],
            "threadId": asked["threadId"],
            "label": asked["label"],
            "condition": condition,
            **({"followUp": asked["followUp"]} if js_truthy(asked.get("followUp")) else {}),
            "createdAt": now,
            "expiresAt": now + _number_of(DEFAULT_HOURS if hours is None else hours) * HOUR_MS,
            "nextCheckAt": now + interval(condition.get("kind"), 0),
            "errors": 0,
        }
        wait = self._wrap(record)
        await self._commit(lambda: self.waits.append(wait))
        if js_truthy(record.get("followUp")):
            card = await host.show_card(record)
            if card:
                try:
                    await self._commit(lambda: record.__setitem__("cardMessageId", card))
                except Exception as error:
                    self._log(f"wait {record['id']}: could not store the card id ({type(error).__name__}: {error})")
        note: str | None = None
        if page is not None and not js_truthy(page.get("ok")):
            note = (
                f"The page could not be read just now ({page.get('error')}); checks go on every minute and slow down"
                " while it keeps failing."
            )
        elif condition.get("kind") == "url_missing" and not js_truthy(condition.get("sawText")):
            note = (
                f"The page does not say “{condition.get('text')}” now, as a plain check reads it (without running its"
                " scripts), so this fires only once it says it and then stops. It may be gone already, or shown only by"
                " the page's scripts: tell the person."
            )
        return {"state": "created", "wait": copy.deepcopy(record), **({"note": note} if note else {})}

    async def cancel(self, wait_id: str, bot: str, host: WaitHost) -> Row | None:
        found = next((w for w in self.waits if w.data["id"] == wait_id and w.data["botId"] == bot), None)
        if found is None:
            return None
        await self._commit(lambda: self._remove(lambda w: w is found))
        if js_truthy(found.data.get("cardMessageId")):
            await host.settle_card(found.data, "cancelled")
        return copy.deepcopy(found.data)

    async def remove_for_bot(self, bot: str) -> int:
        removed = sum(1 for w in self.waits if w.data["botId"] == bot)
        if not removed:
            return 0
        await self._commit(lambda: self._remove(lambda w: w.data["botId"] == bot))
        return removed

    async def note_bot_busy(self, bot: str) -> None:
        def pending(wait: Wait) -> bool:
            condition = cast(Row, wait.data["condition"])
            return (
                not js_truthy(wait.data.get("ending"))
                and condition["kind"] == "bot_idle"
                and condition["botId"] == bot
                and not js_truthy(condition["sawBusy"])
            )

        found = [wait for wait in self.waits if pending(wait)]
        if not found:
            return

        def saw() -> None:
            for wait in found:
                cast(Row, wait.data["condition"])["sawBusy"] = True

        await self._commit(saw)

    async def cancel_for_bot(self, bot: str, host: WaitHost) -> None:
        """bot-moves.ts: each of the bot's waits cancelled in order; one that fails stops the rest, as there."""
        for wait_id in [cast(str, w.data["id"]) for w in self.waits if w.data["botId"] == bot]:
            await self.cancel(wait_id, bot, host)

    async def switch_off(self, keys: frozenset[str] | None, host: WaitHost) -> tuple[list[str], list[Row]]:
        """move-freeze.ts switchAutomationsOff's waits: each cancelled, or those `wait:<id>` names; one that cannot be
        is named with why, and the rest go on."""
        done: list[str] = []
        failed: list[Row] = []
        for wait_id, bot in [(cast(str, w.data["id"]), cast(str, w.data["botId"])) for w in self.waits]:
            key = f"wait:{wait_id}"
            if keys is not None and key not in keys:
                continue
            try:
                if await self.cancel(wait_id, bot, host) is None:
                    failed.append({"id": wait_id, "message": "it already ended"})
                else:
                    done.append(key)
            except HostError:
                raise
            except Exception as error:
                failed.append({"id": wait_id, "message": str(error)})
        return done, failed

    async def tick_begin(self, now: float, alive: Sequence[bool], busy: Mapping[str, object]) -> list[Row]:
        """tick() up to its probes: waits whose chat is gone are dropped and saved; then the due ones, each by its
        number, a bot wait with its verdict (the bot's busyness is the server's answer of the same instant; None for a
        bot that is gone)."""
        kept = [wait for wait, lives in zip(self.waits, alive, strict=True) if lives]
        if len(kept) != len(self.waits):
            self.waits = kept
            await self._save()
        due: list[Row] = []
        for wait in self.waits:
            if js_truthy(wait.data.get("ending")) or not now >= _number_of(wait.data["nextCheckAt"]):
                continue
            condition = cast(Row, wait.data["condition"])
            entry: Row = {"serial": wait.serial, "condition": condition}
            if condition["kind"] == "bot_idle":
                state = busy.get(cast(str, condition["botId"]))
                if state is None:
                    entry["verdict"] = {"met": False, "gone": True}
                elif js_truthy(state):
                    condition["sawBusy"] = True
                    entry["verdict"] = {"met": False}
                else:
                    entry["verdict"] = {"met": condition["sawBusy"]}
            due.append(entry)
        return due

    def saw_text(self, serial: int) -> None:
        """A page check read the text of a `url_missing` wait: its going counts from now. Saved with the next save."""
        for wait in self.waits:
            condition = cast(Row, wait.data["condition"])
            if wait.serial == serial and condition["kind"] == "url_missing":
                condition["sawText"] = True

    async def settle(self, now: float, verdicts: Mapping[int, Row], host: WaitHost) -> None:
        decided = False
        for wait in list(self.waits):
            record = wait.data
            if js_truthy(record.get("ending")):
                continue
            verdict = verdicts.get(wait.serial)
            expired = now >= _number_of(record["expiresAt"])
            if verdict is None:
                if expired and now < _number_of(record["nextCheckAt"]):
                    record["ending"] = expired_notice(record)
                    decided = True
                continue
            condition = cast(Row, record["condition"])
            if js_truthy(verdict.get("met")):
                record["ending"] = {"status": "fired", "text": f"{record['label']}: done. {fired_detail(condition)}"}
            elif js_truthy(verdict.get("gone")) and condition["kind"] == "bot_idle":
                name = condition["botName"]
                record["ending"] = {
                    "status": "stopped",
                    "text": f"Stopped waiting for {record['label']}: {name} no longer exists.",
                }
            elif expired:
                record["ending"] = expired_notice(record)
            else:
                page = cast("Row | None", verdict.get("page"))
                failed = page is not None and not js_truthy(page.get("ok"))
                record["errors"] = _number_of(record["errors"]) + 1 if failed else 0
                record["nextCheckAt"] = now + interval(condition["kind"], _number_of(record["errors"]))
                decided = True
                continue
            decided = True
        if decided:
            await self._save()

        for wait in list(self.waits):
            record = wait.data
            ending = cast("Row | None", record.get("ending"))
            if not js_truthy(ending):
                continue
            ending = cast(Row, ending)
            try:
                posted = await host.post(record, ending)
            except HostThrew as error:
                self._log(f"wait {record['id']}: could not post ({error})")
                continue
            if not posted:
                continue
            status = ending["status"]
            # Asked while the wait is still saved: a stop before the removal asks again, and the wait's id makes it one
            # run.
            if status == "fired" and js_truthy(record.get("followUp")):
                await host.follow_up(record)
            await self._commit(lambda wait=wait: self._remove(lambda w: w is wait))
            if js_truthy(record.get("cardMessageId")):
                await host.settle_card(record, "fired" if status == "fired" else "expired")
