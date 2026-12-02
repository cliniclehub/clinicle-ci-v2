"""JavaScript Date's local time, for a zone named explicitly, on the rules Node itself wrote (core/jszones.py).

The Node server tells local time with `new Date(...)`, `getDay()`, `setDate()` and `setHours()` in the zone its process
runs in (`TZ`, which a Cloud home changes at run time). These functions take that zone as an argument and never read
Python's own: a shadow comparison names the zone the server was in.

Instants and local times are whole milliseconds. Reading an instant to local time is ICU's offset at that instant, as
`Intl.DateTimeFormat` gives it. Reading a local time back (ES `UTC(t)`) is V8's: ICU's `getOffsetFromLocal` with
`UCAL_TZ_LOCAL_FORMER` both ways, so a wall time a spring-forward skips is read with the offset before the change, and
one a fall-back repeats is its first instant (what zoneinfo calls fold=0). Only instants inside the rules' domain
(1970-01-01 to 2101-01-01) can be read, and only local times two days inside it; anything else raises DomainError.

One difference from Node is known: V8's Date keeps a cache that takes no zone to change its offset twice within 19
days. ICU has a few such pairs (Brazil in 2000, Argentina in 2004, Western Sahara in 1976, Gaza and Hebron from the
2040s), and between them Node's Date getters can answer the outer offset, depending on what was asked before. These
functions answer ICU's offset, as Intl does; `near_short_pair` says where Node's Date may not, so a caller can leave
those instants out.
"""

from __future__ import annotations

import bisect
import itertools
from functools import cache
from typing import Final, NamedTuple

from . import jszones, nodetables
from .jscompat import civil_from_days, days_from_civil

__all__ = [
    "DATE_CACHE_SPAN_MS",
    "DOMAIN_END_MS",
    "DOMAIN_START_MS",
    "ICU_VERSION",
    "MAX_TIME_MS",
    "MS_PER_DAY",
    "TZ_VERSION",
    "DomainError",
    "LocalFields",
    "UnknownZone",
    "Zone",
    "date_utc",
    "local_fields",
    "local_time",
    "local_to_utc",
    "make_date",
    "make_day",
    "make_time",
    "near_short_pair",
    "offset_at",
    "resolve_zone",
    "set_date",
    "set_hours",
    "short_pair_windows",
    "time_clip",
    "zone",
]

TZ_VERSION: Final = jszones.TZ_VERSION
# The selected tables' ICU: core/jszones.py holds the same rules under each ICU of jszones.ICU_VERSIONS.
ICU_VERSION: Final = nodetables.ICU
DOMAIN_START_MS: Final = jszones.DOMAIN_START_MS
DOMAIN_END_MS: Final = jszones.DOMAIN_END_MS
MS_PER_DAY: Final = 86_400_000
MAX_TIME_MS: Final = 8_640_000_000_000_000
# V8 reads a local time back only this close to the edge of time (DateCache::kMaxTimeBeforeUTCInMs): ten days more.
_MAX_LOCAL_MS: Final = MAX_TIME_MS + 10 * MS_PER_DAY
# A local time is read back only this far inside the domain, so every instant it could be (no offset passes 26 hours)
# and every change that could decide it lie inside too.
_LOCAL_MARGIN_MS: Final = 2 * MS_PER_DAY
# V8's DateCache (kDefaultDSTDeltaInSec): it takes no zone to change its offset twice within this span.
DATE_CACHE_SPAN_MS: Final = 19 * MS_PER_DAY
# V8's MakeDay: years and months outside these give NaN.
_MAX_YEAR: Final = 1_000_000
_MAX_MONTH: Final = 10_000_000


class UnknownZone(ValueError):
    """A zone name `Intl.DateTimeFormat` refuses, with V8's message."""

    def __init__(self, name: str) -> None:
        super().__init__(f"Invalid time zone specified: {name}")
        self.name = name


class DomainError(ValueError):
    """An instant or local time outside the rules Node wrote: the answer is not known here, so it is skipped."""


class LocalFields(NamedTuple):
    """What a Date's local getters return: getFullYear, getMonth (0 is January), getDate, getDay (0 is Sunday),
    getHours, getMinutes, getSeconds, getMilliseconds."""

    year: int
    month: int
    date: int
    day: int
    hours: int
    minutes: int
    seconds: int
    ms: int


class Zone(NamedTuple):
    """One resolved zone: `starts[i]` is the instant from which `offsets[i]` holds (`starts[0]` is the domain's start),
    and `thresholds[i]` the earliest local time read back with `offsets[i + 1]`."""

    name: str
    starts: tuple[int, ...]
    offsets: tuple[int, ...]
    thresholds: tuple[int, ...]


def resolve_zone(name: str) -> str | None:
    """What `new Intl.DateTimeFormat("en-US", {timeZone: name}).resolvedOptions().timeZone` gives, or None where it
    throws. Intl folds ASCII case only, so a name holding any other character is refused.

    One kind of name Intl accepts is refused here: ES2024's offset ids ("+05:30", "-08:00", "+05", "-00", which it
    resolves to "+05:30", "-08:00", "+05:00", "+00:00") name no zone, so the rules Node wrote hold none. A process whose
    TZ is "GMT+5" is in "+05:00" by Intl's reading; a comparison in such a zone is skipped, never guessed."""
    if not name.isascii():
        return None
    return jszones.NAMES.get(name.lower())


def zone(name: str) -> Zone:
    """The rules of the zone `name` resolves to; UnknownZone if Intl would refuse it."""
    resolved = resolve_zone(name)
    if resolved is None:
        raise UnknownZone(name)
    return _decode(resolved)


@cache
def _decode(name: str) -> Zone:
    offsets_text, changes_text = jszones.RULES[name].split("|")
    table = [int(seconds) * 1000 for seconds in offsets_text.split(",")]
    starts = [DOMAIN_START_MS]
    offsets = [table[0]]
    for change in changes_text.split(",") if changes_text else []:
        starts.append(starts[-1] + int(change[:-1], 36) * 1000)
        offsets.append(table[int(change[-1], 36)])
    # ICU's OlsonTimeZone reads a local time with the offset of the latest change whose instant plus the larger of the
    # offsets on either side it has reached (UCAL_TZ_LOCAL_FORMER both for a gap and for a repeat).
    thresholds = [starts[index] + max(offsets[index - 1], offsets[index]) for index in range(1, len(starts))]
    if any(later <= earlier for earlier, later in itertools.pairwise(thresholds)):
        raise AssertionError(f"{name}: changes closer than their offsets; the rules need ICU's linear search")
    return Zone(name, tuple(starts), tuple(offsets), tuple(thresholds))


def short_pair_windows(where: Zone) -> tuple[tuple[int, int], ...]:
    """Where Node's own Date may not answer the zone's offset: from 19 days before the first of two changes less than
    19 days apart to 19 days after the second (V8's DateCache; see the module's docstring)."""
    return _windows(where.name)


@cache
def _windows(name: str) -> tuple[tuple[int, int], ...]:
    starts = _decode(name).starts
    return tuple(
        (first - DATE_CACHE_SPAN_MS, second + DATE_CACHE_SPAN_MS)
        for first, second in itertools.pairwise(starts[1:])
        if second - first < DATE_CACHE_SPAN_MS
    )


def near_short_pair(where: Zone, low: float, high: float) -> bool:
    """Whether any instant from `low` to `high` lies in one of the zone's short_pair_windows."""
    return any(start <= high and low <= end for start, end in short_pair_windows(where))


def _instant(value: int) -> int:
    if not DOMAIN_START_MS <= value < DOMAIN_END_MS:
        raise DomainError(f"instant {value} is outside the zone rules ({DOMAIN_START_MS} to {DOMAIN_END_MS})")
    return value


def offset_at(where: Zone, at: int) -> int:
    """The zone's UTC offset at an instant, in milliseconds (positive east of Greenwich)."""
    return where.offsets[bisect.bisect_right(where.starts, _instant(at)) - 1]


def local_time(where: Zone, at: int) -> int:
    """ES LocalTime(t): the instant moved by the zone's offset, so its UTC fields read as the wall clock."""
    return at + offset_at(where, at)


def local_fields(where: Zone, at: int) -> LocalFields:
    """`new Date(at)`'s local getters in the zone."""
    days, within = divmod(local_time(where, at), MS_PER_DAY)
    year, month, date = civil_from_days(days)
    hours, rest = divmod(within, 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, ms = divmod(rest, 1000)
    return LocalFields(year, month - 1, date, (days + 4) % 7, hours, minutes, seconds, ms)


def local_to_utc(where: Zone, local: int) -> int:
    """ES UTC(t) as V8 computes it: the instant a wall time names, the offset before a change for a skipped one and
    the first instant of a repeated one."""
    if not DOMAIN_START_MS + _LOCAL_MARGIN_MS <= local < DOMAIN_END_MS - _LOCAL_MARGIN_MS:
        raise DomainError(f"local time {local} is outside the zone rules, less two days at each end")
    return local - where.offsets[bisect.bisect_right(where.thresholds, local)]


def time_clip(value: float) -> int | None:
    """ES TimeClip, as `new Date(value)` applies it: toward zero to a whole millisecond, None (NaN) past 8.64e15."""
    if value != value or abs(value) > MAX_TIME_MS:  # NaN, or out of range (infinities included)
        return None
    return int(value)


def make_day(year: int, month: int, date: int) -> int | None:
    """V8's MakeDay for whole numbers: days from 1970-01-01, the month carried into the year; None (NaN) for a year or
    month past V8's bounds."""
    if not (-_MAX_YEAR <= year <= _MAX_YEAR and -_MAX_MONTH <= month <= _MAX_MONTH):
        return None
    carried, month_index = divmod(month, 12)
    return days_from_civil(year + carried, month_index + 1, 1) + date - 1


def make_time(hours: int, minutes: int, seconds: int, ms: int) -> int:
    return hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + ms


def make_date(day: int | None, time: int) -> int | None:
    return None if day is None else day * MS_PER_DAY + time


def date_utc(year: int, month: int = 0, date: int = 1, hours: int = 0, minutes: int = 0, seconds: int = 0,
             ms: int = 0) -> int | None:  # fmt: skip
    """`Date.UTC(...)` for whole numbers: a year from 0 to 99 means 1900 to 1999, the month carries (12 is January of
    the next year), and None (NaN) past TimeClip. Exact while the parts stay within 2**53, as every caller's do."""
    full_year = 1900 + year if 0 <= year <= 99 else year
    value = make_date(make_day(full_year, month, date), make_time(hours, minutes, seconds, ms))
    return None if value is None else time_clip(value)


def _set_local(where: Zone, local: int | None) -> int | None:
    """V8's SetLocalDateValue: a local time read back to an instant, then TimeClip; None (NaN) for one past the edge."""
    if local is None or abs(local) > _MAX_LOCAL_MS:
        return None
    return time_clip(local_to_utc(where, local))


def set_date(where: Zone, at: int, date: int) -> int | None:
    """`d.setDate(date)` on a Date holding the instant `at`: the same local year, month and time of day, with that day
    of the month (carried into the next or previous months as MakeDay carries it)."""
    days, within = divmod(local_time(where, at), MS_PER_DAY)
    year, month, _ = civil_from_days(days)
    return _set_local(where, make_date(make_day(year, month - 1, date), within))


def set_hours(where: Zone, at: int, hours: int, minutes: int | None = None, seconds: int | None = None,
              ms: int | None = None) -> int | None:  # fmt: skip
    """`d.setHours(hours, minutes?, seconds?, ms?)`: the same local day, those clock fields; an argument left out
    keeps the Date's own."""
    days, within = divmod(local_time(where, at), MS_PER_DAY)
    minute = (within // 60_000) % 60 if minutes is None else minutes
    second = (within // 1000) % 60 if seconds is None else seconds
    milli = within % 1000 if ms is None else ms
    return _set_local(where, make_date(days, make_time(hours, minute, second, milli)))
