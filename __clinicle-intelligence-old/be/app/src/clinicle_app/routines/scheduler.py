"""The routine scheduler's decisions (be/ai/server/routines.ts RoutineManager): the recovery its constructor runs at a
restart, queueStartupRuns, and tick (the limits pass, superseded waits, the due commit with its catch-up, missed runs
and overlap, the publish, and the dispatch of queued runs), over what be/ai/server/routine-tick-shadow.ts shows.

A decision is shown as segments, the synchronous stretches between a tick's awaits; a segment is replayed here from
where it goes on (`at`), over the routines and runs as the server projected them before it, with the answers the
server's callbacks gave (taken in order, as asked: asking another question, or in another order, is a difference), to
the point where it pauses. What it does is a list of calls (each callback asked or told, and each save) and the rows as
they are after it; both are compared with the server's. A fresh read of the server's clock (a run's createdAt,
startedAt or finishedAt, an updatedAt bumped by the results chat) is known only to fall within the segment's clock
bounds: such a value is a Span here, and agrees with any server value inside it.

Rows hold what JavaScript reads (routine-tick-shadow.ts): a field read with `??` or `== null` is absent when nullish;
`checks` is the length of a routine's checks array (present: truthy); `thread`, `group` and `sameConversation` say
whether the field is truthy; `checkKey` whether it is (true) or is set and falsy (false); `prompt` is "set" or
"empty"; an error is a label ("offline", "limit:30", or "#" and a number one text keeps through the decision) and
`noStart` says it is a cloud computer's that did not start; an attention text is a label. Local time is read through
the caller's LocalTime (its zone, and whether its rules can know the answer). Numbers are doubles, as in JavaScript.
"""

from __future__ import annotations

import math
import operator
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Final, Protocol, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_to_string, js_truthy
from ..core.jssort import js_sort
from .due import active_ms
from .schedules import limit_reset_occurrence, runs_once

__all__ = [
    "CATCH_UP_MS",
    "Diverged",
    "LocalTime",
    "Segment",
    "Span",
    "Unknowable",
    "same_value",
]

Row = dict[str, object]
Call = list[object]

CATCH_UP_MS: Final = 12 * 60 * 60_000
ROUTINE_DEFERRAL_NOTICE_MS: Final = 30 * 60_000
CHECK_BOOT_HOLD_MS: Final = 2 * 60_000
CHECK_RUNS_PER_DAY: Final = 24
DAY_MS: Final = 24 * 60 * 60_000
BACKOFF_FIRST_MS: Final = 15 * 60_000
BACKOFF_MAX_MS: Final = 4 * 60 * 60_000
RETRY_MS: Final = 15_000
NO_START_RUNS_BEFORE_OFF: Final = 3
MAX_RUNS: Final = 2_000
MAX_SAFE_INTEGER: Final = 9_007_199_254_740_991
RETRY_AFTER_RESTART: Final = "routines.server.retryAfterRestart"
_ACTIVE: Final = frozenset({"queued", "running", "waiting"})
_WORKING: Final = frozenset({"running", "waiting"})
_OUTCOMES: Final = frozenset({"failed", "completed"})


class Diverged(Exception):
    """The port made a call the server did not make there, or asked for an answer it had not recorded."""


class Unknowable(Exception):
    """The port cannot know the server's answer: the comparison is skipped for this reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(frozen=True)
class Span:
    """A read of the server's clock during a segment: some instant from `lo` to `hi`."""

    lo: float
    hi: float


Time = float | Span


def _span(lo: float, hi: float) -> Time:
    return lo if lo == hi else Span(lo, hi)


def _bounds(value: object) -> tuple[float, float]:
    if isinstance(value, Span):
        return value.lo, value.hi
    number = _number(value)
    return number, number


def _plus(value: object, amount: float) -> Time:
    lo, hi = _bounds(value)
    return _span(lo + amount, hi + amount)


def _max(left: object, right: object) -> Time:
    """`Math.max(left, right)` on a value that may be a Span."""
    (a, b), (c, d) = _bounds(left), _bounds(right)
    if math.isnan(a) or math.isnan(c):
        return math.nan
    return _span(max(a, c), max(b, d))


def _less(left: object, right: object) -> bool:
    """`left < right`; Unknowable when a Span lets it go either way."""
    if not isinstance(left, Span) and not isinstance(right, Span):
        return _number(left) < _number(right)
    (a, b), (c, d) = _bounds(left), _bounds(right)
    if b < c:
        return True
    if a >= d:
        return False
    raise Unknowable("clock")


def _difference(left: object, right: object) -> float:
    """`left - right` where only its sign is read; Unknowable when a Span lets the sign go either way."""
    if not isinstance(left, Span) and not isinstance(right, Span):
        return _number(left) - _number(right)
    (a, b), (c, d) = _bounds(left), _bounds(right)
    if a - d > 0:
        return 1.0
    if b - c < 0:
        return -1.0
    raise Unknowable("clock")


def _number(value: object) -> float:
    """A number as an operand: JSON's null is 0, as in JavaScript arithmetic."""
    if value is None:
        return 0.0
    if not is_js_number(value):
        raise Unknowable("shape")
    return float(cast(float, value))


def _get(row: Mapping[str, object], key: str) -> object:
    return row.get(key, UNDEFINED)


def _nullish(value: object) -> bool:
    return value is None or value is UNDEFINED


def _or(value: object, fallback: object) -> object:
    """`value ?? fallback`."""
    return fallback if _nullish(value) else value


def same_value(ours: object, theirs: object) -> bool:
    """Whether the server's value is ours: inside a Span; else the same JavaScript value of the same type, in lists and
    objects too (an object's keys in the same order). JSON prints -0 as 0 and 1.0 as 1, so those agree; a bool is never
    a number, and a number JSON cannot print (NaN, an infinity) never agrees with the null it would print."""
    if isinstance(ours, Span):
        return is_js_number(theirs) and ours.lo <= cast(float, theirs) <= ours.hi
    if is_js_number(ours):
        return is_js_number(theirs) and math.isfinite(cast(float, ours)) and ours == theirs
    if isinstance(ours, list):
        if not isinstance(theirs, list):
            return False
        items, others = cast(list[object], ours), cast(list[object], theirs)
        return len(items) == len(others) and all(same_value(a, b) for a, b in zip(items, others, strict=True))
    if isinstance(ours, dict):
        if not isinstance(theirs, dict):
            return False
        fields, others = cast(dict[str, object], ours), cast(dict[str, object], theirs)
        return list(fields) == list(others) and all(same_value(fields[key], others[key]) for key in fields)
    return type(ours) is type(theirs) and ours == theirs


class LocalTime(Protocol):
    """The schedule functions that read the server's local time, in the zone it had (or Unknowable)."""

    def next_occurrence(self, schedule: Mapping[str, object], after: float) -> float | None: ...

    def latest(self, schedule: Mapping[str, object], at: float) -> float | None: ...

    def allows(self, schedule: Mapping[str, object], at: float) -> bool: ...

    def same_day(self, left: float, right: float) -> bool: ...


def _trigger(run: Row) -> object:
    """`run.triggerSource ?? (run.manual ? "manual" : "schedule")`."""
    return _or(_get(run, "triggerSource"), "manual" if js_truthy(_get(run, "manual")) else "schedule")


def _jitter(seed: str) -> float:
    """routine-check-pacing.ts `jitter`: the same fraction for every retry of one streak."""
    value = 0
    for char in seed:  # by code point, each read as its first UTF-16 unit
        code = ord(char)
        unit = 0xD800 + ((code - 0x10000) >> 10) if code > 0xFFFF else code
        value = (value * 31 + unit) & 0xFFFFFFFF
    return 0.8 + (value % 1000) / 2500


class Segment:
    """One segment of a decision, replayed from the server's projection and answers."""

    def __init__(
        self,
        *,
        fn: str,
        now: float | None,
        booted_at: float,
        options: frozenset[str],
        startup: Mapping[str, object] | None,
        segment: Mapping[str, object],
        routines: list[Row],
        runs: list[Row],
        calls: Sequence[object],
        local: LocalTime,
    ) -> None:
        self.fn = fn
        self.now = float(now) if now is not None else math.nan
        self.booted_at = booted_at
        self.options = options
        self.startup = startup or {}
        self.at = cast(Mapping[str, object], segment["at"])
        clock = cast("list[float] | None", segment["clock"])
        self.reads: tuple[float, float] | None = None if clock is None else (float(clock[0]), float(clock[1]))
        self.closing = bool(segment["closing"])
        self.unreadable = bool(segment["unreadable"])
        self.launch = cast(str, segment["launch"])
        checking = cast(Mapping[str, list[int]], segment["checking"])
        self.checking_routines = set(checking["routines"])
        self.checking_runs = set(checking["runs"])
        self.next_key = cast(int, segment["nextRun"])
        self.routines = routines
        self.runs = runs
        self.local = local
        self.expected = calls
        self.calls: list[Call] = []
        self.pause: Row | None = None
        self.returned: object = UNDEFINED
        self._index: dict[int, Row] | None = None
        self._holding: set[int] | None = None

    # Calls, in lockstep with the server's.

    def _record(self, entry: Call) -> None:
        index = len(self.calls)
        theirs = self.expected[index] if index < len(self.expected) else None
        if not same_value(entry, theirs):
            raise Diverged
        self.calls.append(entry)

    def _ask(self, *question: object) -> object:
        """The answer the server's callback gave to this question, the next it was asked."""
        index = len(self.calls)
        theirs = self.expected[index] if index < len(self.expected) else None
        if not isinstance(theirs, list):
            raise Diverged
        recorded = cast(list[object], theirs)
        if len(recorded) != len(question) + 1 or not same_value(list(question), recorded[:-1]):
            raise Diverged
        self.calls.append(recorded)
        return recorded[-1]

    def _tell(self, option: str, kind: str, *args: object) -> None:
        if option in self.options:
            self._record([kind, *args])

    def _tell_run(self, option: str, kind: str, run: Row) -> None:
        """A callback told of a run, named by its key: a run this segment made gets its key only once it is named."""
        if option in self.options:
            self._record([kind, self.key(run)])

    def key(self, run: Row) -> int:
        """A run's key; a run this segment made gets the next one the first time it is named."""
        key = run.get("key")
        if key is None:
            key = run["key"] = self.next_key
            self.next_key += 1
        return cast(int, key)

    def fresh(self) -> Time:
        """A read of the server's clock during this segment (one that read none differs)."""
        if self.reads is None:
            raise Diverged
        return _span(*self.reads)

    # The manager's own steps.

    def _routine(self, key: object) -> Row | None:
        return next((routine for routine in self.routines if routine["key"] == key), None)

    def _run(self, key: object) -> Row | None:
        """The run with this key that the manager holds now."""
        if self._index is None:
            self._index = {cast(int, run["key"]): run for run in self.runs if run.get("key") is not None}
        found = self._index.get(cast(int, key))
        if found is None:
            found = next((run for run in self.runs if run.get("key") == key), None)
        return found

    def _held(self, run: Row) -> bool:
        """Whether the manager holds this run object now (an evicted one it no longer does)."""
        if self._holding is None:
            self._holding = {id(one) for one in self.runs}
        return id(run) in self._holding

    def _save(self) -> None:
        """save(): told, then terminal runs past MAX_RUNS evicted from the oldest (not while unreadable)."""
        self._record(["save"])
        if self.unreadable:
            return
        excess = len(self.runs) - MAX_RUNS
        index = 0
        while index < len(self.runs) and excess > 0:
            if self.runs[index]["status"] in _ACTIVE:
                index += 1
                continue
            del self.runs[index]
            excess -= 1
            self._index = self._holding = None

    def _emit_routine(self, routine: Row) -> None:
        self._tell("emit", "routine", routine["key"])

    def _emit_run(self, run: Row) -> None:
        self._tell_run("emit", "run", run)
        self._tell_run("onRunChanged", "changed", run)
        if js_truthy(_get(run, "checkKey")) and run["status"] not in _ACTIVE:
            self._tell_run("checks", "settled", run)
        if run["status"] in ("completed", "failed"):
            routine = self._routine(run["rid"])
            if routine is not None:
                self._emit_routine(routine)

    def _target_state(self, subject: Row) -> object:
        if subject.get("target") == "room-goal":
            if "goalState" not in self.options:
                return "missing"
            return self._ask("goal", subject["bot"])
        return self._ask("target", subject["bot"])

    def _outcomes(self, rid: object, except_run: Row | None = None) -> list[Row]:
        """outcomesNewestFirst: a routine's failed and completed runs, newest first."""
        found = [
            run for run in self.runs if run["rid"] == rid and run is not except_run and run["status"] in _OUTCOMES
        ][::-1]

        def order(a: Row, b: Row) -> float:
            first = _difference(_or(_get(b, "finishedAt"), b["createdAt"]), _or(_get(a, "finishedAt"), a["createdAt"]))
            if first != 0 and not math.isnan(first):
                return first
            return _difference(b["createdAt"], a["createdAt"])

        return js_sort(found, order)

    def _off_after_no_starts(self, routine: Row | None, run: Row) -> Row | None:
        """routine-outcomes.ts offAfterNoStarts: the third run in a row whose cloud computer did not start turns the
        routine off."""
        if routine is None or not js_truthy(routine.get("enabled")) or run["status"] != "failed":
            return None
        if not js_truthy(_get(run, "error")) or _less(run["createdAt"], routine["updatedAt"]):
            return None
        if _get(run, "noStart") is not True:
            return None
        earlier = self._outcomes(run["rid"], run)[: NO_START_RUNS_BEFORE_OFF - 1]
        if len(earlier) < NO_START_RUNS_BEFORE_OFF - 1 or any(
            other["status"] != "failed"
            or _get(other, "error") != run["error"]
            or _less(other["createdAt"], routine["updatedAt"])
            for other in earlier
        ):
            return None
        routine["enabled"] = False
        routine["nextRunAt"] = None
        routine["updatedAt"] = _max(self.fresh(), _plus(routine["updatedAt"], 1))
        return routine

    def _fail_run(self, run: Row, label: object, status: str = "failed", no_start: bool = False) -> None:
        run["status"] = status
        run.pop("attention", None)
        run["error"] = label
        if no_start:
            run["noStart"] = True
        else:
            run.pop("noStart", None)
        run["finishedAt"] = self.fresh()
        off = self._off_after_no_starts(self._routine(run["rid"]), run)
        self._save()
        self._emit_run(run)
        if off is not None:
            self._emit_routine(off)
        if "onRunFailed" in self.options:
            self._record(["failed", self.key(run), *self._alert(run, off is not None)])

    def _alert(self, run: Row, off: bool) -> list[object]:
        """failRun's alert, as routine-tick-shadow.ts labels it: the routine's switch-off ("off"); else null when the
        run failed as the routine's last outcome did, or is a check's run after a failure; else none."""
        if off:
            return ["off"]
        last = self._newest_outcome(run["rid"], run)
        if last is None or last["status"] != "failed":
            return []
        return [None] if _get(last, "error") == _get(run, "error") or "checkKey" in run else []

    def _newest_outcome(self, rid: object, except_run: Row) -> Row | None:
        """outcomesNewestFirst(...)[0] without the sort when no time is a Span: the comparator then orders numbers,
        and a stable sort's first is the first of those that come before every other."""
        found = [run for run in self.runs if run["rid"] == rid and run is not except_run and run["status"] in _OUTCOMES]
        if any(isinstance(run.get("finishedAt"), Span) or isinstance(run["createdAt"], Span) for run in found):
            outcomes = self._outcomes(rid, except_run)
            return outcomes[0] if outcomes else None
        newest: Row | None = None
        newest_at = (-math.inf, -math.inf)
        for run in reversed(found):
            at = (_number(_or(_get(run, "finishedAt"), run["createdAt"])), _number(run["createdAt"]))
            if newest is None or at > newest_at:
                newest, newest_at = run, at
        return newest

    def _paused(self, why: str, next_at: Row, extra: Mapping[str, object] | None = None) -> None:
        if self.pause is None:
            self.pause = {"why": why, **(extra or {}), "next": next_at}

    def _interrupt(self, run: Row) -> Row:
        return {"interrupt": "goal" if run.get("target") == "room-goal" else "turn"} if run.get("thread") else {}

    def _stop_run(self, run: Row, status: str, next_index: int) -> None:
        if run.get("target") == "room-goal":
            run["goalStatus"] = status
        self._fail_run(run, f"limit:{js_to_string(run['timeoutMinutes'])}")
        self._paused("stop", {"phase": "limits", "next": next_index}, self._interrupt(run))

    def _cancel_run(self, key: object, label: str) -> Row:
        """cancelRun's synchronous part; what the pause says of its interrupt."""
        run = self._run(key)
        if run is None or run["status"] not in _ACTIVE:
            return {}
        run["status"] = "cancelled"
        if run.get("target") == "room-goal":
            run["goalStatus"] = "stopped"
        run.pop("attention", None)
        run["finishedAt"] = self.fresh()
        run["error"] = label
        run.pop("noStart", None)
        self._save()
        self._emit_run(run)
        return self._interrupt(run)

    def _resolve_results(self, routine: Row) -> None:
        """resolveRoutineResultsThread: its results chat, which bumps updatedAt when it changes."""
        if routine.get("target") != "bot" or "resolveResultsThread" not in self.options:
            return
        destination = self._ask("resolve", routine["key"])
        own: object = None
        if isinstance(destination, dict):
            found = cast(Mapping[str, object], destination)
            own = None if found.get("main") else found.get("thread")
        if own == _or(routine.get("resultsThread"), None):
            return
        if own is not None and own != 0:
            routine["resultsThread"] = own
        else:
            routine.pop("resultsThread", None)
        routine["updatedAt"] = _max(self.fresh(), _plus(routine["updatedAt"], 1))

    def _new_run(self, routine: Row, scheduled_for: object, manual: bool) -> Row:
        self._resolve_results(routine)
        run: Row = {
            "key": None, "rid": routine["key"], "bot": routine["bot"], "status": "queued", "target": routine["target"],
            "scheduledFor": scheduled_for, "manual": manual, "createdAt": self.fresh(),
            "triggerSource": "manual" if manual else "schedule", "runOn": _or(routine.get("runOn"), "maus"),
        }  # fmt: skip
        for field in ("timeoutMinutes", "prompt", "group"):
            if field in routine and routine[field] is not None:
                run[field] = routine[field]
        self.runs.append(run)
        self._holding = None
        return run

    def _timed(self, schedule: Mapping[str, object], ran_for: object) -> Row:
        """timedSchedule of a limit-reset schedule: just after the engine's reset, never at or before `ran_for`."""
        resets_at: object = None
        if "limitResetAt" in self.options:
            resets_at = self._ask("limitReset", schedule.get("engine"))
        return {**schedule, "at": limit_reset_occurrence(resets_at, ran_for)}

    def _advance(self, routine: Row, now: float, occurrence: object) -> None:
        """advancePastOccurrence."""
        schedule = cast(Row, routine["schedule"])
        if schedule.get("type") == "limit_reset" and schedule.get("repeat") == "every_reset":
            schedule = routine["schedule"] = self._timed(schedule, occurrence)
        once = runs_once(schedule)
        after = _max(now, occurrence)
        routine["nextRunAt"] = None if once else self.local.next_occurrence(schedule, cast(float, after))
        if once or (schedule.get("type") == "interval" and routine["nextRunAt"] is None):
            routine["enabled"] = False
            routine["updatedAt"] = _max(now, _plus(routine["updatedAt"], 1))

    def _check_hold(self, rid: object, except_run: Row | None = None) -> object:
        """routine-check-pacing.ts checkHold."""
        if any(run["rid"] == rid and run is not except_run and run["status"] in _ACTIVE for run in self.runs):
            return "running"
        if except_run is not None:
            return None
        used = sum(
            1
            for run in self.runs
            if run["rid"] == rid
            and "checkKey" in run
            and not js_truthy(run["manual"])
            and _less(self.now - DAY_MS, run["createdAt"])
        )
        if max(0, CHECK_RUNS_PER_DAY - used) == 0:
            return "capped"
        outcomes = self._outcomes(rid)
        streak = next((index for index, run in enumerate(outcomes) if run["status"] != "failed"), -1)
        failed = len(outcomes) if streak < 0 else streak
        if failed == 0:
            return None
        last = outcomes[0]
        seed = last.get("id")
        if not isinstance(seed, str):
            raise Unknowable("shape")
        wait = min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failed - 1)) * _jitter(seed)
        until = _plus(_or(_get(last, "finishedAt"), last["createdAt"]), wait)
        return "backoff" if _less(self.now, until) else None

    def _run_checks(self, rid: object, hold: object, manual: Row | None = None) -> None:
        """runChecks' synchronous part: the check started, unless it runs already."""
        if self.closing or "checks" not in self.options or self._routine(rid) is None:
            return
        if manual is None:
            if rid in self.checking_routines:
                return
            self.checking_routines.add(cast(int, rid))
        else:
            if self.key(manual) in self.checking_runs:
                return
            self.checking_runs.add(self.key(manual))
        self._record(["check", rid, manual is not None, hold])

    def _is_due(self, routine: Row) -> bool:
        if self.closing or not js_truthy(routine.get("enabled")) or self._target_state(routine) == "missing":
            return False
        next_run = routine.get("nextRunAt")
        if "checks" not in routine:
            return not _nullish(next_run) and _number(next_run) <= self.now
        return self.now >= self.booted_at + CHECK_BOOT_HOLD_MS and any(
            not _nullish(at) and _number(at) <= self.now for at in (next_run, _get(routine, "wakeAt"))
        )

    def _superseded_by(self, due_at: float, run: Row) -> bool:
        """routine-execution.ts supersededBy."""
        since = _get(run, "waitingSince")
        if (
            run["status"] != "waiting"
            or since is UNDEFINED
            or not _number(since) <= due_at - ROUTINE_DEFERRAL_NOTICE_MS
        ):
            return False
        if run.get("thread") and "handedOffWorkLive" in self.options:
            return not js_truthy(self._ask("handedOff"))
        return True

    # The decisions.

    def run(self) -> None:
        phase = self.at.get("phase")
        if phase == "recover":
            self._recover()
        elif phase == "startup":
            self.returned = self._startup()
        elif phase in ("start", "limits"):
            if self._limits(cast(int, self.at.get("next", 0))) or self._supersede(None):
                return
            self._commit_and_dispatch()
        elif phase == "supersede":
            if self._supersede(self.at):
                return
            self._commit_and_dispatch()
        elif phase == "dispatch":
            keys = cast(list[int], self.at["ids"])
            self._dispatch([self._run(key) for key in keys], cast(int, self.at["next"]), keys)
        else:
            raise Unknowable("phase")

    def _recover(self) -> None:
        cut: list[Row] = []
        for run in [run for run in self.runs if run["status"] in _WORKING]:
            if "askedSince" in run:  # settleAsk
                waited = _max(0, _plus(self.fresh(), -_number(run.pop("askedSince"))))
                lo, hi = _bounds(waited)
                base = _number(_or(_get(run, "waitedMs"), 0))
                run["waitedMs"] = _span(base + lo, base + hi)
            if (
                run.get("thread")
                and run.get("target") == "bot"
                and "hasPendingDelegations" in self.options
                and self._ask("pending") is True
            ):
                if run["status"] != "waiting" or "waitingSince" not in run:  # wait()
                    run["waitingSince"] = self.fresh()
                run["status"] = "waiting"
                run["attention"] = "handoff"
                continue
            if run.get("target") == "bot" and "retried" not in run:  # requeueOnce
                run["status"] = "queued"
                run["retried"] = "restarted"
                run["retryAt"] = _plus(self.fresh(), RETRY_MS)
                run["attentionCode"] = RETRY_AFTER_RESTART
                run.pop("attentionParams", None)
                run["attention"] = "line"
                run.pop("error", None)
                run.pop("noStart", None)
            else:
                run["status"] = "failed"
                run["error"] = "restarted"
                run.pop("noStart", None)
                run.pop("attention", None)
                run["finishedAt"] = self.fresh()
                if run.get("target") == "room-goal":
                    run["goalStatus"] = "failed"
            cut.append(run)
        if cut:
            self._save()
        for run in cut:
            if run.get("thread"):
                self._tell_run("onRunCut", "cut", run)
            self._tell_run("onRunChanged", "changed", run)
            if run["status"] == "failed":
                self._tell_run("onRunFailed", "failed", run)

    def _startup(self) -> bool:
        if js_truthy(self.startup.get("skip")):
            return True
        given = js_truthy(self.startup.get("given"))
        if given and self.launch == "same":
            return True
        now = self.now
        flagged = [
            routine
            for routine in self.routines
            if js_truthy(routine.get("enabled"))
            and js_truthy(routine.get("runOnStartup"))
            and cast(Row, routine["schedule"]).get("type") != "once"
            and (
                cast(Row, routine["schedule"]).get("type") != "interval"
                or "endsAt" not in cast(Row, routine["schedule"])
                or now <= _number(cast(Row, routine["schedule"])["endsAt"])
            )
        ]
        marked = [
            routine
            for routine in flagged
            if not (
                not _nullish(routine.get("nextRunAt"))
                and _number(routine["nextRunAt"]) <= now
                and now - _number(routine["nextRunAt"]) <= CATCH_UP_MS
            )
            and not any(run["rid"] == routine["key"] and run["status"] in _ACTIVE for run in self.runs)
        ]
        if not marked and not given:
            return True
        if given:
            self.launch = "same"
        made: list[Row] = []
        for routine in marked:
            run = self._new_run(routine, now, False)
            run["triggerSource"] = "startup"
            made.append(run)
            next_run = routine.get("nextRunAt")
            if not _nullish(next_run) and _number(next_run) <= now:
                self._advance(routine, now, next_run)
        self._save()
        for routine in marked:
            self._emit_routine(routine)
        for run in made:
            self._emit_run(run)
        return True

    def _limits(self, start: int) -> bool:
        """The runs past their time limit of active work are stopped, one at a time (each awaits its interrupt)."""
        index = start
        while index < len(self.runs):
            run = self.runs[index]
            index += 1
            started, limit = _get(run, "startedAt"), _get(run, "timeoutMinutes")
            if run["status"] not in _WORKING or _nullish(started) or _nullish(limit):
                continue
            if active_ms(run, self.now) < _number(limit) * 60_000:
                continue
            self._stop_run(run, "limit-reached", index)
            return True
        return False

    def _supersede(self, at: Mapping[str, object] | None) -> bool:
        """A wait unanswered from the notice window before its routine's next occurrence gives way to it."""
        if at is None:
            due = [routine for routine in self.routines if self._is_due(routine)]
            first = 0
        else:
            found = [self._routine(key) for key in cast(list[int], at["due"])]
            if any(routine is None for routine in found):
                raise Unknowable("detached")
            due = cast(list[Row], found)
            current, stale = cast(int, at["routine"]), cast(list[int], at["stale"])
            for index in range(cast(int, at["next"]), len(stale)):
                self._paused(
                    "cancel", self._cancelling(due, current, stale, index), self._cancel_run(stale[index], "superseded")
                )
                return True
            first = current + 1
        for position in range(first, len(due)):
            routine = due[position]
            schedule = cast(Row, routine["schedule"])
            if "checks" in routine or runs_once(schedule) or self.now - _number(routine["nextRunAt"]) > CATCH_UP_MS:
                continue
            due_at = _number(routine["nextRunAt"])
            stale_runs = [run for run in self.runs if run["rid"] == routine["key"] and self._superseded_by(due_at, run)]
            if stale_runs:
                keys = [self.key(run) for run in stale_runs]
                self._paused(
                    "cancel", self._cancelling(due, position, keys, 0), self._cancel_run(keys[0], "superseded")
                )
                return True
        return False

    def _cancelling(self, due: list[Row], position: int, stale: list[int], index: int) -> Row:
        return {"phase": "supersede", "due": [routine["key"] for routine in due], "routine": position, "stale": stale,
                "next": index + 1}  # fmt: skip

    def _commit_and_dispatch(self) -> None:
        now = self.now
        due_routines = [routine for routine in self.routines if self._is_due(routine)]
        scheduled: list[Row] = []
        checks: list[tuple[object, object]] = []
        if due_routines:
            for routine in due_routines:
                schedule = cast(Row, routine["schedule"])
                if "checks" in routine:  # a routine with checks never misses
                    if routine["key"] not in self.checking_routines:
                        checks.append((routine["key"], self._check_hold(routine["key"])))
                    next_run = routine.get("nextRunAt")
                    if not _nullish(next_run) and _number(next_run) <= now:
                        self._advance(routine, now, next_run)
                    routine.pop("wakeAt", None)
                    continue
                pending_at = _number(routine["nextRunAt"])
                late = now - pending_at
                scheduled_for: object = pending_at
                if schedule.get("type") == "interval" and late <= CATCH_UP_MS:
                    latest = self.local.latest(schedule, now)
                    scheduled_for = pending_at if latest is None else latest
                overlapping = not runs_once(schedule) and any(
                    run["rid"] == routine["key"] and run["status"] in _ACTIVE for run in self.runs
                )
                scheduled_queued = any(
                    run["rid"] == routine["key"] and run["status"] == "queued" and _trigger(run) == "schedule"
                    for run in self.runs
                )
                if not overlapping or (routine.get("overlap") == "queue" and not scheduled_queued):
                    run = self._new_run(routine, scheduled_for, False)
                    # A reset is a state, not a moment: it still holds however late the computer wakes.
                    if late > CATCH_UP_MS and schedule.get("type") != "limit_reset":
                        run.update({"status": "missed", "finishedAt": now, "error": "offline"})
                    scheduled.append(run)
                else:
                    waiting = next(
                        (
                            run
                            for run in self.runs
                            if run["rid"] == routine["key"] and run["status"] == "waiting" and "waitingSince" in run
                        ),
                        None,
                    )
                    if waiting is not None and self._skip_needs_notice(
                        _number(scheduled_for), _number(waiting["waitingSince"]), _get(routine, "lastSkippedAt")
                    ):
                        missed = self._new_run(routine, scheduled_for, False)
                        missed.update({"status": "missed", "finishedAt": now, "error": "skipped"})
                        scheduled.append(missed)
                    skipped = _number(_or(_get(routine, "skippedRuns"), 0)) + 1
                    routine["skippedRuns"] = min(MAX_SAFE_INTEGER, skipped)
                    routine["lastSkippedAt"] = scheduled_for
                self._advance(routine, now, scheduled_for)
            self._save()
        for routine in due_routines:
            self._emit_routine(routine)
        for run in scheduled:
            self._emit_run(run)
        for run in scheduled:
            if run["status"] == "missed":
                self._tell_run("onRunFailed", "failed", run)
        for rid, hold in checks:
            self._run_checks(rid, hold)
        self._dispatch(list(self.runs), 0)

    @staticmethod
    def _skip_needs_notice(due_at: float, waiting_since: float, previous: object) -> bool:
        """routine-execution.ts skipNeedsNotice: once per wait."""
        stale_at = waiting_since + ROUTINE_DEFERRAL_NOTICE_MS
        return due_at >= stale_at and (previous is UNDEFINED or _number(previous) < stale_at)

    def _dispatch(self, ids: list[Row | None], start: int, keys: list[int] | None = None) -> None:
        """The queued runs whose time has come start, oldest first, each awaited. `ids`: the runs as they were when the
        pass began (`keys`: their keys, for a pass that goes on after an await; a run no longer held is None)."""
        now = self.now

        def pause(why: str, index: int, extra: Mapping[str, object] | None = None) -> None:
            shown = keys if keys is not None else [self.key(cast(Row, run)) for run in ids]
            self._paused(why, {"phase": "dispatch", "ids": shown, "next": index + 1}, extra)

        for index in range(start, len(ids)):
            if self.closing:
                return
            run = ids[index]
            if run is None or not self._held(run):
                continue
            if run["status"] != "queued" or _number(_or(_get(run, "retryAt"), 0)) > now:
                continue
            trigger = _trigger(run)
            definition = self._routine(run["rid"]) if trigger == "schedule" else None
            if definition is not None and cast(Row, definition["schedule"]).get("type") == "interval":
                schedule = cast(Row, definition["schedule"])
                latest = self.local.latest(schedule, now)
                if latest is not None and latest > _number(run["scheduledFor"]):
                    run["scheduledFor"] = latest
                    self._save()
                    self._emit_run(run)
                current_day = "weekdays" in schedule or "window" in schedule
                may = self.local.allows(schedule, now) and (
                    not current_day or (latest is not None and self.local.same_day(latest, now))
                )
                if not may:
                    if self.local.next_occurrence(schedule, now) is None:
                        self._fail_run(run, "ended", "missed")
                    continue
            checked = (
                None
                if trigger == "webhook" or js_truthy(_get(run, "checkKey"))
                else next(
                    (routine for routine in self.routines if routine["key"] == run["rid"] and "checks" in routine), None
                )
            )
            if checked is not None:
                self._run_checks(checked["key"], self._check_hold(checked["key"], run), run)
                continue
            working = (trigger == "schedule" or js_truthy(_get(run, "sameConversation"))) and any(
                other is not run and other["rid"] == run["rid"] and other["status"] in _WORKING for other in self.runs
            )
            state = "busy" if working else self._target_state(run)
            if state == "busy":
                if _nullish(_get(run, "deferredAt")):
                    run["deferredAt"] = now
                    self._save()
                    self._emit_run(run)
                if (
                    _nullish(_get(run, "deferredNoticeAt"))
                    and not js_truthy(_get(run, "checkKey"))
                    and now - _number(run["deferredAt"]) >= ROUTINE_DEFERRAL_NOTICE_MS
                ):
                    run["deferredNoticeAt"] = now
                    self._save()
                    self._emit_run(run)
                    self._tell_run("onRunDeferred", "deferred", run)
                continue
            room = run.get("target") == "room-goal"
            if state == "missing":
                self._fail_run(run, "noRoom" if room else "noBot")
                continue
            paused = None if room or "pausedText" not in self.options else self._ask("paused", run["bot"])
            if isinstance(paused, dict):
                text = cast(Mapping[str, object], paused)
                self._fail_run(run, text.get("error"), no_start=text.get("noStart") is True)
                continue
            started = self.fresh()
            if run.get("thread"):
                thread: object = True
            elif room or "joinConversation" not in self.options:
                thread = None
            else:
                thread = True if self._ask("join", self.key(run)) else None
            if thread is None:
                if room and run.get("group"):
                    thread = self._ask("goalTask") if "createGoalTask" in self.options else None
                else:
                    thread = self._ask("task", run["bot"], self.key(run))
            if thread is None:
                self._fail_run(run, "noRoomTask" if room else "noTask")
                continue
            if thread:
                run["thread"] = True
            else:
                run.pop("thread", None)
            run["startedAt"] = started
            run["status"] = "running"
            self._save()
            self._emit_run(run)
            prompt = _get(run, "prompt")
            if prompt is UNDEFINED:
                routine = self._routine(run["rid"])
                prompt = UNDEFINED if routine is None else _get(routine, "prompt")
            if prompt != "set":
                pause("fail", index)
                return
            if room:
                pause("goal" if "startGoal" in self.options else "fail", index)
                return
            pause("turn", index, {"runOn": _or(_get(run, "runOn"), "maus"), "trigger": trigger})
            return


def apply_rows(
    rows: Mapping[int, Row], order: list[int], shown: Mapping[str, object], *, whole: bool = False
) -> tuple[dict[int, Row], list[int]]:
    """The server's rows after `shown`: every row in order (`whole`, a segment's first), or the rows that changed, with
    the order when it changed."""
    changed = cast(list[Row], shown["rows"])
    if whole:
        return {cast(int, row["key"]): row for row in changed}, [cast(int, row["key"]) for row in changed]
    merged = dict(rows)
    for row in changed:
        merged[cast(int, row["key"])] = row
    new_order = cast(list[int], shown["order"]) if "order" in shown else order
    return {key: merged[key] for key in new_order}, new_order


def copied(rows: Mapping[int, Row], order: list[int]) -> list[Row]:
    """The rows in order, each a copy the port may change (schedules too)."""
    out: list[Row] = []
    for key in order:
        row = dict(rows[key])
        if isinstance(row.get("schedule"), dict):
            row["schedule"] = dict(cast(Row, row["schedule"]))
        out.append(row)
    return out


def rows_differ(ours: list[Row], theirs: Mapping[int, Row], order: list[int], key: Callable[[Row], int]) -> bool:
    """Whether the port's rows are not the server's: other keys or order, or a field with another value. A run's `id`
    is what the server shows of it for the port's use, never a decision."""
    if [key(row) for row in ours] != order:
        return True
    for row in ours:
        other = theirs[key(row)]
        if _same_row(row, other):
            continue
        fields = set(row) - {"id"}
        if fields != set(other) - {"id"} or any(not same_value(row[field], other[field]) for field in fields):
            return True
    return False


def _same_row(row: Row, other: Row) -> bool:
    """Whether same_value holds for every field, decided at once for most rows (False: compare field by field). Where
    Python's == holds it fails only where a bool meets a number, or in a list or object (its keys' order, a bool in
    it): a number == finds equal is finite (the server's are JSON's), and a Span equals no number. The same objects
    under the same keys in the same order (a row the port copied and left alone) hold it at once."""
    if row != other:
        return False
    if all(map(operator.is_, row.values(), other.values())) and all(map(operator.eq, row, other)):
        return True
    for field, value in row.items():
        theirs = other[field]
        if type(value) is not type(theirs):
            if isinstance(value, bool) or isinstance(theirs, bool):
                return False
        elif isinstance(value, list | dict) and not same_value(cast(object, value), theirs):
            return False
    return True
