"""croner 10.0.1 (node_modules/croner/dist/croner.js), ported line for line for the part the Node server reaches:
`new Cron(expression, {timezone, mode: "5-part", paused: true})` and `cron.nextRuns(count, date)`, which
be/ai/shared/routine-schedule.ts calls (cron_schedule.py ports that). Names follow croner's: `to_tz` is its toTZ `g()`,
`from_tz` its fromTZ `k()`, CronPattern and CronDate its classes. Error messages are croner's, byte for byte, with the
JavaScript class each is thrown as (JsError.name).

What the port keeps, because users meet it:
- toTZ reads an instant's wall clock as Intl formats it, here on the zone rules Node itself wrote (core/jstime.py).
- fromTZ is croner's own guess-and-probe, not ES `UTC(t)`: a wall time a fall-back repeats is the instant its first
  guess lands on unless the instant exactly one hour earlier shows the same wall time, so in a zone whose clocks go back
  30 minutes (Australia/Lord_Howe) or two hours (Antarctica/Troll) it can be the later one; a wall time a spring-forward
  skips is the later of its two guesses.
- The pattern parser's quirks: in five-part mode the seconds are "0" and the year "*"; the star flags are set before
  `?` becomes `*` (so `0 9 1 * ?` and `0 9 ? * 1` run every day); names are replaced in order (`sunday` is "0day",
  refused); `#` with nothing after it is every such weekday, `1#1#2` the first; a step needs `*` or a range before it.
- CronDate's `apply` checks days against a table without leap years (so 29 February normalises, to itself), and the
  search stops at the year 3000.

Three differences of form, none changing an answer:
- croner's `recurse` calls itself once a step (`0 9 30 2 *` takes 2,921 from 2026, `0 9 31 4,6,9,11 *` 8,761); here
  it is a loop, and so is the Node server's (routine-schedule.ts hands each call back to one: as nested calls, a long
  search ran out of stack and the user was told "Maximum call stack size exceeded"). Both search to the year 3000.
- croner's `_findMatch` works out the nearest weekday of every `W` day again for each day it tries; here once per
  month searched (`_find_next`), so that a search to the year 3000 through 31 `W` days takes 0.2 s here, not 3.1.
- Each run's wall clock follows from the previous run's (croner's cursor is the previous wall-clock CronDate), so the
  runs are found without the zone; an instant is computed from its wall clock (fromTZ) only when Run.time() is asked,
  in order, as futureRuns reads them. An instant outside the rules Node wrote (1970 to 2100) raises
  jstime.DomainError, also not known here; so does a start the rules do not cover, except from 3000-01-02Z on, where
  the wall clock is in the year 3000 in every zone and the search ends at once.

A pattern holding ":" after its first character is read by croner as one date (`Date.parse`), not a pattern: that is
OnceUnknowable here, since V8's lenient date parser is not ported.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from typing import Final, NamedTuple

from ..core import jstime
from ..core.jscompat import JS_WHITESPACE, civil_from_days, js_len, js_number, js_parse_int, js_string_to_number

__all__ = [
    "Cron",
    "CronPattern",
    "CronZone",
    "JsError",
    "OnceUnknowable",
    "Run",
    "from_tz",
    "to_tz",
]

# croner's `O` (the bit of each nth weekday) and `P` (days in each month, February never 29).
NTH: Final = (1, 2, 4, 8, 16)
P: Final = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
# A CronDate's fields, in this order, in one list.
YEAR, MONTH, DAY, HOUR, MINUTE, SECOND, MS = range(7)
# croner's `f`: each level of the search, the field it carries into, and the offset of its value into the pattern.
F: Final = ((MONTH, YEAR, 0), (DAY, MONTH, -1), (HOUR, DAY, 0), (MINUTE, HOUR, 0), (SECOND, MINUTE, 0))
# recurse: `(e.starYear ? this.year >= 3e3 : ...) ? null`; in five-part mode the year is always "*".
YEAR_LIMIT: Final = 3000
# The options routine-schedule.ts gives: croner's defaults for these (legacyMode, so day of month OR day of week).
DOM_AND_DOW: Final = False
HOUR_MS: Final = 3_600_000
DAY_MS: Final = 86_400_000
# From here every zone's wall clock is in the year 3000 or later (no offset passes 14 hours), and the search ends at
# its first step; up to a day before the edge of time, where croner's own arithmetic would overflow.
FAR_START: Final = 32_503_766_400_000  # Date.UTC(3000, 0, 2)
FAR_END: Final = jstime.MAX_TIME_MS - DAY_MS

Wall = tuple[int, int, int, int, int, int]
"""A wall clock as croner's toTZ returns it: year, month (1 is January), day, hour, minute, second."""


class JsError(Exception):
    """An error croner throws: the JavaScript class's name (Error, TypeError, RangeError) and its message."""

    def __init__(self, name: str, message: str) -> None:
        super().__init__(message)
        self.name = name
        self.message = message


class OnceUnknowable(Exception):
    """A pattern croner reads as a date with `Date.parse` (it holds ":" after its first character)."""


class CronZone(NamedTuple):
    """The timezone option as given (croner's messages quote it) and the rules Intl reads it with."""

    name: str
    where: jstime.Zone


def _to_tz_message(name: str) -> str:
    return (
        f"toTZ: Invalid timezone '{name}' or date. Please provide a valid IANA timezone (e.g., 'America/New_York', "
        "'Europe/Stockholm'). Original error: Invalid time value"
    )


def _date(value: int | None, zone: CronZone) -> int:
    """`new Date(value)` as croner hands it to toTZ next: an invalid Date makes formatToParts throw."""
    clipped = None if value is None else jstime.time_clip(value)
    if clipped is None:
        raise JsError("RangeError", _to_tz_message(zone.name))
    return clipped


def to_tz(at: int, zone: CronZone) -> Wall:
    """croner's toTZ `g()`: Intl.DateTimeFormat's year, month, day, hour, minute and second of the instant in the zone
    (an hour of 24 read as 0, which these never give)."""
    fields = jstime.local_fields(zone.where, at)
    return (fields.year, fields.month + 1, fields.date, fields.hours, fields.minutes, fields.seconds)


def _utc(wall: Wall) -> int | None:
    """croner's `T()`: `Date.UTC(y, m - 1, d, h, i, s)`."""
    year, month, day, hour, minute, second = wall
    return jstime.date_utc(year, month - 1, day, hour, minute, second)


def _known_utc(wall: Wall) -> int:
    """T() of a wall clock Intl gave, which is always a number."""
    value = _utc(wall)
    if value is None:
        raise jstime.DomainError(f"no instant for {wall}")
    return value


def from_tz(wall: Wall, zone: CronZone) -> int:
    """croner's fromTZ `k()` (with throwOnInvalid false): the instant a wall clock names in the zone."""
    # croner's names: t, r, a (n - i), o, h, then u and d, or l and y
    t = _date(_utc(wall), zone)
    r = to_tz(t, zone)
    a = t - _known_utc(r)  # T(s2) is t's own time
    o = _date(t + a, zone)
    h = to_tz(o, zone)
    if h == wall:
        u = _date(o - HOUR_MS, zone)
        d = to_tz(u, zone)
        return u if d == wall else o
    l_ = _date(o + t - _known_utc(h), zone)
    y = to_tz(l_, zone)
    if y == wall:
        return l_
    return o if o > l_ else l_


def _ascii_case(word: str) -> re.Pattern[str]:
    """`/word/gi` without the u flag: ASCII letters in either case, nothing else (Python's IGNORECASE would also take
    the long s and the Kelvin sign)."""
    return re.compile(
        "".join(f"[{char.upper()}{char.lower()}]" if char.isalpha() else re.escape(char) for char in word)
    )


_MONTH_NAMES: Final = tuple(
    (_ascii_case(name), str(number))
    for number, name in enumerate(
        ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), start=1
    )
)
_DAY_NAMES: Final = (
    (_ascii_case("-sun"), "-7"),
    *(
        (_ascii_case(name), str(number))
        for number, name in enumerate(("sun", "mon", "tue", "wed", "thu", "fri", "sat"))
    ),
)
# `this.pattern.match(/\S+/g)`: runs of anything but JavaScript's whitespace.
_PARTS: Final = re.compile("[^" + re.escape(JS_WHITESPACE) + "]+")
# throwAtIllegalCharacters: day of month (entry 3), day of week (entry 5), and the rest.
_ILLEGAL: Final = {
    3: re.compile(r"[^/*0-9,\-WwLl]"),
    5: re.compile(r"[^/*0-9,\-#Ll]"),
}
_ILLEGAL_OTHER: Final = re.compile(r"[^/*0-9,\-]")
# handleRangeWithStepping: /^(\d+)-(\d+)\/(\d+)$/ (ASCII digits; $ only at the very end).
_RANGE_WITH_STEP: Final = re.compile(r"([0-9]+)-([0-9]+)/([0-9]+)")


def _replace_all(text: str, names: tuple[tuple[re.Pattern[str], str], ...]) -> str:
    for name, number in names:
        text = name.sub(number, text)
    return text


def _type_of(value: object) -> str:
    return "number" if isinstance(value, int | float) else "string"


class CronPattern:
    """croner's CronPattern in five-part mode: which seconds, minutes, hours, days, months and weekdays match."""

    def __init__(self, pattern: str) -> None:
        self.pattern = pattern
        self.arrays: dict[str, list[int]] = {
            "second": [0] * 60,
            "minute": [0] * 60,
            "hour": [0] * 24,
            "day": [0] * 31,
            "month": [0] * 12,
            "dayOfWeek": [0] * 7,
            "nearestWeekdays": [0] * 31,
        }
        # croner's year array (10,000 entries) only matters for a year other than "*", which five-part mode never has.
        self.last_day_of_month = False
        self.last_weekday = False
        self.star_dom = False
        self.star_dow = False
        self.star_year = False
        self.use_and_logic = False
        self._parse()
        self.second = self.arrays["second"]
        self.minute = self.arrays["minute"]
        self.hour = self.arrays["hour"]
        self.day = self.arrays["day"]
        self.month = self.arrays["month"]
        self.day_of_week = self.arrays["dayOfWeek"]
        # The days whose nearest weekday matches, in order (croner walks all 31 entries for the set ones).
        self.nearest = tuple(index for index, value in enumerate(self.arrays["nearestWeekdays"]) if value)
        # Each field's array by CronDate field (no year).
        self.by_field: tuple[list[int], ...] = ([], self.month, self.day, self.hour, self.minute, self.second)

    def _parse(self) -> None:
        parts = _PARTS.findall(self.pattern) or [""]
        count = len(parts)
        if count < 5 or count > 7:
            raise JsError(
                "TypeError",
                "CronPattern: invalid configuration format ('" + self.pattern
                + "'), exactly five, six, or seven space separated parts are required.",
            )  # fmt: skip
        if count != 5:
            raise JsError(
                "TypeError",
                f"CronPattern: mode '5-part' requires exactly 5 parts, but pattern '{self.pattern}' has {count} parts.",
            )
        e = ["0", *parts, "*"]  # five parts: "0" seconds before, "*" year after
        if e[3].upper() == "LW":
            self.last_weekday = True
            e[3] = ""
        elif "L" in e[3].upper():
            e[3] = e[3].replace("L", "").replace("l", "")
            self.last_day_of_month = True
        if e[3] == "*":
            self.star_dom = True
        if e[6] == "*":
            self.star_year = True
        if js_len(e[4]) >= 3:
            e[4] = _replace_all(e[4], _MONTH_NAMES)
        if js_len(e[5]) >= 3:
            e[5] = _replace_all(e[5], _DAY_NAMES)
        if e[5].startswith("+"):
            self.use_and_logic = True
            e[5] = e[5][1:]
            if e[5] == "":
                raise JsError("TypeError", "CronPattern: Day-of-week field cannot be empty after '+' modifier.")
        if e[5] == "*":
            self.star_dow = True
        if "?" in self.pattern:
            e = [part.replace("?", "*") for part in e]
        e[0] = "0"  # mode "5-part"
        e[6] = "*"
        self._throw_at_illegal_characters(e)
        self._part_to_array("second", e[0], 0, 1)
        self._part_to_array("minute", e[1], 0, 1)
        self._part_to_array("hour", e[2], 0, 1)
        self._part_to_array("day", e[3], -1, 1)
        self._part_to_array("month", e[4], -1, 1)
        self._part_to_array("dayOfWeek", e[5], 0, 63)
        # partToArray("year", "*", 0, 1) fills the year array; dayOfWeek[7] is never set (setPart reads 7 as 0)

    def _part_to_array(self, name: str, text: str, offset: int, fill: int) -> None:
        values = self.arrays[name]
        last = name == "day" and self.last_day_of_month
        last_weekday = name == "day" and self.last_weekday
        if text == "" and not last and not last_weekday:
            raise JsError(
                "TypeError",
                "CronPattern: configuration entry " + name + " (" + text + ") is empty, check for trailing spaces.",
            )
        if text == "*":
            values[:] = [fill] * len(values)
            return
        items = text.split(",")
        if len(items) > 1:
            for item in items:
                self._part_to_array(name, item, offset, fill)
        elif "-" in text and "/" in text:
            self._handle_range_with_stepping(text, name, offset, fill)
        elif "-" in text:
            self._handle_range(text, name, offset, fill)
        elif "/" in text:
            self._handle_stepping(text, name, offset, fill)
        elif text != "":
            self._handle_number(text, name, offset, fill)

    @staticmethod
    def _throw_at_illegal_characters(e: list[str]) -> None:
        for index, part in enumerate(e):
            if _ILLEGAL.get(index, _ILLEGAL_OTHER).search(part):
                raise JsError(
                    "TypeError",
                    "CronPattern: configuration entry " + str(index) + " (" + part + ") contains illegal characters.",
                )

    def _handle_number(self, text: str, name: str, offset: int, fill: int) -> None:
        number, nth = self._extract_nth(text, name)
        nearest = "W" in text.upper()
        if name != "day" and nearest:
            raise JsError("TypeError", "CronPattern: Nearest weekday modifier (W) only allowed in day-of-month.")
        if nearest:
            name = "nearestWeekdays"
        value = js_parse_int(number) + offset
        if value != value:
            raise JsError("TypeError", "CronPattern: " + name + " is not a number: '" + text + "'")
        self._set_part(name, value, nth or fill)

    def _set_part(self, name: str, value: float, fill: int | str) -> None:
        if name == "dayOfWeek":
            if value == 7:
                value = 0
            if value < 0 or value > 6:
                raise JsError("RangeError", "CronPattern: Invalid value for dayOfWeek: " + js_number(value))
            self._set_nth_weekday_of_month(int(value), fill)
            return
        limit = {"second": 60, "minute": 60, "hour": 24, "day": 31, "nearestWeekdays": 31, "month": 12}[name]
        if value < 0 or value >= limit:
            raise JsError("RangeError", "CronPattern: Invalid value for " + name + ": " + js_number(value))
        self.arrays[name][int(value)] = int(fill)  # every part but the weekday's is set to its fill, a number

    def _set_nth_weekday_of_month(self, day: int, nth: int | str) -> None:
        weekdays = self.arrays["dayOfWeek"]
        if isinstance(nth, str) and nth.upper() == "L":
            weekdays[day] = weekdays[day] | 32
            return
        if nth == 63:  # `t === 63`: the fill, a number (the string "63" is not it)
            weekdays[day] = 63
            return
        number = js_string_to_number(nth) if isinstance(nth, str) else float(nth)
        if 0 < number < 6:
            weekdays[day] = weekdays[day] | NTH[int(number) - 1]
            return
        shown = nth if isinstance(nth, str) else js_number(nth)
        raise JsError(
            "TypeError",
            f"CronPattern: nth weekday out of range, should be 1-5 or L. Value: {shown}, Type: {_type_of(nth)}",
        )

    @staticmethod
    def _extract_nth(text: str, name: str) -> tuple[str, str | None]:
        if "#" in text:
            if name != "dayOfWeek":
                raise JsError("Error", "CronPattern: nth (#) only allowed in day-of-week field")
            pieces = text.split("#")
            return pieces[0], pieces[1]
        if text.upper().endswith("L"):
            if name != "dayOfWeek":
                raise JsError(
                    "Error", "CronPattern: L modifier only allowed in day-of-week field (use L alone for day-of-month)"
                )
            return text[:-1], "L"
        return text, None

    def _validate_range(self, low: float, high: float, step: float | None, name: str, text: str) -> None:
        if low > high:
            raise JsError("TypeError", "CronPattern: From value is larger than to value: '" + text + "'")
        if step is not None:
            if step == 0:
                raise JsError("TypeError", "CronPattern: Syntax error, illegal stepping: 0")
            size = len(self.arrays[name])
            if step > size:
                raise JsError(
                    "TypeError",
                    f"CronPattern: Syntax error, steps cannot be greater than maximum value of part ({size})",
                )

    def _handle_range_with_stepping(self, text: str, name: str, offset: int, fill: int) -> None:
        if "W" in text.upper():
            raise JsError("TypeError", "CronPattern: Syntax error, W is not allowed in ranges with stepping.")
        number, nth = self._extract_nth(text, name)
        match = _RANGE_WITH_STEP.fullmatch(number)
        if match is None:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal range with stepping: '" + text + "'")
        low = js_parse_int(match.group(1)) + offset
        high = js_parse_int(match.group(2)) + offset
        step = js_parse_int(match.group(3))
        # validateNotNaN for each: ASCII digits always read as a number
        self._validate_range(low, high, step, name, text)
        at = low
        while at <= high:
            self._set_part(name, at, nth or fill)
            at += step

    def _handle_range(self, text: str, name: str, offset: int, fill: int) -> None:
        if "W" in text.upper():
            raise JsError("TypeError", "CronPattern: Syntax error, W is not allowed in a range.")
        number, nth = self._extract_nth(text, name)
        ends = number.split("-")
        if len(ends) != 2:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal range: '" + text + "'")
        low = js_parse_int(ends[0]) + offset
        high = js_parse_int(ends[1]) + offset
        if low != low:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal lower range (NaN)")
        if high != high:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal upper range (NaN)")
        self._validate_range(low, high, None, name, text)
        at = low
        while at <= high:
            self._set_part(name, at, nth or fill)
            at += 1

    def _handle_stepping(self, text: str, name: str, offset: int, fill: int) -> None:
        del offset  # a numeric prefix, the only one the offset would apply to, is refused (sloppyRanges is off)
        if "W" in text.upper():
            raise JsError("TypeError", "CronPattern: Syntax error, W is not allowed in parts with stepping.")
        number, nth = self._extract_nth(text, name)
        sides = number.split("/")
        if len(sides) != 2:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal stepping: '" + text + "'")
        if sides[0] == "":
            raise JsError(
                "TypeError",
                "CronPattern: Syntax error, stepping with missing prefix ('" + text
                + "') is not allowed. Use wildcard (*/step) or range (min-max/step) instead.",
            )  # fmt: skip
        if sides[0] != "*":
            raise JsError(
                "TypeError",
                "CronPattern: Syntax error, stepping with numeric prefix ('" + text
                + "') is not allowed. Use wildcard (*/step) or range (min-max/step) instead.",
            )  # fmt: skip
        step = js_parse_int(sides[1])
        if step != step:
            raise JsError("TypeError", "CronPattern: Syntax error, illegal stepping: (NaN)")
        size = len(self.arrays[name])
        self._validate_range(0, size - 1, step, name, text)
        at = 0.0
        while at < size:
            self._set_part(name, at, nth or fill)
            at += step


def _utc_days(year: int, month: int, day: int) -> int:
    """The day number of `Date.UTC(year, month, day)` (a year from 0 to 99 is 1900 to 1999)."""
    days = jstime.make_day(1900 + year if 0 <= year <= 99 else year, month, day)
    if days is None:
        raise jstime.DomainError(f"Date.UTC({year}, {month}, {day}) is past the edge of time")
    return days


def _weekday(year: int, month: int, day: int) -> int:
    """`new Date(Date.UTC(year, month, day)).getUTCDay()`."""
    return (_utc_days(year, month, day) + 4) % 7


def _last_day_of_month(year: int, month: int) -> int:
    """CronDate.getLastDayOfMonth: the table, but February's from the calendar."""
    if month != 1:
        return P[month]
    return civil_from_days(_utc_days(year, month + 1, 0))[2]


def _last_weekday(year: int, month: int) -> int:
    last = _last_day_of_month(year, month)
    weekday = _weekday(year, month, last)
    return last - 2 if weekday == 0 else last - 1 if weekday == 6 else last


def _nearest_weekday(year: int, month: int, day: int) -> int:
    last = _last_day_of_month(year, month)
    if day > last:
        return -1
    weekday = _weekday(year, month, day)
    if weekday == 0:
        return day - 2 if day == last else day + 1
    if weekday == 6:
        return day + 2 if day == 1 else day - 1
    return day


def _is_nth_weekday_of_month(year: int, month: int, day: int, nth: int) -> bool:
    """CronDate.isNthWeekdayOfMonth. croner counts the days from the 1st to `day` on `day`'s weekday, one by one, and
    for L looks for a later one up to the month's last day; both are arithmetic on consecutive days, as here (the same
    answers, also for a day past the month's end, which Date.UTC carries into the next month)."""
    count = (day - 1) // 7 + 1
    if nth & 63 and NTH[count - 1] & nth:
        return True
    if nth & 32:
        return day + 7 > _last_day_of_month(year, month)
    return False


def _apply(v: list[int]) -> bool:
    """CronDate.apply: fields out of range (the day against the non-leap table, the hour against 59) are carried as
    `Date.UTC` carries them, and then it says it changed them, even when it did not (29 February of a leap year)."""
    month = v[MONTH]
    if (
        month > 11 or month < 0 or v[DAY] > P[month] or v[DAY] < 1 or v[HOUR] > 59 or v[MINUTE] > 59
        or v[SECOND] > 59 or v[HOUR] < 0 or v[MINUTE] < 0 or v[SECOND] < 0
    ):  # fmt: skip
        at = jstime.date_utc(v[YEAR], month, v[DAY], v[HOUR], v[MINUTE], v[SECOND], v[MS])
        if at is None:
            raise jstime.DomainError("a CronDate past the edge of time")
        days, within = divmod(at, DAY_MS)
        year, month_number, date = civil_from_days(days)
        hours, rest = divmod(within, HOUR_MS)
        minutes, rest = divmod(rest, 60_000)
        seconds, ms = divmod(rest, 1000)
        v[:] = [year, month_number - 1, date, hours, minutes, seconds, ms]
        return True
    return False


def _find_next(v: list[int], pattern: CronPattern, target: int, offset: int) -> int:
    """CronDate._findMatch forwards: 1 if the field already matches, 2 if a later value in it does (then set), 3 if none
    does. croner works out, for each day it tries, the nearest weekday of every `W` day and the month's last weekday;
    the month stays the same while its days are tried, so here each is worked out once, for the first day that needs
    it (the same answers: neither has side effects)."""
    values = pattern.by_field[target]
    before = v[target]
    is_day = target == DAY
    year, month = v[YEAR], v[MONTH]
    last = _last_day_of_month(year, month) if pattern.last_day_of_month else None
    first_weekday = _weekday(year, month, 1) if not pattern.star_dow and is_day else 0
    nearest_days: frozenset[int] | None = None  # -1 (a W day past the month's end) is no day
    last_weekday: int | None = None
    at = v[target] + offset
    end = len(values)
    while at < end:
        d = values[at]
        if is_day:
            day = at - offset
            if not d and pattern.nearest:
                if nearest_days is None:
                    nearest_days = frozenset(_nearest_weekday(year, month, index - offset) for index in pattern.nearest)
                if day in nearest_days:
                    d = 1
            if pattern.last_weekday:
                if last_weekday is None:
                    last_weekday = _last_weekday(year, month)
                if day == last_weekday:
                    d = 1
            if pattern.last_day_of_month and day == last:
                d = 1
            if not pattern.star_dow:
                c = pattern.day_of_week[(first_weekday + (day - 1)) % 7]
                if c and c & 63:
                    c = 1 if _is_nth_weekday_of_month(year, month, day, c) else 0
                elif c:
                    raise JsError("Error", f"CronDate: Invalid value for dayOfWeek encountered. {c}")
                if pattern.use_and_logic:
                    d = d and c
                elif not DOM_AND_DOW and not pattern.star_dom:
                    d = d or c
                else:
                    d = d and c
        if d:
            v[target] = at - offset
            return 2 if before != v[target] else 1
        at += 1
    return 3


def _recurse(v: list[int], pattern: CronPattern) -> tuple[bool, int]:
    """CronDate.recurse from level 0, as a loop: True with `v` the first match at or after it, False past the year
    3000, and how many calls croner made (how deep its chain went). Each pass is one of its calls, all of them tail
    calls."""
    level = 0
    depth = 1
    while True:
        if level < 0:  # recurse(e, t, -1) reads f[-1][0]
            raise JsError("TypeError", "Cannot read properties of undefined (reading '0')")
        target, parent, offset = F[level]
        found = _find_next(v, pattern, target, offset)
        if found > 1:
            for lower in range(level + 1, len(F)):
                v[F[lower][0]] = -F[lower][2]
            if found == 3:
                v[parent] += 1
                v[target] = -offset
                _apply(v)
                level = 0
            elif _apply(v):
                level -= 1
            else:
                level += 1
                if level >= len(F):
                    return True, depth
                if v[YEAR] >= YEAR_LIMIT:
                    return False, depth
        else:
            level += 1
            if level >= len(F):
                return True, depth
            if v[YEAR] >= YEAR_LIMIT:
                return False, depth
        depth += 1


class Run:
    """One run croner found: its wall clock, and (on asking) the instant it names in the zone."""

    __slots__ = ("_wall", "_zone")

    def __init__(self, v: list[int], zone: CronZone) -> None:
        self._wall: Wall = (v[YEAR], v[MONTH] + 1, v[DAY], v[HOUR], v[MINUTE], v[SECOND])
        self._zone = zone

    def time(self) -> int:
        """`run.getTime()` (CronDate.getDate(false)): fromTZ of the wall clock."""
        return from_tz(self._wall, self._zone)


class Cron:
    """`new Cron(expression, {timezone, mode: "5-part", paused: true})`: no callback, no timer."""

    def __init__(self, expression: str, zone: CronZone) -> None:
        self.zone = zone
        # The most calls one of its searches made (croner's recursion depth), for the parity tests.
        self.deepest = 0
        if expression.find(":") > 0:  # `typeof e == "string" && e.indexOf(":") > 0`: one date, not a pattern
            raise OnceUnknowable(expression)
        self.pattern = CronPattern(expression)

    def runs(self, start: int) -> Iterator[Run]:
        """`cron.nextRuns(count, new Date(start))` as a stream: take as many as nextRuns would be asked for. Each
        run's search starts one second after the previous run's wall clock (croner's `_next` on that CronDate)."""
        far = FAR_START <= start <= FAR_END
        if far:
            # The zone's offset this far out is not in the rules, and does not matter: whatever the wall clock, its
            # year is 3000 or later and the search ends at its first step. Any wall clock that far out stands in.
            days, within = divmod(start, DAY_MS)
            year, month, date = civil_from_days(days)
            hours, minutes, seconds = within // HOUR_MS, within // 60_000 % 60, within // 1000 % 60
            cursor = [year, month - 1, date, hours, minutes, seconds, start % 1000]
        else:
            wall = to_tz(start, self.zone)  # new CronDate(date, tz): fromDate
            cursor = [wall[0], wall[1] - 1, wall[2], wall[3], wall[4], wall[5], start % 1000]
        while True:
            v = list(cursor)  # _next copies the cursor (twice) and increments the copy
            v[SECOND] += 1  # increment: options.interval is 0
            v[MS] = 0
            _apply(v)
            found, depth = _recurse(v, self.pattern)
            self.deepest = max(self.deepest, depth)
            if not found:
                return
            if far:
                raise jstime.DomainError("a run after 3000-01-02Z")  # not what croner does: not known here
            yield Run(v, self.zone)
            cursor = v
