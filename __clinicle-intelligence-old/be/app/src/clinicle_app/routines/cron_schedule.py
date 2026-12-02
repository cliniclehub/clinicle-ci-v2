"""Cron schedules (be/ai/shared/routine-schedule.ts): checked once at the trust boundary, and their next runs, on the
croner port (croner.py). Error messages are the TypeScript's, byte for byte, with the class each is thrown as.

The input is JSON as the request or the stored file held it. A timezone is accepted as Intl accepts it, which Node's
own acceptance table (core/jszones.py) says: any ASCII case, ICU's extra names, none of Factory, Etc/Unknown,
posix/... or right/.... An instant outside the zone rules Node wrote (jstime.DomainError) and a pattern croner reads
as a date (croner.OnceUnknowable) are raised as they are: the answer is not known here. Every search is answered, to
the year 3000, as the Node server's is.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from typing import Final, cast

from ..core import jstime
from ..core.jscompat import JS_WHITESPACE, UNDEFINED, js_is_integer, js_len, js_trim
from .croner import Cron, CronZone, JsError, Run

__all__ = [
    "MAX_EXPRESSION_LENGTH",
    "MAX_PREVIEW_RUNS",
    "CronError",
    "calculation_date",
    "cron_calculator",
    "future_runs",
    "next_cron_runs",
    "normalize_cron_schedule",
]

MAX_EXPRESSION_LENGTH: Final = 256
MAX_PREVIEW_RUNS: Final = 1000
# Minute precision bounds even a full-day historical fold at 1440 extra candidates.
_FOLD_CANDIDATES: Final = 1440
_KEYS: Final = ("type", "expression", "timeZone")
# /\s+/g and /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/ (ASCII classes; $ only at the very end).
_SPACES: Final = re.compile("[" + re.escape(JS_WHITESPACE) + "]+")
_ZONE_NAME: Final = re.compile(r"[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+")

_INVALID_SCHEDULE: Final = "Choose a valid cron schedule"
_ONLY_KEYS: Final = (
    "Cron schedules accept only type, expression and timeZone; start/end dates and other restrictions are not supported"
)
_FIVE_FIELDS: Final = "Cron must have five fields: minute hour day-of-month month weekday (no seconds, year, or macros)"
_ZONE_SHAPE: Final = "Choose an IANA timezone such as America/New_York, Asia/Kolkata, or UTC"
_ZONE_UNKNOWN: Final = "Choose a valid IANA timezone such as America/New_York, Asia/Kolkata, or UTC"


class CronError(JsError):
    """An error the cron functions throw (`new Error(...)`, or croner's own from a search)."""

    def __init__(self, message: str, name: str = "Error") -> None:
        super().__init__(name, message)


def cron_calculator(value: object) -> tuple[dict[str, object], Cron]:
    """cronCalculator: the schedule as it is kept (type, expression, timeZone, in that order) and its calculator."""
    if not isinstance(value, Mapping):  # `!value || typeof value !== "object" || Array.isArray(value)`
        raise CronError(_INVALID_SCHEDULE)
    fields = cast(Mapping[str, object], value)
    expression = fields.get("expression", UNDEFINED)
    if fields.get("type", UNDEFINED) != "cron" or not isinstance(expression, str):
        raise CronError(_INVALID_SCHEDULE)
    if any(key not in _KEYS for key in fields):
        raise CronError(_ONLY_KEYS)
    expression = _SPACES.sub(" ", js_trim(expression))
    if js_len(expression) > MAX_EXPRESSION_LENGTH or len(expression.split(" ")) != 5 or "@" in expression:
        raise CronError(_FIVE_FIELDS)
    zone_value = fields.get("timeZone", UNDEFINED)
    time_zone = js_trim(zone_value) if isinstance(zone_value, str) else ""
    if js_len(time_zone) > 128 or not (time_zone == "UTC" or _ZONE_NAME.fullmatch(time_zone)):
        raise CronError(_ZONE_SHAPE)
    # `new Intl.DateTimeFormat("en-US", { timeZone }).format(0)` throws for a name Intl does not accept
    if jstime.resolve_zone(time_zone) is None:
        raise CronError(_ZONE_UNKNOWN)
    try:
        cron = Cron(expression, CronZone(time_zone, jstime.zone(time_zone)))
    except JsError as error:
        raise CronError(f"Invalid cron expression: {error.message}") from error
    return {"type": "cron", "expression": expression, "timeZone": time_zone}, cron


def calculation_date(after: float) -> int:
    """calculationDate: `new Date(after)` (TimeClip: toward zero), refused when it is not a valid date."""
    date = jstime.time_clip(after) if math.isfinite(after) else None
    if date is None:
        raise CronError("Choose a valid cron preview date")
    return date


def future_runs(cron: Cron, after: float, count: int) -> list[int]:
    """futureRuns: the first `count` runs strictly after `after`, each later than the one before. croner takes a
    repeated wall time's first occurrence, so from inside the second one its first candidates can lie in the past:
    more are asked for, doubling up to count + 1440, and those discarded."""
    start = calculation_date(after)
    maximum = count + _FOLD_CANDIDATES
    requested = count
    # nextRuns(requested, from) computes `requested` runs from the same start each time, so one stream serves every
    # round; each run's wall clock is found as nextRuns finds it, and its instant only when read below.
    stream = cron.runs(start)
    candidates: list[Run] = []
    ended = False
    while True:
        while not ended and len(candidates) < requested:
            run = next(stream, None)
            if run is None:
                ended = True
            else:
                candidates.append(run)
        runs: list[int] = []
        for candidate in candidates[:requested]:
            at = candidate.time()
            if at > (runs[-1] if runs else after):
                runs.append(at)
            if len(runs) == count:
                return runs
        if len(candidates) < requested or requested == maximum:
            return runs
        requested = min(maximum, requested * 2)


def normalize_cron_schedule(value: object, after: float) -> dict[str, object]:
    """normalizeCronSchedule: the schedule, refused when it has no run after `after`."""
    schedule, cron = cron_calculator(value)
    if not future_runs(cron, after, 1):
        raise CronError("This cron expression has no future runs. Choose dates that exist.")
    return schedule


def next_cron_runs(schedule: object, after: float, count: object) -> list[int]:
    """nextCronRuns: strictly future instants, 1 to 1000 of them."""
    if not js_is_integer(count) or cast(float, count) < 1 or cast(float, count) > MAX_PREVIEW_RUNS:
        raise CronError("Choose between 1 and 1000 cron preview runs")
    _, cron = cron_calculator(schedule)
    return future_runs(cron, after, int(cast(float, count)))
