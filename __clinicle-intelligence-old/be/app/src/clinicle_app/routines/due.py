"""When routines next need this machine (be/ai/server/routine-due.ts): the desktop's keep-awake, a Cloud home's sleep
check and the scheduler's next wake, with a run's active time (routine-waits.ts `activeMs`).

Routines and runs are the projections the shadow sends. A routine holds `enabled`, `nextRunAt` (a number or null) and,
when set, `wakeAt`, `checkedAt`, and `checks`: the length of its checks array. An array is truthy in JavaScript even
when empty, so `checks: 0` is a routine with checks, none of them listed; a routine without the array has no `checks`
(or null). A run holds `status` and, when set, `retryAt`, `startedAt`, `timeoutMinutes`, `waitedMs` and `askedSince`
(`asked.since` while it waits on a person). Numbers are doubles, as in JavaScript.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Final, cast

from ..core.jscompat import UNDEFINED, is_js_number, js_truthy
from ..core.jsvalues import js_math_max, js_math_min
from ._coerce import js_number

__all__ = [
    "CHECK_WAKE_MS",
    "active_ms",
    "active_runs_of",
    "next_due_of",
    "scheduler_due_of",
    "wake_hold_of",
]

Row = Mapping[str, object]

CHECK_WAKE_MS: Final = 60 * 60_000
_INFINITY: Final = float("inf")


def _get(row: Row, key: str) -> object:
    return row.get(key, UNDEFINED)


def _or(value: object, fallback: object) -> object:
    """`value ?? fallback`."""
    return fallback if value is None or value is UNDEFINED else value


def _number(value: object) -> float:
    return float(cast(float, value))


def _present(value: object) -> bool:
    """`value != null`."""
    return value is not None and value is not UNDEFINED


def _has_checks(routine: Row) -> bool:
    """`routine.checks`: an array, which is truthy however long."""
    return _present(_get(routine, "checks"))


def _starts_later(run: Row, now: float) -> bool:
    return _get(run, "status") == "queued" and _number(_or(_get(run, "retryAt"), 0)) > now


def _due_times(
    routines: Sequence[Row], runs: Sequence[Row], now: float, checks_due: Callable[[Row], object]
) -> list[object]:
    times = [
        checks_due(routine) if _has_checks(routine) else _get(routine, "nextRunAt")
        for routine in routines
        if js_truthy(_get(routine, "enabled"))
    ]
    times += [_get(run, "retryAt") for run in runs if _starts_later(run, now)]
    return [at for at in times if is_js_number(at)]


def _meetings_due(routine: Row) -> object:
    """On the desktop, plain checks never keep the computer awake: only a meeting's prep does."""
    return _get(routine, "wakeAt")


def _cloud_checks_due(now: float) -> Callable[[Row], object]:
    def due(routine: Row) -> object:
        next_run = _get(routine, "nextRunAt")
        if not _present(next_run) or not _has_checks(routine) or not _get(routine, "checks"):
            return _get(routine, "wakeAt")  # `!routine.checks?.length`
        hourly = _number(_or(_get(routine, "checkedAt"), now)) + CHECK_WAKE_MS
        retried = hourly <= now and _number(next_run) > now
        return js_math_min(
            _or(_get(routine, "wakeAt"), _INFINITY), js_math_max(now + CHECK_WAKE_MS if retried else hourly, next_run)
        )

    return due


def wake_hold_of(routines: Sequence[Row], runs: Sequence[Row], now: float, horizon_ms: float) -> dict[str, object]:
    """Hold the desktop awake: a run that started (or waits on a person), or one due within the horizon."""
    if any(_get(run, "status") in ("queued", "running", "waiting") and not _starts_later(run, now) for run in runs):
        return {"hold": True, "reason": "running"}
    due = sorted(
        (at for at in _due_times(routines, runs, now, _meetings_due) if _number(at) <= now + horizon_ms), key=_number
    )
    return {"hold": False} if not due else {"hold": True, "reason": "due", "at": due[0]}


def active_runs_of(runs: Sequence[Row], now: float) -> bool:
    """A Cloud home stays awake for a run queued to start now, or running; one waiting on a person does not."""
    return any(
        _get(run, "status") == "running" or (_get(run, "status") == "queued" and not _starts_later(run, now))
        for run in runs
    )


def next_due_of(routines: Sequence[Row], runs: Sequence[Row], now: float) -> object:
    """The earliest time a run is due (a Cloud home's sleep check); None when none."""
    due = _due_times(routines, runs, now, _cloud_checks_due(now))
    return js_math_min(*due) if due else None


def active_ms(run: Row, now: float) -> float:
    """Time the run has worked: waiting on the person never counts toward its limit."""
    asked = _get(run, "askedSince")
    waited = 0.0 if asked is UNDEFINED else js_math_max(0, now - js_number(asked))
    return now - _number(_or(_get(run, "startedAt"), now)) - _number(_or(_get(run, "waitedMs"), 0)) - waited


def scheduler_due_of(
    routines: Sequence[Row],
    runs: Sequence[Row],
    now: float,
    checks_from: float,
    skip: Callable[[Row], bool] = lambda _routine: False,
) -> object:
    """When the scheduler next has work: a routine's next run, or its checks once `checks_from` has passed; a queued
    run (now, or its retry); a started run reaching its time limit. `skip` is asked only of enabled routines."""
    at: object = _INFINITY
    for routine in routines:
        if not js_truthy(_get(routine, "enabled")) or skip(routine):
            continue
        checks = _has_checks(routine)
        following = js_math_min(
            _or(_get(routine, "nextRunAt"), _INFINITY), _or(_get(routine, "wakeAt"), _INFINITY) if checks else _INFINITY
        )
        if following != _INFINITY:
            at = js_math_min(at, js_math_max(following, checks_from) if checks else following)
    for run in runs:
        status = _get(run, "status")
        if status == "queued":
            at = js_math_min(at, _or(_get(run, "retryAt"), now))
        elif (
            status in ("running", "waiting")
            and _present(_get(run, "startedAt"))
            and _present(_get(run, "timeoutMinutes"))
        ):
            limit = _number(_get(run, "timeoutMinutes")) * 60_000
            at = js_math_min(at, now + js_math_max(0, limit - active_ms(run, now)))
    return None if at == _INFINITY else at
