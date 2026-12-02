"""The seeded cron cases test_cron_parity.py sends Node (cron_driver.ts) and the croner port: each batch under one TZ,
in the 52 zones of schedule_corpus.py (the spec's 19, and 33 more). No real data.

Expressions come from a grammar over croner's five-part syntax, valid and not: numbers in and out of range (huge,
leading zeros, not numbers), `*` and `?`, ranges, steps (after `*`, after a range, after a number or nothing, which
croner refuses), lists (with empty items), month and weekday names in any case (and whole words such as "sunday"), `L`,
`LW`, `nW` and `W` in the day of the month, `nL`, `n#k`, `n#`, `#k`, `n#k#m` and a leading `+` in the weekday, and
characters croner refuses; then shapes cronCalculator refuses (four or six fields, macros, over 256 characters, odd
whitespace, and between and around the fields what Python's str.strip() takes for whitespace and JavaScript does not, or
neither does) and a few that croner reads as one date. A third of them are plain times at the wall clock of the zone's
daylight-saving changes from 2024 to 2030 (inside a gap, inside a repeat, at its edges), every minute or quarter hour
through a change. Cursors sit around those changes (within hours, often inside the repeated hour) or anywhere in
2024-2030; some are fractional, past 2100, before 1970, from 3000-01-02Z on, or past the edge of time. Timezones are the
batch's own, other zones, any ASCII case, padded (with those characters too), and names Intl refuses. Each case asks
nextCronRuns (counts 1, 3, 1000, others and invalid ones), normalizeCronSchedule, cleanSchedule (with loadSchedule) or
nextOccurrence.
`_targeted` adds cases picked by hand: croner's quirks, the folds of Lord Howe and Troll, every change of every zone,
searches of thousands of steps, every day's nearest weekday, and
the year 3000.
"""

from __future__ import annotations

import random
from typing import Any, Final

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import js_date_parse

from .schedule_corpus import ZONES

Case = list[Any]
Row = dict[str, Any]

SEED: Final = 3_2026_11_29
MINUTE: Final = 60_000
HOUR: Final = 60 * MINUTE
DAY: Final = 24 * HOUR
YEARS_FROM: Final = 1_704_067_200_000  # 2024-01-01
YEARS_TO: Final = 1_924_992_000_000  # 2031-01-01
FAR_START: Final = 32_503_766_400_000  # 3000-01-02T00:00:00Z: the year 3000 in every zone
MAX_TIME: Final = 8_640_000_000_000_000
CASES_PER_ZONE: Final = 2_000

# Each field's range in the pattern: minute, hour, day of month, month, day of week.
RANGES: Final = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))
MONTHS: Final = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
WEEKDAYS: Final = ("sun", "mon", "tue", "wed", "thu", "fri", "sat")
# Whitespace a user might type or paste between fields: JavaScript's (cronCalculator folds any run of it into one
# space), and what JavaScript does not take for whitespace though Python's str.strip() does (NEL, the information
# separators U+001C to U+001F) or neither does (the Mongolian vowel separator, the zero-width space).
NOT_JS_SPACES: Final = ("\u0085", "\u001c", "\u001d", "\u001e", "\u001f", "\u180e", "\u200b")
SPACES: Final = (
    " ", "  ", "\t", "\n", " \r\n ", "\u00a0", "\u3000", "\ufeff", "\u2028", "\u205f", *NOT_JS_SPACES,
)  # fmt: skip
# Zone names Intl refuses, or cronCalculator's pattern does.
BAD_ZONES: Final[list[Any]] = [
    "", "utc", "UTC ", " Etc/UTC", "Etc/Unknown", "Factory", "posix/UTC", "right/America/New_York", "+05:30", "-08:00",
    "America/Nowhere", "Asia/Riyadh87", "GMT", "Z", "EST5EDT", "Etc/GMT+15", "America/New York", "America//New_York",
    "America/New_York/", "/America/New_York", "1America/Lima", "Am\u00e9rica/Lima", "A/" + "b" * 127, "A/" + "b" * 126,
    5, None, True, ["UTC"], {"name": "UTC"},
]  # fmt: skip
GOOD_ODD_ZONES: Final = (
    "US/Pacific-New", "SystemV/EST5", "SystemV/AST4ADT", "Canada/East-Saskatchewan", "Etc/GMT+12", "Etc/GMT-14",
    "Etc/GMT+0", "Etc/UTC", "Asia/Calcutta", "Europe/Kiev", "America/Argentina/ComodRivadavia", "Antarctica/South_Pole",
)  # fmt: skip
ILLEGAL: Final = ("a", "%", "x", "\u00e9", "\uff11", "0x1", "1.5", "$", "1e3", "!", "_", "1_0", "\U0001d7cf", "\ud800")


def _zone_changes(name: str) -> list[tuple[int, int, int]]:
    """The zone's changes from 2024 to 2030: (instant, offset before, offset after)."""
    zone = jstime.zone(name)
    return [
        (at, zone.offsets[index - 1], zone.offsets[index])
        for index, at in enumerate(zone.starts)
        if index and YEARS_FROM <= at < YEARS_TO
    ]


def _number(rng: random.Random, low: int, high: int) -> str:
    roll = rng.random()
    if roll < 0.86:
        text = str(rng.randint(low, high))
        return "0" + text if rng.random() < 0.04 else text
    if roll < 0.94:
        return str(rng.choice([low - 1, high + 1, high + 2, high * 2])).replace("-", "")
    return rng.choice(["99999999999999999999", "1" + "0" * 25, "007", "00", "000000000000000000000000001"])


def _range(rng: random.Random, low: int, high: int) -> str:
    a, b = _number(rng, low, high), _number(rng, low, high)
    if rng.random() < 0.8 and a.isdigit() and b.isdigit() and int(a) > int(b):
        a, b = b, a
    return f"{a}-{b}"


def _step(rng: random.Random, high: int) -> str:
    return str(rng.choice([1, 2, 3, 5, 7, 10, 15, 30, rng.randint(1, high + 2), 0, high + 1, high + 2]))


def _named(rng: random.Random, names: tuple[str, ...]) -> str:
    name = rng.choice(names)
    case = rng.random()
    return name.upper() if case < 0.3 else name.capitalize() if case < 0.5 else name


def _atom(rng: random.Random, field: int) -> str:
    low, high = RANGES[field]
    roll = rng.random()
    if roll < 0.28:
        return _number(rng, low, high)
    if roll < 0.37:
        return "*"
    if roll < 0.40:
        return "?"
    if roll < 0.52:
        return _range(rng, low, high)
    if roll < 0.62:
        return f"*/{_step(rng, high)}"
    if roll < 0.68:
        return f"{_range(rng, low, high)}/{_step(rng, high)}"
    if roll < 0.70:
        return f"{_number(rng, low, high)}/{_step(rng, high)}"  # croner refuses a numeric prefix
    if roll < 0.71:
        return rng.choice([f"/{_step(rng, high)}", "*/", "*/*", "1-2-3", "-5", "5-", "*-5", "1/2/3", "*/2-4"])
    if roll < 0.73:
        return rng.choice(ILLEGAL) + rng.choice(["", _number(rng, low, high)])
    if field == 2:  # day of month
        return rng.choice([
            "L", "l", "LW", "lw", f"{_number(rng, low, high)}W", "W", f"{_number(rng, low, high)}w", f"{_number(rng, low, high)}L",
            f"L,{_number(rng, low, high)}", f"{_range(rng, low, high)}W", "*/2W", "L-2", "1#2", "LL", "WL",
        ])  # fmt: skip
    if field == 3:  # month
        return rng.choice([
            _named(rng, MONTHS), f"{_named(rng, MONTHS)}-{_named(rng, MONTHS)}", "january", "decjan", "JAN-dec/2",
            f"*/{_step(rng, high)}", "L",
        ])  # fmt: skip
    if field == 4:  # day of week
        weekday = _number(rng, low, high)
        return rng.choice([
            _named(rng, WEEKDAYS), f"{_named(rng, WEEKDAYS)}-{_named(rng, WEEKDAYS)}", "MON-sun", "-sun", "sun-sat",
            "sunday", "mon-fri", f"{weekday}L", f"{weekday}#{rng.randint(0, 6)}", f"{weekday}#", f"#{rng.randint(1, 5)}",
            f"{weekday}#{rng.randint(1, 5)}#{rng.randint(1, 5)}", "L", "l", f"{_named(rng, WEEKDAYS)}#{rng.randint(1, 5)}",
            f"{_named(rng, WEEKDAYS)}L", f"{_range(rng, low, high)}#{rng.randint(1, 5)}", f"{_range(rng, low, high)}L",
            f"*/{_step(rng, high)}#2", "0-7/2", "1#L", "1#l", "1#05", "1#3-4", "W",
        ])  # fmt: skip
    return _number(rng, low, high)


def _field(rng: random.Random, field: int) -> str:
    roll = rng.random()
    if roll < 0.7:
        text = _atom(rng, field)
    elif roll < 0.95:
        text = ",".join(_atom(rng, field) for _ in range(rng.randint(2, 4)))
    else:
        text = rng.choice(
            [f"{_atom(rng, field)},", f",{_atom(rng, field)}", f"{_atom(rng, field)},,{_atom(rng, field)}"]
        )
    if field == 4 and rng.random() < 0.06:
        text = "+" + text
    return text


def _grammar(rng: random.Random) -> str:
    fields = []
    for field in range(5):
        # often a plain star, so that many patterns match and their runs are compared, not only their errors
        fields.append("*" if rng.random() < (0.25 if field < 2 else 0.55) else _field(rng, field))
    return " ".join(fields)


def _wall_clock(rng: random.Random, changes: list[tuple[int, int, int]]) -> tuple[int, int]:
    """An hour and minute at a change's wall clock: inside its gap or repeat, at its edges, or near it."""
    if not changes or rng.random() < 0.15:
        return rng.randrange(24), rng.choice([0, 15, 30, 45, rng.randrange(60)])
    at, before, after = rng.choice(changes)
    wall = (
        at
        + rng.choice([before, after])
        + rng.choice(
            [
                -HOUR,
                -30 * MINUTE,
                -MINUTE,
                0,
                MINUTE,
                15 * MINUTE,
                30 * MINUTE,
                45 * MINUTE,
                59 * MINUTE,
                HOUR,
                90 * MINUTE,
            ]
        )
    )
    minutes = (wall // MINUTE) % 1440
    return minutes // 60, minutes % 60


def _plain(rng: random.Random, changes: list[tuple[int, int, int]]) -> str:
    """A time a user would write, at a change's wall clock."""
    hour, minute = _wall_clock(rng, changes)
    day = rng.choice(["*", "*", "*", str(rng.randint(1, 31)), "L", "1,15", "*/2", "29", "30,31"])
    month = rng.choice(["*", "*", "*", str(rng.randint(1, 12)), "3,4,10,11", "*/3", "feb", "MAR-nov"])
    weekday = rng.choice(["*", "*", "*", "1-5", "0,6", "MON", "5L", "0#1", "+1-5", "?"])
    if day != "*" and weekday == "?":
        day, weekday = "?", "1"
    return rng.choice([
        f"{minute} {hour} {day} {month} {weekday}", f"{minute} {hour} * * *", f"*/{rng.choice([1, 5, 15, 20, 30])} {hour} * * *",
        f"{minute} {hour},{(hour + 1) % 24} * * *", f"{minute} {hour}-{min(23, hour + 2)} * * {weekday}",
        f"* {hour} * * *", f"{minute} * * * *", "* * * * *", f"{minute} */{rng.choice([1, 2, 3])} * * *",
    ])  # fmt: skip


def _odd(rng: random.Random, changes: list[tuple[int, int, int]]) -> str:
    """Shapes cronCalculator refuses, and some croner reads as one date."""
    plain = _plain(rng, changes)
    return rng.choice([
        " ".join(plain.split(" ")[:4]), plain + " *", plain + " 2026", "0 " + plain, "@daily", "@hourly", "0 0 * * * @x",
        "", "   ", "*", "0 9:30 * * *", "0 9 * * 1:2", "Jan 1 2030 10:00 GMT", "1 2 3 4 5:6", ":0 9 * * *", "0 9 * * :1",
        " ".join(["1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59"] * 2 + ["*"] * 3),
        "0 0 " + ",".join(str(day) for day in range(1, 32)) + " * " + ",".join(["1"] * 60), "0\u00a00 * * *",
    ])  # fmt: skip


def expression(rng: random.Random, changes: list[tuple[int, int, int]]) -> str:
    roll = rng.random()
    text = _plain(rng, changes) if roll < 0.33 else _grammar(rng) if roll < 0.95 else _odd(rng, changes)
    if rng.random() < 0.08:
        text = "".join(char if char != " " else rng.choice(SPACES) for char in text)
        text = (
            rng.choice(["", " ", "\t", "\n ", *NOT_JS_SPACES])
            + text
            + rng.choice(["", " ", "\r\n", "\u3000", *NOT_JS_SPACES])
        )
    return text


def _zone_text(rng: random.Random, zone: str) -> Any:
    roll = rng.random()
    if roll < 0.74:
        return zone
    if roll < 0.84:
        return rng.choice(ZONES)
    if roll < 0.89:
        name = rng.choice((zone, *GOOD_ODD_ZONES))
        return "".join(char.upper() if rng.random() < 0.5 else char.lower() for char in name)
    if roll < 0.92:
        return (
            rng.choice([" ", "\t", "\n", "\u00a0", *NOT_JS_SPACES])
            + zone
            + rng.choice(["", " ", "\u3000", *NOT_JS_SPACES])
        )
    if roll < 0.95:
        return rng.choice(GOOD_ODD_ZONES)
    return rng.choice(BAD_ZONES)


def schedule(rng: random.Random, zone: str, changes: list[tuple[int, int, int]]) -> Any:
    """A cron schedule as a request or a stored file may hold it: usually well formed, sometimes not."""
    value: Any = {"type": "cron", "expression": expression(rng, changes), "timeZone": _zone_text(rng, zone)}
    roll = rng.random()
    if roll < 0.94:
        return value
    if roll < 0.95:
        return {
            **value,
            rng.choice(["startAt", "endsAt", "maxRuns", "extra", "__proto__", "0"]): rng.choice([1, None, "x"]),
        }
    if roll < 0.96:
        del value["timeZone"]
        return value
    if roll < 0.97:
        return {"type": "cron", "timeZone": zone, "expression": rng.choice([None, 5, ["0 9 * * *"], {"toString": 1}])}
    if roll < 0.98:
        return {**value, "type": rng.choice(["CRON", "Cron", None, "daily"])}
    return rng.choice([None, "0 9 * * *", [value], 5, True, {}])


def _cursor(rng: random.Random, changes: list[tuple[int, int, int]]) -> float:
    roll = rng.random()
    if roll < 0.7 and changes:
        at = rng.choice(changes)[0]
        span = rng.choice([90 * MINUTE, 3 * HOUR, 2 * DAY])
        unit = rng.choice([1, 1000, MINUTE, 15 * MINUTE])
        cursor: float = at + rng.randrange(-span, span) // unit * unit
    elif roll < 0.97:
        cursor = rng.randrange(YEARS_FROM, YEARS_TO)
    else:
        cursor = rng.choice([
            FAR_START + rng.randrange(0, 400 * DAY), FAR_START, FAR_START - 1, FAR_START - DAY, MAX_TIME - DAY,
            MAX_TIME - DAY + 1, MAX_TIME, MAX_TIME + 1, -MAX_TIME, 4_133_980_800_000 + rng.randrange(0, 500 * DAY),
            4_133_980_800_000 - DAY, rng.randrange(-10 * 365 * DAY, 0), 0, DAY, 1e300, -1e300, 2.5e15,
        ])  # fmt: skip
    if rng.random() < 0.03:
        cursor += 0.5
    return cursor


def _count(rng: random.Random) -> Any:
    roll = rng.random()
    if roll < 0.4:
        return 1
    if roll < 0.7:
        return 3
    if roll < 0.704:  # each run costs Node four Intl formatters: a few of these go a long way
        return 1000
    if roll < 0.9:
        return rng.randint(2, 9)
    return rng.choice([0, -1, 1001, 1.5, "3", None, True, 1e300, -0.0, 2**53, [3], 999.0])


def _cases(rng: random.Random, zone: str, count: int) -> list[Case]:
    changes = _zone_changes(zone)
    cases: list[Case] = []
    for _ in range(count):
        roll = rng.random()
        value, after = schedule(rng, zone, changes), _cursor(rng, changes)
        if roll < 0.42:
            cases.append(["runs", value, after, _count(rng)])
        elif roll < 0.6:
            cases.append(["normalize", value, after])
        elif roll < 0.8:
            cases.append(["clean", value, after])
        else:
            if not isinstance(value, dict) or value.get("type") != "cron":  # the server asks only of a stored schedule
                value = {"type": "cron", "expression": expression(rng, changes), "timeZone": zone}
            cases.append(["next", value, after])
    return cases


# croner's quirks (the spec's H5) and the cases its README warns of, each in a few zones.
QUIRKS: Final = (
    "0 9 1 * ?", "0 9 ? * 1", "0 9 * * MON#", "0 9 * * 1#1#2", "0 9 * * sunday", "5/10 * * * *", "0 9 * * 0-7/2",
    "0 9 * * MON-sun", "0 9 * * 5L", "0 9 * * L", "0 9 L * *", "0 9 LW * *", "0 9 15W * *", "0 9 1W * *",
    "0 9 31W * *", "0 9 W * *", "0 9 * * +1", "0 9 13 * +5", "0 9 13 * 5", "0 9 29 2 *", "0 9 29 2 1",
    "0 9 * * 1#5", "0 9 * * 1#", "0 9 * * #1", "0 9 * * 7", "0 9 * * 8", "0 9 * * 7-7", "0 9 * * sat-sun",
    "0 9 * 13 *", "0 9 0 * *", "0 9 32 * *", "60 * * * *", "0 24 * * *", "*/0 * * * *", "*/61 * * * *",
    "0-59/60 * * * *", "0 9 * * */7", "0 9 * * */8", "0 9 1-31/31 * *", "0 9 1-31/32 * *", "0 9 * JAN-Dec/2 *",
    "0 9 * decjan *", "0 9 * january *", "0 9 L-2 * *", "0 9 1L * *", "0 9 1#2 * *", "0 9 * * 1W", "0 9 * 1L *",
    "0 9 ?,1 * *", "0 9 * * ?,1", "? ? ? ? ?", "0 9 30 2 *", "0 9 30,31 2 *", "0 9 31 4 *", "0 9 31 2,4,6,9,11 *",
    "0 9 * * +", "** 9 * * *", "0 9 1-5/2W * *", "0 9 1-5W * *", "0 9 */2W * *", "0 9 * * +#2", "L 9 * * *",
)  # fmt: skip
FOLDS: Final = {
    # Lord Howe goes back 30 minutes (02:00 to 01:30), Troll two hours (03:00 to 01:00): croner's one-hour probe takes
    # the later instant of a repeated wall time there.
    "Australia/Lord_Howe": ("45 1 * * *", "40 1 * * *", "29 1 * * *", "30 1 * * *", "59 1 * * *", "0 2 * * *",
                            "*/5 1 * * *", "15 2 * * *", "30 2 * * *"),
    "Antarctica/Troll": ("30 1 * * *", "0 1 * * *", "59 2 * * *", "0 2 * * *", "30 2 * * *", "0 3 * * *",
                         "*/10 1-2 * * *", "30 3 * * *"),
}  # fmt: skip
# Searches of thousands of steps from 2026-11-18 in New York, none with a run: DEEP take 4,867 to 6,813, DEEPEST 8,761
# and, through every nearest weekday, 23,357 (while croner's steps were nested calls, Node ran out of stack on these).
DEEP_ZONE: Final = "America/New_York"
DEEP_AFTER: Final = 1_795_000_000_000
LATE_AFTER: Final = 4_090_000_000_000  # 2099-08-09: the zone rules' last years
NEAREST_ALL: Final = ",".join(f"{day}W" for day in range(1, 32))
DEEP: Final = ("0 9 31 4,6 *", "0 9 31 2,4 *", "0 9 31 9,11 *", "0 9 31 4,6,9 *")
DEEPEST: Final = ("0 9 31 4,6,9,11 *", f"0 9 {NEAREST_ALL} * +0")
# Every day's nearest weekday (croner works each out again for each day it tries; the port once a month), with runs
# every weekday, on fifth Mondays, in a gap, or none to the year 3000.
NEAREST: Final = (
    f"0 9 {NEAREST_ALL} * *", f"0 9 {NEAREST_ALL} * +1#5", f"0 9 {NEAREST_ALL} 4,6 +0", f"0 9 {NEAREST_ALL} 2,3 1",
    f"30 2 {NEAREST_ALL} 3,11 *", f"0 9 {NEAREST_ALL} 2 +0", "0 9 LW 1,2,3 +0", "0 9 LW * 0",
)  # fmt: skip


def _targeted() -> list[Row]:
    """Cases picked by hand, no seed: Node answers them as any other."""
    batches: list[Row] = []
    after = int(js_date_parse("2026-11-24T08:00:00Z"))
    for zone in ("UTC", "America/New_York", "Asia/Kathmandu", "Pacific/Chatham"):
        cases: list[Case] = []
        for pattern in QUIRKS:
            value = {"type": "cron", "expression": pattern, "timeZone": zone}
            cases += [["runs", value, after, 5], ["clean", value, after], ["normalize", value, after]]
        batches.append({"tz": zone, "cases": cases})
    for zone, patterns in FOLDS.items():
        cases = []
        for at, _, _ in _zone_changes(zone):
            for pattern in patterns:
                value = {"type": "cron", "expression": pattern, "timeZone": zone}
                for shift in range(-4 * HOUR, 4 * HOUR + 1, 15 * MINUTE):
                    cases.append(["runs", value, at + shift, 3])
                cases.append(["next", value, at - DAY])
        batches.append({"tz": zone, "cases": cases})
    for zone in ZONES:  # every change of every zone, through it a minute and a quarter hour at a time
        cases = []
        for at, before, later in _zone_changes(zone):
            for pattern in ("* * * * *", "*/15 * * * *", "0 * * * *"):
                value = {"type": "cron", "expression": pattern, "timeZone": zone}
                for shift in (-HOUR, -MINUTE, -1000, 0, 30 * MINUTE, HOUR):
                    cases.append(["runs", value, at + shift, 12 if pattern == "* * * * *" else 6])
            for wall in {at + before - MINUTE, at + before, at + later - MINUTE, at + later, at + later + 30 * MINUTE}:
                minutes = (wall // MINUTE) % 1440
                value = {"type": "cron", "expression": f"{minutes % 60} {minutes // 60} * * *", "timeZone": zone}
                cases += [["runs", value, at - DAY, 3], ["runs", value, at - HOUR, 2], ["next", value, at - 2 * HOUR]]
        batches.append({"tz": zone, "cases": cases})
    deep: list[Case] = []
    for year in (2024, 2026, 2030, 2060, 2100):
        start = int(js_date_parse(f"{year}-03-01T00:00:00Z"))
        for pattern in ("0 9 30 2 *", "0 9 31 4 *", "0 9 31 4,6 *", "0 9 31 4,6,9 *", "0 9 31 4,6,9,11 *",
                        "0 0 30 2 +1#5", "0 0 * 2 +1#5", "0 0 1 * +1#5", "0 0 31 2 1#5", "59 23 31 2,4 *"):  # fmt: skip
            value = {"type": "cron", "expression": pattern, "timeZone": "UTC"}
            deep += [["runs", value, start, 1], ["runs", value, start, 3], ["clean", value, start]]
    for pattern in (*DEEP, *DEEPEST):
        value = {"type": "cron", "expression": pattern, "timeZone": DEEP_ZONE}
        deep += [["normalize", value, DEEP_AFTER], ["runs", value, DEEP_AFTER, 3], ["clean", value, DEEP_AFTER]]
    for pattern in NEAREST:
        value = {"type": "cron", "expression": pattern, "timeZone": DEEP_ZONE}
        deep += [["runs", value, DEEP_AFTER, 3], ["normalize", value, DEEP_AFTER], ["clean", value, LATE_AFTER],
                 ["next", value, LATE_AFTER]]  # fmt: skip
    batches.append({"tz": "UTC", "cases": deep})
    far: list[Case] = []
    for zone in ("UTC", "Etc/GMT+12", "Etc/GMT-14", "Pacific/Kiritimati", "America/New_York"):
        for pattern in ("* * * * *", "0 0 1 1 *", "59 23 31 12 *", "0 9 30 2 *"):
            value = {"type": "cron", "expression": pattern, "timeZone": zone}
            for start in (FAR_START, FAR_START + HOUR, FAR_START + 1000 * DAY, MAX_TIME - DAY, FAR_START - DAY):
                far += [["runs", value, start, 3], ["next", value, start], ["clean", value, start]]
    batches.append({"tz": "UTC", "cases": far})
    return batches


def request() -> Row:
    rng = random.Random(SEED)
    batches = [{"tz": zone, "cases": _cases(rng, zone, CASES_PER_ZONE)} for zone in ZONES]
    batches += _targeted()
    return {"batches": batches}
