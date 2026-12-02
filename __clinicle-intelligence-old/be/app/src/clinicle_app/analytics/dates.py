"""analytics/time.ts: calendar days, presets and time windows in a catalog's time zone.

Wall-clock time is `Intl.DateTimeFormat`'s, which is ICU's offset at an instant: core/jstime.py on the rules Node wrote
(core/jszones.py). An instant outside those rules raises `jstime.DomainError` and a zone they do not hold
`jstime.UnknownZone`: the shadow then skips the comparison, as it cannot know Node's answer. `Date.UTC` is V8's: a year
from 0 to 99 is 1900 to 1999 and a month or day past its range carries (`jstime.date_utc`).
"""

from __future__ import annotations

from contextvars import ContextVar
from typing import Final, NamedTuple

from ..core import jstime
from ..core.jscompat import civil_from_days, iso_ms, js_number

_MS_PER_DAY: Final = 86_400_000


class Day(NamedTuple):
    y: int
    m: int
    d: int


class NotADate(ValueError):
    """`Date.UTC` gave NaN: Node would print NaN or throw where this cannot follow it."""


class ZoneRulesUnknown(ValueError):
    """The server's tz or ICU is not that of the app's zone rules: its wall clock is not known here."""


# Whether the server's tz and ICU are the generated rules' (the handshake's): the shadow sets it per comparison.
ZONES_TRUSTED: Final = ContextVar("analytics_zones_trusted", default=True)


def date_utc(year: int, month: int, date: int, hours: int = 0, minutes: int = 0, seconds: int = 0) -> int:
    value = jstime.date_utc(year, month, date, hours, minutes, seconds)
    if value is None:
        raise NotADate(f"Date.UTC({year}, {month}, {date}) is NaN")
    return value


def _fields(instant: int) -> tuple[int, int, int]:
    """getUTCFullYear, getUTCMonth (0 is January) and getUTCDate."""
    year, month, day = civil_from_days(instant // _MS_PER_DAY)
    return year, month - 1, day


def _pad(value: int) -> str:
    text = js_number(value)
    return text if len(text) >= 2 else text.rjust(2, "0")


def day_string(day: Day) -> str:
    return f"{js_number(day.y)}-{_pad(day.m)}-{_pad(day.d)}"


def add_days(day: Day, days: int) -> Day:
    year, month, date = _fields(date_utc(day.y, day.m - 1, day.d + days))
    return Day(year, month + 1, date)


def add_months(day: Day, months: int) -> Day:
    """The same day of the month `months` later, clamped to the month's last day."""
    year, month, _ = _fields(date_utc(day.y, day.m - 1 + months, 1))
    _, _, last = _fields(date_utc(year, month + 1, 0))
    return Day(year, month + 1, min(day.d, last))


class WallClock(NamedTuple):
    y: int
    m: int
    d: int
    h: int
    mi: int
    s: int
    weekday: int  # Monday 0 to Sunday 6


def wall_clock(instant: float, timezone: str) -> WallClock:
    """`Intl.DateTimeFormat("en-US", {timeZone, hourCycle: "h23", ...}).formatToParts(new Date(instant))` as numbers."""
    if not ZONES_TRUSTED.get():
        raise ZoneRulesUnknown(timezone)
    at = jstime.time_clip(instant)
    if at is None:
        raise NotADate("Invalid time value")
    fields = jstime.local_fields(jstime.zone(timezone), at)
    return WallClock(
        fields.year, fields.month + 1, fields.date, fields.hours, fields.minutes, fields.seconds, (fields.day + 6) % 7
    )


def _offset_at(instant: int, timezone: str) -> int:
    clock = wall_clock(instant, timezone)
    return date_utc(clock.y, clock.m - 1, clock.d, clock.h, clock.mi, clock.s) - (instant // 1000) * 1000


def local_midnight_utc(day: Day, timezone: str) -> int:
    """The UTC instant of local midnight starting `day` in `timezone`."""
    guess = date_utc(day.y, day.m - 1, day.d)
    first = guess - _offset_at(guess, timezone)
    return guess - _offset_at(first, timezone)


def today(now: float, timezone: str) -> Day:
    clock = wall_clock(now, timezone)
    return Day(clock.y, clock.m, clock.d)


def preset_days(preset: str, now: float, timezone: str) -> tuple[Day, Day] | None:
    """Calendar days [start, end) for a preset; None for all time. Weeks start on Monday."""
    current = today(now, timezone)
    weekday = wall_clock(now, timezone).weekday
    monday = add_days(current, -weekday)
    first_of_month = current._replace(d=1)
    next_month = add_days(first_of_month._replace(d=28), 4)
    if preset == "today":
        return current, add_days(current, 1)
    if preset == "yesterday":
        return add_days(current, -1), current
    if preset == "this_week":
        return monday, add_days(monday, 7)
    if preset == "last_week":
        return add_days(monday, -7), monday
    if preset == "this_month":
        return first_of_month, next_month._replace(d=1)
    if preset == "last_month":
        previous = add_days(first_of_month, -1)
        return previous._replace(d=1), first_of_month
    if preset == "last_7_days":
        return add_days(current, -6), add_days(current, 1)
    if preset == "last_30_days":
        return add_days(current, -29), add_days(current, 1)
    if preset == "all_time":
        return None
    raise ValueError(f"no preset {preset}")  # the switch has no default: Node returns undefined, never reached


def explicit_days(start: str, end: str) -> tuple[Day, Day]:
    return _parse(start), add_days(_parse(end), 1)


def _parse(value: str) -> Day:
    """`const [y, m, d] = value.split("-").map(Number)` of a plan's YYYY-MM-DD (the schema's pattern)."""
    parts = value.split("-")
    if len(parts) != 3 or not all(part.isascii() and part.isdigit() for part in parts):
        raise NotADate(f"{value} is not YYYY-MM-DD")
    return Day(int(parts[0]), int(parts[1]), int(parts[2]))


def time_window(days: tuple[Day, Day], storage: dict[str, object]) -> dict[str, object]:
    """Boundaries as the time column stores them: local wall-clock time, or the UTC instants of local midnights."""
    zone = storage.get("timezone")
    if not isinstance(zone, str):
        raise NotADate("the time column names no zone")

    def bound(day: Day) -> str:
        if storage.get("storedAs") == "local":
            return f"{day_string(day)}T00:00:00"
        return iso_ms(local_midnight_utc(day, zone))[:19]

    start, end = days
    return {
        "from": bound(start),
        "to": bound(end),
        "label": {"from": day_string(start), "to": day_string(add_days(end, -1)), "timezone": zone},
    }
