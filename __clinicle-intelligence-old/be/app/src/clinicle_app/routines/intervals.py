"""When an interval routine may run: its days, its hours and its end, read in local time
(be/ai/server/routine-intervals.ts).

The server reads them in its own process's zone, which it may change at run time; here the caller names it (a
core.jstime Zone). A schedule is a JSON object as the TypeScript types it: a field typed as a number is a number (any
double), and an optional one may also be null or an empty array, which JavaScript reads as it reads them (`endsAt: null`
is a restriction, compared as 0; `weekdays: []` is truthy and allows no day). Numbers are doubles, as in JavaScript.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Final, cast

from ..core import jstime
from ..core.jscompat import UNDEFINED, is_js_number, js_is_safe_integer, js_to_string, js_truthy
from ..core.jsvalues import JsTypeError, js_math_min
from ._coerce import NAN, compared, js_ceil, js_divide, js_floor, js_string, number_or_null, prop

__all__ = [
    "INTERVAL_RESTRICTION_SEARCH_MS",
    "MAX_DATE_MS",
    "clock_minutes",
    "interval_allows_occurrence",
    "interval_has_restrictions",
    "is_same_local_day",
    "latest_interval_occurrence",
    "next_aligned_interval",
]

Schedule = Mapping[str, object]

MAX_DATE_MS: Final = 8_640_000_000_000_000
_LOCAL_DAY_MS: Final = 24 * 60 * 60_000
INTERVAL_RESTRICTION_SEARCH_MS: Final = 9 * _LOCAL_DAY_MS
# /^([01]\d|2[0-3]):([0-5]\d)$/: JavaScript's \d is ASCII and, without the m flag, $ is only the end.
_CLOCK_TIME: Final = re.compile(r"([01][0-9]|2[0-3]):([0-5][0-9])")


def clock_minutes(value: object) -> int | None:
    """Minutes past midnight of an "HH:MM" time; None for anything else (`exec` reads String(value))."""
    match = _CLOCK_TIME.fullmatch(js_string(value))
    return int(match[1]) * 60 + int(match[2]) if match else None


def interval_has_restrictions(schedule: Schedule) -> bool:
    """A day, a window or an end is set: `!== undefined`, so null counts."""
    return any(schedule.get(key, UNDEFINED) is not UNDEFINED for key in ("weekdays", "window", "endsAt"))


def _every_ms(schedule: Schedule) -> float:
    return number_or_null(schedule.get("everyMinutes", UNDEFINED)) * 60_000


class _Local:
    """`new Date(at)` whose getters are read only when the code reads them, as NaN for an invalid date."""

    def __init__(self, at: float, where: jstime.Zone) -> None:
        self._at = jstime.time_clip(at)
        self._where = where
        self._fields: jstime.LocalFields | None = None

    def _read(self) -> jstime.LocalFields | None:
        if self._at is None:
            return None
        if self._fields is None:
            self._fields = jstime.local_fields(self._where, self._at)
        return self._fields

    def day(self) -> float:
        fields = self._read()
        return NAN if fields is None else fields.day

    def minute_of_day(self) -> float:
        fields = self._read()
        return NAN if fields is None else fields.hours * 60 + fields.minutes


def _includes(days: object, day: float) -> bool:
    """`days.includes(day)` for a truthy `weekdays`: an array by SameValueZero, a string by its text."""
    if isinstance(days, list):
        return any(is_js_number(item) and item == day for item in cast(list[object], days))
    if isinstance(days, str):
        return js_to_string(day) in days
    raise JsTypeError("schedule.weekdays.includes is not a function")


def interval_allows_occurrence(schedule: Schedule, at: float, where: jstime.Zone) -> bool:
    ends_at = schedule.get("endsAt", UNDEFINED)
    if ends_at is not UNDEFINED and at > compared(ends_at):
        return False
    date = _Local(at, where)
    weekdays = schedule.get("weekdays", UNDEFINED)
    if js_truthy(weekdays) and not _includes(weekdays, date.day()):
        return False
    window = schedule.get("window", UNDEFINED)
    if js_truthy(window):
        minute = date.minute_of_day()
        start = clock_minutes(prop(window, "start"))
        end = clock_minutes(prop(window, "end"))
        if minute < compared(start) or minute >= compared(end):
            return False
    return True


def is_same_local_day(left: float, right: float, where: jstime.Zone) -> bool:
    """The two instants fall on one local calendar day (an invalid date is on none)."""
    a, b = jstime.time_clip(left), jstime.time_clip(right)
    if a is None or b is None:
        return False
    first, second = jstime.local_fields(where, a), jstime.local_fields(where, b)
    return (first.year, first.month, first.date) == (second.year, second.month, second.date)


def next_aligned_interval(schedule: Schedule, after: float) -> float | None:
    """The first instant on the interval's grid after `after` (the anchor itself while it is still ahead)."""
    anchor = number_or_null(schedule.get("anchorAt", UNDEFINED))
    if anchor > after:
        return cast(float, schedule["anchorAt"])
    interval_ms = _every_ms(schedule)
    # Math.floor of the double quotient, not Python's floor division: they part when the quotient rounds up to a whole.
    intervals_elapsed = js_floor(js_divide(float(after) - anchor, interval_ms))
    candidate = anchor + (intervals_elapsed + 1) * interval_ms
    return candidate if js_is_safe_integer(candidate) and candidate <= MAX_DATE_MS else None


def latest_interval_occurrence(schedule: Schedule, at: float, where: jstime.Zone) -> float | None:
    """The latest instant on the grid at or before `at` (and the end) that its days and window allow, searching back
    nine days at most."""
    interval_ms = _every_ms(schedule)
    ends_at = schedule.get("endsAt", UNDEFINED)
    ceiling = js_math_min(at, at if ends_at is None or ends_at is UNDEFINED else ends_at)
    anchor = number_or_null(schedule.get("anchorAt", UNDEFINED))
    if anchor > ceiling:
        return None
    candidate = anchor + js_floor(js_divide(ceiling - anchor, interval_ms)) * interval_ms
    if not interval_has_restrictions(schedule):
        return candidate
    max_candidates = js_ceil(js_divide(INTERVAL_RESTRICTION_SEARCH_MS, interval_ms)) + 2
    checked = 0
    while checked < max_candidates:
        if interval_allows_occurrence(schedule, candidate, where):
            return candidate
        previous = candidate - interval_ms
        if not js_is_safe_integer(previous) or previous < anchor:
            return None
        candidate = previous
        checked += 1
    return None
