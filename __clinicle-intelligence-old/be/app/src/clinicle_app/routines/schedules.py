"""What a routine's schedule is and when it next runs (be/ai/server/routine-schedules.ts): parsed from input, loaded
from disk, cloned and merged on edits, and the next run of a once, daily, interval or limit-reset schedule.

Input is JSON as the request or the file held it, read as JavaScript reads it: `Number(at)` ("0x10" is 16, [5] is 5,
true is 1, null is 0), `String(time ?? "")` (["09:00"] passes), `[]` truthy, `??` against `||`, `Object.hasOwn`. Error
messages are the TypeScript's, byte for byte. A cron schedule is cron_schedule.py's (the croner port, Slice 3d-2), in
its own timezone; what it cannot know it raises as it is (croner.OnceUnknowable, jstime.DomainError).
Local time is read in the zone the caller names (a core.jstime Zone), never Python's own.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from typing import Final, cast

from ..core import jstime
from ..core.jscompat import (
    UNDEFINED,
    is_js_number,
    js_is_integer,
    js_is_safe_integer,
    js_to_string,
    js_trim,
    js_truthy,
    utf16_key,
)
from ..core.jsvalues import JsTypeError
from . import cron_schedule
from ._coerce import compared, js_ceil, js_divide, js_number, js_string, number_or_null, object_spread, prop, spread
from .croner import JsError
from .intervals import (
    INTERVAL_RESTRICTION_SEARCH_MS,
    MAX_DATE_MS,
    clock_minutes,
    interval_allows_occurrence,
    interval_has_restrictions,
    next_aligned_interval,
)

__all__ = [
    "AFTER_RESET_MS",
    "ALL_DAYS",
    "RoutineScheduleError",
    "clean_days",
    "clean_schedule",
    "clone_schedule",
    "limit_reset_occurrence",
    "load_schedule",
    "merge_schedule_update",
    "next_occurrence",
    "runs_once",
]

Schedule = Mapping[str, object]

ALL_DAYS: Final = (0, 1, 2, 3, 4, 5, 6)
# be/ai/shared/limit-reset.ts: how long after a reset the run starts, so the provider has rolled its window over.
AFTER_RESET_MS: Final = 60_000
# /^[\w.:-]{1,128}$/ and /^([01]\d|2[0-3]):[0-5]\d$/: ASCII classes, and $ only at the end.
_ENGINE_ID: Final = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
_DAILY_TIME: Final = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")


class RoutineScheduleError(ValueError):
    """A schedule the server refuses, with its message (an HTTP 400)."""

    status: Final = 400


class _Refused(Exception):
    """`throw new Error(message)` inside parseSchedule."""


def clean_days(days: object) -> list[object]:
    """Whole weekdays 0 to 6, once each, in String order (`.sort()` with no comparator); every day for none."""
    if not isinstance(days, list):
        return list(ALL_DAYS)
    kept: list[object] = []
    for day in cast(list[object], days):
        if js_is_integer(day) and 0 <= cast(float, day) <= 6 and not any(day == other for other in kept):
            kept.append(day)
    kept.sort(key=lambda day: utf16_key(js_to_string(day)))
    return kept or list(ALL_DAYS)


def clone_schedule(schedule: Schedule) -> dict[str, object]:
    kind = schedule.get("type", UNDEFINED)
    if kind == "once":
        return {"type": "once", "at": schedule.get("at", UNDEFINED)}
    if kind in ("cron", "limit_reset"):
        return dict(schedule)
    if kind == "interval":
        clone: dict[str, object] = {
            "type": "interval",
            "everyMinutes": schedule.get("everyMinutes", UNDEFINED),
            "anchorAt": schedule.get("anchorAt", UNDEFINED),
        }
        if js_truthy(weekdays := schedule.get("weekdays", UNDEFINED)):
            clone["weekdays"] = spread(weekdays, "schedule.weekdays")
        if js_truthy(window := schedule.get("window", UNDEFINED)):
            clone["window"] = object_spread(window)
        if (ends_at := schedule.get("endsAt", UNDEFINED)) is not UNDEFINED:
            clone["endsAt"] = ends_at
        return clone
    # Anything else is cloned as a daily schedule, as the TypeScript's last branch does.
    return {
        "type": "daily",
        "time": schedule.get("time", UNDEFINED),
        "weekdays": spread(schedule.get("weekdays", UNDEFINED), "schedule.weekdays"),
    }


def _clean_interval_weekdays(value: object) -> list[object] | None:
    if value is None or value is UNDEFINED:
        return None
    if not isinstance(value, list) or not 0 < len(cast(list[object], value)) <= len(ALL_DAYS):
        raise _Refused("Choose at least one valid interval day")
    days = cast(list[object], value)
    if any(not js_is_integer(day) or cast(float, day) < 0 or cast(float, day) > 6 for day in days):
        raise _Refused("Interval days must be whole numbers from 0 to 6")
    if len({cast(float, day) for day in days}) != len(days):  # a Set: 0 and -0 are one value
        raise _Refused("Choose each interval day only once")
    weekdays = sorted(days, key=lambda day: cast(float, day))
    return None if len(weekdays) == len(ALL_DAYS) else weekdays


def _clean_interval_window(value: object, every_minutes: float) -> dict[str, object] | None:
    if value is None or value is UNDEFINED:
        return None
    if not isinstance(value, Mapping):
        raise _Refused("Choose a valid interval time window")
    candidate = cast(Mapping[str, object], value)
    start = candidate.get("start", UNDEFINED)
    end = candidate.get("end", UNDEFINED)
    start_text = start if isinstance(start, str) else ""
    end_text = end if isinstance(end, str) else ""
    start_minutes = clock_minutes(start_text)
    end_minutes = clock_minutes(end_text)
    if start_minutes is None or end_minutes is None:
        raise _Refused("Interval window times must use HH:MM")
    if start_minutes >= end_minutes:
        raise _Refused("Interval window must start before it ends on the same day")
    if end_minutes - start_minutes < every_minutes:
        raise _Refused("Interval window must be at least as long as the interval")
    return {"start": start_text, "end": end_text}


def _clean_interval_ends_at(value: object, anchor_at: float) -> object:
    if value is None or value is UNDEFINED:
        return UNDEFINED
    if not js_is_safe_integer(value) or cast(float, value) < anchor_at or cast(float, value) > MAX_DATE_MS:
        raise _Refused("Choose a valid interval end time after its start")
    return value


def _parse_schedule(schedule: object, after: float) -> dict[str, object]:
    kind = prop(schedule, "type")
    if kind == "cron":
        return cron_schedule.normalize_cron_schedule(schedule, after)
    fields = cast(Mapping[str, object], schedule)  # a type matched, so it is an object
    if kind == "limit_reset":
        engine_value = fields.get("engine", UNDEFINED)
        engine = js_trim(engine_value) if isinstance(engine_value, str) else ""
        if not _ENGINE_ID.fullmatch(engine):
            raise _Refused("Choose which AI's limit to wait for")
        repeat = fields.get("repeat", UNDEFINED)
        if repeat is not UNDEFINED and repeat != "once" and repeat != "every_reset":
            raise _Refused("Choose once or every reset")
        at = fields.get("at", UNDEFINED)
        valid = js_is_safe_integer(at) and 0 < cast(float, at) <= MAX_DATE_MS
        return {"type": "limit_reset", "engine": engine, "repeat": "once" if repeat is UNDEFINED else repeat,
                "at": at if valid else None}  # fmt: skip
    if kind == "once":
        at_number = js_number(fields.get("at", UNDEFINED))
        if not math.isfinite(at_number) or abs(at_number) > MAX_DATE_MS:
            raise _Refused("Choose a valid date and time")
        return {"type": "once", "at": at_number}
    if kind == "daily":
        time_value = fields.get("time", UNDEFINED)
        time = js_string("" if time_value is None or time_value is UNDEFINED else time_value)
        if not _DAILY_TIME.fullmatch(time):
            raise _Refused("Time must use HH:MM")
        return {"type": "daily", "time": time, "weekdays": clean_days(fields.get("weekdays", UNDEFINED))}
    if kind == "interval":
        every_minutes = fields.get("everyMinutes", UNDEFINED)
        anchor_at = fields.get("anchorAt", UNDEFINED)
        if not js_is_integer(every_minutes) or not 5 <= cast(float, every_minutes) <= 1_440:
            raise _Refused("Interval must be a whole number from 5 to 1440 minutes")
        if not js_is_safe_integer(anchor_at) or not 0 <= cast(float, anchor_at) <= MAX_DATE_MS:
            raise _Refused("Choose a valid interval start time")
        weekdays = _clean_interval_weekdays(fields.get("weekdays", UNDEFINED))
        window = _clean_interval_window(fields.get("window", UNDEFINED), cast(float, every_minutes))
        ends_at = _clean_interval_ends_at(fields.get("endsAt", UNDEFINED), cast(float, anchor_at))
        cleaned: dict[str, object] = {"type": "interval", "everyMinutes": every_minutes, "anchorAt": anchor_at}
        if weekdays is not None:
            cleaned["weekdays"] = weekdays
        if window is not None:
            cleaned["window"] = window
        if ends_at is not UNDEFINED:
            cleaned["endsAt"] = ends_at
        return cleaned
    raise _Refused("Choose a supported schedule")


def clean_schedule(schedule: object, after: float) -> dict[str, object]:
    """The schedule as the server keeps it, or RoutineScheduleError with the server's message. A cron schedule must
    have a run after `after`."""
    try:
        return _parse_schedule(schedule, after)
    except (_Refused, JsTypeError) as error:
        raise RoutineScheduleError(str(error)) from error
    except JsError as error:  # cleanScheduleAlone wraps every error's message
        raise RoutineScheduleError(error.message) from error


def load_schedule(value: object, after: float) -> dict[str, object] | None:
    """A stored schedule cleaned again, or None where the server would drop it."""
    try:
        return clean_schedule(value, after)
    except RoutineScheduleError:
        return None


def _nullish(value: object) -> str:
    return "undefined" if value is UNDEFINED else "null"


def _daily_next(schedule: Schedule, after: float, where: jstime.Zone) -> float | None:
    time = schedule.get("time", UNDEFINED)
    if time is None or time is UNDEFINED:
        raise JsTypeError(f"Cannot read properties of {_nullish(time)} (reading 'split')")
    if not isinstance(time, str):
        raise JsTypeError("schedule.time.split is not a function")
    parts = time.split(":")
    hour = js_number(parts[0])
    minute = js_number(parts[1]) if len(parts) > 1 else math.nan
    weekdays = clean_days(schedule.get("weekdays", UNDEFINED))
    start = jstime.time_clip(after)
    if start is None or not math.isfinite(hour) or not math.isfinite(minute):
        return None  # an invalid Date, or setHours(NaN): every candidate is NaN
    date = jstime.local_fields(where, start).date
    for offset in range(9):
        moved = jstime.set_date(where, start, date + offset)
        at = None if moved is None else jstime.set_hours(where, moved, int(hour), int(minute), 0, 0)
        if at is not None and at > after:
            day = jstime.local_fields(where, at).day
            if any(day == allowed for allowed in weekdays):
                return at
    return None


def next_occurrence(schedule: Schedule, after: float, where: jstime.Zone) -> float | None:
    """The first run strictly after `after`, or None. Local time (daily, an interval's days and window) is read in
    `where`."""
    kind = schedule.get("type", UNDEFINED)
    if kind == "once":
        at = schedule.get("at", UNDEFINED)
        return cast(float, at) if compared(at) > after else None
    if kind == "limit_reset":
        at = schedule.get("at", UNDEFINED)
        return cast(float, at) if at is not None and compared(at) > after else None
    if kind == "cron":  # nextCronRuns(schedule, after, 1)[0] ?? null; its errors are thrown (cron_schedule.CronError)
        runs = cron_schedule.next_cron_runs(schedule, after, 1)
        return float(runs[0]) if runs else None
    if kind == "interval":
        interval_ms = number_or_null(schedule.get("everyMinutes", UNDEFINED)) * 60_000
        candidate = next_aligned_interval(schedule, after)
        if not interval_has_restrictions(schedule):
            return candidate
        max_candidates = js_ceil(js_divide(INTERVAL_RESTRICTION_SEARCH_MS, interval_ms)) + 2
        ends_at = schedule.get("endsAt", UNDEFINED)
        checked = 0
        while candidate is not None and checked < max_candidates:
            if ends_at is not UNDEFINED and candidate > compared(ends_at):
                return None
            if interval_allows_occurrence(schedule, candidate, where):
                return candidate
            following = candidate + interval_ms
            candidate = following if js_is_safe_integer(following) and following <= MAX_DATE_MS else None
            checked += 1
        return None
    return _daily_next(schedule, after, where)


def merge_schedule_update(current: Schedule, incoming: object) -> object:
    """An edit to an interval schedule keeps the days, window and end it does not name (`Object.hasOwn`)."""
    if current.get("type", UNDEFINED) != "interval":
        return incoming
    if incoming is None or incoming is UNDEFINED:
        raise JsTypeError(f"Cannot read properties of {_nullish(incoming)} (reading 'type')")
    if prop(incoming, "type") != "interval":
        return incoming
    update = cast(Mapping[str, object], incoming)
    merged = dict(update)
    if "weekdays" not in update and js_truthy(weekdays := current.get("weekdays", UNDEFINED)):
        merged["weekdays"] = spread(weekdays, "current.weekdays")
    if "window" not in update and js_truthy(window := current.get("window", UNDEFINED)):
        merged["window"] = object_spread(window)
    if "endsAt" not in update and (ends_at := current.get("endsAt", UNDEFINED)) is not UNDEFINED:
        merged["endsAt"] = ends_at
    return merged


def limit_reset_occurrence(resets_at: object, last_run_for: object = UNDEFINED) -> float | None:
    """Just after the engine's reset, or None while that is not known; never at or before the run it already had."""
    if resets_at is None or not is_js_number(resets_at) or not math.isfinite(cast(float, resets_at)):
        return None
    at = float(cast(float, resets_at)) + AFTER_RESET_MS
    return None if last_run_for is not UNDEFINED and at <= compared(last_run_for) else at


def runs_once(schedule: Schedule) -> bool:
    """be/ai/shared/limit-reset.ts: a fixed time, or the next reset only."""
    kind = schedule.get("type", UNDEFINED)
    return kind == "once" or (kind == "limit_reset" and schedule.get("repeat", UNDEFINED) != "every_reset")
