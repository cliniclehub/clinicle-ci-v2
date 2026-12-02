"""What the records reports share, ported from be/ai/server/usage-ledger.ts: the date range a report covers, the month
files it reads, and a CSV cell a spreadsheet will not execute."""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Final

from ..core.jscompat import days_from_civil, iso_ms, js_number

MAX_RANGE_DAYS: Final = 366
DAY_MS: Final = 24 * 60 * 60_000
RANGE_ERROR: Final = "from and to must be YYYY-MM-DD, from no later than to, at most a year apart"
_DAY: Final = re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})\Z")


@dataclass(frozen=True)
class DateRange:
    from_ms: int
    to_ms: int

    @property
    def from_iso(self) -> str:
        return iso_ms(self.from_ms)

    @property
    def to_iso(self) -> str:
        return iso_ms(self.to_ms)


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def utc_ms(year: int, month_index: int, day: int, hour: int, minute: int, second: int, millis: int) -> int:
    """`Date.UTC` for the values this module passes: a year 0 to 99 means 1900 to 1999, as in JavaScript."""
    if 0 <= year <= 99:
        year += 1900
    year += month_index // 12
    month_index %= 12
    days = days_from_civil(year, month_index + 1, 1) + day - 1
    return (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis


def civil(ms: int) -> tuple[int, int, int]:
    """UTC (year, month index, day) of a time, as getUTCFullYear/getUTCMonth/getUTCDate read it."""
    stamp = iso_ms(ms)
    if stamp[0] in "+-":
        year, rest = int(stamp[:7]), stamp[8:]
    else:
        year, rest = int(stamp[:4]), stamp[5:]
    return year, int(rest[0:2]) - 1, int(rest[3:5])


def month_key(ms: int) -> str:
    year, month_index, _ = civil(ms)
    return f"{year}-{month_index + 1:02d}"


def parse_usage_range(start: str | None, end: str | None, now: int | None = None) -> DateRange | None:
    """usage-ledger.ts parseUsageRange: whole UTC days, from no later than to, at most 366 days apart."""
    current = now_ms() if now is None else now

    def parse(value: str, end_of_day: bool) -> int | None:
        match = _DAY.search(value)
        if match is None:
            return None
        year, month, day = (int(part) for part in match.groups())
        stamp = utc_ms(
            year,
            month - 1,
            day,
            23 if end_of_day else 0,
            59 if end_of_day else 0,
            59 if end_of_day else 0,
            999 if end_of_day else 0,
        )
        _, got_month, got_day = civil(stamp)
        # Reject 2026-02-31 style rollovers.
        return stamp if got_month == month - 1 and got_day == day else None

    if start:
        first = parse(start, False)
    else:
        year, month_index, _ = civil(current)
        first = utc_ms(year, month_index, 1, 0, 0, 0, 0)
    last = parse(end, True) if end else current
    if first is None or last is None or first > last:
        return None
    if last - first > MAX_RANGE_DAYS * DAY_MS:
        return None
    return DateRange(first, last)


_FORMULA_FIRST: Final = "=+-@\t\r"


def csv_cell(value: str | int | float | None) -> str:
    """usage-ledger.ts csvCell: a leading formula character (/^[=+\\-@\\t\\r]/) is neutralised, then the cell is
    quoted where CSV needs it (/[",\\n\\r]/)."""
    if value is None:
        return ""
    text = value if isinstance(value, str) else js_number(value)
    safe = f"'{text}" if text and text[0] in _FORMULA_FIRST else text
    if '"' in safe:
        return '"' + safe.replace('"', '""') + '"'
    return '"' + safe + '"' if "," in safe or "\n" in safe or "\r" in safe else safe
