"""The seeded inputs test_schedule_parity.py sends Node (schedule_driver.ts) and the Python routines port: schedules and
due-date questions, each batch under one TZ. No real data.

Local-time cases sit around every daylight-saving change from 2024 to 2030 of each zone (gaps and repeats of an hour,
half an hour, two hours and a day, midnights that do not exist) and at random instants of those years: daily times
inside the gaps and repeats, interval grids with days, windows and ends, the latest occurrence and whether one is
allowed, and pairs of instants either side of local midnight. The input cases are JSON as a request or a stored file may
hold it, valid or not: numeric strings and arrays, objects with their own toString, nulls and empty arrays, UTF-16
lengths around 128, every error message. The due cases are routines and runs around one instant, TypeScript-shaped;
`project_routine` and `project_run` turn them into what the shadow sends, and `sendable` says whether it sends them.
Last come cases picked by hand (`_targeted`): the days three Pacific zones skipped, so that a daily search reaches its
ninth day; a merge of nothing into an interval; daily schedules without a time; arrays nested hundreds deep; runs asked
of without a time.
"""

from __future__ import annotations

import random
from collections.abc import Callable
from typing import Any, Final

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import UNDEFINED, js_date_parse, js_truthy

Case = list[Any]
Row = dict[str, Any]

SEED: Final = 3_2026_11_27
MINUTE: Final = 60_000
HOUR: Final = 60 * MINUTE
DAY: Final = 24 * HOUR
MAX_DATE_MS: Final = 8_640_000_000_000_000
YEARS_FROM: Final = 1_704_067_200_000  # 2024-01-01
YEARS_TO: Final = 1_924_992_000_000  # 2031-01-01
NOW: Final = 1_792_832_400_000  # 2026-10-24T09:00:00Z, routine-due.test.ts's NOW

ZONES: Final = (
    "America/New_York", "Europe/London", "Australia/Lord_Howe", "Antarctica/Troll", "Asia/Kathmandu", "Asia/Riyadh",
    "Asia/Kolkata", "America/Santiago", "Asia/Beirut", "Africa/Casablanca", "Europe/Dublin", "Pacific/Chatham",
    "America/St_Johns", "Pacific/Apia", "Pacific/Kiritimati", "Asia/Tehran", "America/Havana", "UTC", "Etc/GMT+12",
    "Etc/GMT-14", "America/Los_Angeles", "US/Pacific", "Europe/Berlin", "Europe/Moscow", "Asia/Tokyo",
    "Australia/Sydney", "Australia/Adelaide", "Pacific/Auckland", "America/Sao_Paulo", "America/Asuncion",
    "America/Nuuk", "America/Scoresbysund", "Africa/Cairo", "Asia/Gaza", "Asia/Amman", "Asia/Damascus",
    "Europe/Chisinau", "America/Mexico_City", "America/Ojinaga", "Pacific/Norfolk", "Asia/Dhaka", "Pacific/Fiji",
    "Antarctica/Macquarie", "America/Caracas", "Europe/Kyiv", "America/Miquelon", "Atlantic/Azores", "SystemV/EST5",
    "America/Argentina/Buenos_Aires", "Asia/Calcutta", "America/Whitehorse", "Europe/Lisbon",
)  # fmt: skip

# JSON values a field may hold, valid or not. Every integer is a double exactly, as JSON.parse reads it.
ODD: Final[list[Any]] = [
    None, True, False, 0, -0.0, 1, 5, 5.0, 4.9, 1440, 1441, -1, 1.5, "", " ", "5", "0x10", "-0x10", "1e3", "abc",
    "Infinity", " 12\n", [], [5], [[]], [None], ["7"], {}, {"toString": 1}, {"valueOf": 2}, {"toString": "x", "valueOf": 3},
    [{"toString": 1}], 1e100, -1e100, 8.64e15, 8.64e15 + 2, 2**53, 2**53 - 1, 1.7e12, 1.7e12 + 0.5, "1.7e12",
]  # fmt: skip
TIMES: Final[list[Any]] = [
    "09:00", "9:00", "00:00", "23:59", "24:00", "12:60", "19:99", "09:00\n", " 09:00", "09:00 ", "0900", "09:00:00",
    "\u0660\u0669:\u0660\u0660", "\uff10\uff19:\uff10\uff10", "0\u0669:0\u0660", "1\u0663:3\uff10", ["09:00"], [["09:00"]], ["09", "00"], 900, None, {}, {"toString": 1},
    [{"toString": 1}], "2:30", "02:30", "01:30", "23:30", "00:30",
]  # fmt: skip
ENGINES: Final[list[Any]] = [
    "claude", " codex ", "", "a" * 128, "a" * 129, " " + "b" * 128 + " ", "claude!", "cl aude", "\u212a", "x.y:z-w_1",
    "\u00e9", None, 5, ["claude"], "\u3000claude\u3000", "claude\n", "\U0001d400", "\ufeffclaude", "\x1cclaude", "claude\x85",
]  # fmt: skip


def _zone_changes(name: str) -> list[tuple[int, int, int]]:
    """The zone's changes from 2024 to 2030: (instant, offset before, offset after)."""
    zone = jstime.zone(name)
    return [
        (at, zone.offsets[index - 1], zone.offsets[index])
        for index, at in enumerate(zone.starts)
        if index and YEARS_FROM <= at < YEARS_TO
    ]


def _instant(rng: random.Random, changes: list[tuple[int, int, int]]) -> int:
    """Near a change (within three days, often within hours) or anywhere in 2024 to 2030."""
    if changes and rng.random() < 0.7:
        at = rng.choice(changes)[0]
        span = rng.choice([2 * HOUR, 6 * HOUR, 3 * DAY])
        unit = rng.choice([1, MINUTE, 15 * MINUTE])
        return at + rng.randrange(-span, span) // unit * unit
    return rng.randrange(YEARS_FROM, YEARS_TO)


def _clock(rng: random.Random, changes: list[tuple[int, int, int]]) -> str:
    """An HH:MM, often a wall time a change skips or repeats (or the wall time of the change itself)."""
    if changes and rng.random() < 0.6:
        at, before, after = rng.choice(changes)
        wall = (
            at
            + rng.choice([before, after])
            + rng.choice([-HOUR, -30 * MINUTE, -MINUTE, 0, MINUTE, 15 * MINUTE, 30 * MINUTE, 59 * MINUTE, HOUR])
        )
        minutes = (wall // MINUTE) % 1440
    else:
        unit = rng.choice([1, 5, 15, 60])
        minutes = rng.randrange(1440) // unit * unit
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _weekdays(rng: random.Random) -> list[int]:
    return sorted(rng.sample(range(7), rng.randrange(1, 8)))


def _daily(rng: random.Random, changes: list[tuple[int, int, int]]) -> Row:
    roll = rng.random()
    if roll < 0.5:
        weekdays: Any = list(range(7))
    elif roll < 0.9:
        weekdays = _weekdays(rng)
    else:
        weekdays = rng.choice([[], [7, 8], [3, 3, 1], ["1", 2], None, "135", [1.0, -0.0], [6, 0, 5]])
    return {"type": "daily", "time": _clock(rng, changes), "weekdays": weekdays}


EVERY: Final = (5, 7, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 720, 1440)


def _window(rng: random.Random, every: float) -> Row:
    length = max(int(every), 5) + rng.randrange(0, 600)
    start = rng.randrange(0, max(1, 1440 - length))
    end = min(start + length, 1439)
    return {"start": f"{start // 60:02d}:{start % 60:02d}", "end": f"{end // 60:02d}:{end % 60:02d}"}


def interval(rng: random.Random, changes: list[tuple[int, int, int]], after: int, *, raw: bool = False) -> Row:
    """An interval schedule as cleanSchedule keeps it (raw: with fractional minutes, nulls and empty arrays too)."""
    every: float = rng.choice(EVERY) if rng.random() < 0.7 else rng.randrange(5, 1441)
    if raw and rng.random() < 0.5:
        # minutes that are not whole; 33.3 and 5.000001 make a grid of fractional milliseconds, whose quotients
        # Math.floor and Python's // read apart at its own points
        every = rng.choice([7.3, 12.5, 59.99, 1439.5, 5.000001, 7.77, 33.3, 33.3, 5.000001])
    anchor = rng.choice(
        [
            0,
            after - rng.randrange(0, 400 * DAY),
            after - rng.randrange(0, DAY),
            after + rng.randrange(0, 2 * DAY),
            _instant(rng, changes),
        ]
    )
    anchor = max(0, anchor)
    schedule: Row = {"type": "interval", "everyMinutes": every, "anchorAt": anchor}
    if rng.random() < 0.5:
        schedule["weekdays"] = _weekdays(rng)[: rng.randrange(1, 7)]
    if rng.random() < 0.5:
        schedule["window"] = _window(rng, every)
    if rng.random() < 0.3:
        schedule["endsAt"] = max(anchor, after + rng.randrange(-DAY, 10 * DAY))
    if raw:
        for key, values in (
            ("weekdays", [[], None, "135", [1.0, 6]]),
            (
                "window",
                [None, {}, {"start": "09:00"}, {"start": None, "end": "10:00"}, {"start": ["01:00"], "end": "23:00"}],
            ),
            ("endsAt", [None]),
        ):
            if rng.random() < 0.2:
                schedule[key] = rng.choice(values)
    return schedule


def _on_grid(rng: random.Random, schedule: Row, after: float) -> tuple[Row, float]:
    """Half the time, a cursor on the schedule's own grid (anchor + k * interval in doubles), as the scheduler passes
    the occurrence it just ran."""
    every, anchor = schedule["everyMinutes"], schedule["anchorAt"]
    if rng.random() < 0.5 and after > anchor:
        interval_ms = every * MINUTE
        return schedule, anchor + max(1, round((after - anchor) / interval_ms)) * interval_ms
    return schedule, after


def _local_cases(rng: random.Random, tz: str, count: int) -> list[Case]:
    changes = _zone_changes(tz)
    cases: list[Case] = []
    for _ in range(count):
        roll = rng.random()
        after = _instant(rng, changes)
        if rng.random() < 0.05:
            after += 0.5  # a fractional cursor: new Date() truncates it, the comparisons do not
        if roll < 0.35:
            cases.append(["next", _daily(rng, changes), after])
        elif roll < 0.6:
            cases.append(["next", *_on_grid(rng, interval(rng, changes, int(after), raw=rng.random() < 0.15), after)])
        elif roll < 0.78:
            cases.append(["latest", *_on_grid(rng, interval(rng, changes, int(after), raw=rng.random() < 0.15), after)])
        elif roll < 0.88:
            schedule = interval(rng, changes, int(after), raw=rng.random() < 0.15)
            cases.append(["allows", schedule, after])
        elif roll < 0.92:
            cases.append(["aligned", *_on_grid(rng, interval(rng, changes, int(after), raw=rng.random() < 0.3), after)])
        else:
            other = after + rng.choice([1, MINUTE, HOUR, rng.randrange(-DAY, DAY), DAY, -DAY, 23 * HOUR, 25 * HOUR])
            cases.append(["sameDay", after, other])
    return cases


def _pick(rng: random.Random, pool: list[Any], valid: Callable[[], Any], odds: float = 0.6) -> Any:
    return valid() if rng.random() < odds else rng.choice(pool)


def _clean_input(rng: random.Random) -> Any:
    kinds: list[Any] = ["once", "daily", "interval", "limit_reset", "weekly", "", None, 5, ["once"], "ONCE", "missing"]
    kind = rng.choices(kinds, weights=[4, 4, 8, 4, 1, 1, 1, 1, 1, 1, 1])[0]
    value: Row = {} if kind == "missing" else {"type": kind}
    if kind == "once":
        value["at"] = _pick(
            rng,
            [*ODD, MAX_DATE_MS, -MAX_DATE_MS, str(NOW), [NOW], "0x1F", "  0b101 ", "0o17"],
            lambda: rng.randrange(0, YEARS_TO),
        )
    elif kind == "daily":
        value["time"] = _pick(rng, TIMES + ODD, lambda: _clock(rng, []))
        if rng.random() < 0.8:
            value["weekdays"] = _pick(
                rng, [*ODD, [3, 1, "2", 1.5, 6, 6, -0.0, 0], [10, 3], list(range(-2, 9))], lambda: _weekdays(rng)
            )
    elif kind == "interval":
        every = _pick(rng, [*ODD, 4, 5, 1440, 1441, 5.5, 60.0], lambda: rng.choice(EVERY), 0.75)
        value["everyMinutes"] = every
        value["anchorAt"] = _pick(
            rng, [*ODD, -1, MAX_DATE_MS, MAX_DATE_MS + 1.0, 2**53], lambda: rng.randrange(0, YEARS_TO), 0.75
        )
        if rng.random() < 0.5:
            value["weekdays"] = _pick(
                rng,
                [*ODD, [0, -0.0], [1, 1], list(range(7)), list(range(8)), [7], [1.5], ["1"], [True]],
                lambda: _weekdays(rng),
            )
        if rng.random() < 0.5:
            minutes = every if isinstance(every, int | float) and not isinstance(every, bool) else 30
            value["window"] = _pick(
                rng,
                [
                    *ODD,
                    {"start": "10:00", "end": "09:00"},
                    {"start": "09:00", "end": "09:00"},
                    {"start": "09:00", "end": "09:04"},
                    {"start": "9:00", "end": "10:00"},
                    {"start": "09:00"},
                    ["09:00", "10:00"],
                    "09:00-10:00",
                ],
                lambda: _window(rng, minutes),
            )
        if rng.random() < 0.4:
            anchor = value["anchorAt"]
            base = (
                anchor if isinstance(anchor, int) and not isinstance(anchor, bool) and 0 <= anchor <= YEARS_TO else NOW
            )
            value["endsAt"] = _pick(
                rng, [*ODD, base - 1, base, MAX_DATE_MS, MAX_DATE_MS + 1.0], lambda: base + rng.randrange(0, 30 * DAY)
            )
    elif kind == "limit_reset":
        if rng.random() < 0.9:
            value["engine"] = _pick(rng, ENGINES, lambda: rng.choice(["claude", "codex", "grok-2", "my.engine:1"]), 0.5)
        if rng.random() < 0.6:
            value["repeat"] = rng.choice(["once", "every_reset", None, "ONCE", "", "every reset", 1, []])
        if rng.random() < 0.6:
            value["at"] = _pick(rng, [*ODD, MAX_DATE_MS, MAX_DATE_MS + 2.0, -5], lambda: rng.randrange(1, YEARS_TO))
    if rng.random() < 0.1:
        value[rng.choice(["extra", "timeZone", "expression", "__proto__", "1"])] = rng.choice(ODD)
    if rng.random() < 0.03:
        return rng.choice([None, "once", 5, [], [{"type": "once", "at": 1}], True])
    return value


def _schedule_like(rng: random.Random) -> Any:
    """A schedule as stored: usually clean, sometimes not."""
    kind = rng.random()
    if kind < 0.3:
        return interval(rng, [], NOW, raw=rng.random() < 0.3)
    if kind < 0.45:
        return _daily(rng, [])
    if kind < 0.55:
        return {"type": "once", "at": rng.randrange(0, YEARS_TO)}
    if kind < 0.65:
        return {
            "type": "limit_reset",
            "engine": "claude",
            "repeat": rng.choice(["once", "every_reset"]),
            "at": rng.choice([None, NOW + HOUR]),
        }
    if kind < 0.7:
        return {"type": "cron", "expression": "0 9 * * *", "timeZone": "UTC"}
    return _clean_input(rng)


def _input_cases(rng: random.Random, count: int) -> list[Case]:
    cases: list[Case] = []
    for _ in range(count):
        roll = rng.random()
        if roll < 0.55:
            cases.append(["clean", _clean_input(rng), NOW])
        elif roll < 0.68:
            current = rng.choice(
                [
                    interval(rng, [], NOW),
                    interval(rng, [], NOW, raw=True),
                    _daily(rng, []),
                    {
                        "type": "interval",
                        "everyMinutes": 5,
                        "anchorAt": 0,
                        "weekdays": [],
                        "window": {},
                        "endsAt": None,
                    },
                ]
            )
            incoming = _clean_input(rng)
            if incoming is None:
                incoming = True  # routines.ts merges only a truthy schedule
            if isinstance(incoming, dict) and rng.random() < 0.6:
                incoming["type"] = "interval"
                for key in ("weekdays", "window", "endsAt"):
                    if rng.random() < 0.3:
                        incoming[key] = rng.choice([None, [], [1], {"start": "01:00", "end": "02:00"}, NOW])
            cases.append(["merge", current, incoming])
        elif roll < 0.76:
            schedule = _schedule_like(rng)
            if not isinstance(schedule, dict):
                schedule = {"type": "daily", "time": "09:00", "weekdays": [1]}  # a stored schedule is an object
            if (
                schedule.get("type") not in ("once", "cron", "limit_reset", "interval")
                and "weekdays" not in schedule
                and rng.random() < 0.7
            ):
                schedule["weekdays"] = rng.choice([[1, 2], "135", [], None])
            cases.append(["clone", schedule])
        elif roll < 0.82:
            resets = rng.choice([None, NOW, NOW + 0.5, -NOW, 0, "5", True, [NOW], 1e300, MAX_DATE_MS])
            if rng.random() < 0.5:
                cases.append(["reset", resets])
            else:
                cases.append(
                    ["reset", resets, rng.choice([None, NOW, NOW + 60_000, NOW + 59_999, NOW + 60_001, 0, -1, "x"])]
                )
        elif roll < 0.87:
            cases.append(
                [
                    "days",
                    rng.choice(
                        [
                            *ODD,
                            [3, 1, "2", 1.5, 6, 6, -0.0, 0],
                            list(range(-3, 10)),
                            [6, 5, 4, 3, 2, 1, 0],
                            [1.0, 1],
                            [True, 2],
                        ]
                    ),
                ]
            )
        elif roll < 0.9:
            cases.append(
                [
                    "runsOnce",
                    rng.choice(
                        [
                            {"type": "once"},
                            {"type": "limit_reset"},
                            {"type": "limit_reset", "repeat": "every_reset"},
                            {"type": "limit_reset", "repeat": None},
                            {"type": "daily"},
                            {"type": "cron"},
                            {"type": "interval"},
                        ]
                    ),
                ]
            )
        elif roll < 0.95:
            cases.append(["clock", rng.choice(TIMES + ODD)])
        elif roll < 0.97:
            cases.append(
                [
                    "restricted",
                    rng.choice(
                        [
                            {},
                            {"weekdays": None},
                            {"window": None},
                            {"endsAt": None},
                            {"weekdays": [1]},
                            {"endsAt": 0},
                            {"other": 1},
                        ]
                    ),
                ]
            )
        else:
            schedule = rng.choice(
                [
                    {"type": "once", "at": rng.choice([NOW - 1, NOW, NOW + 1, NOW + 0.5])},
                    {"type": "limit_reset", "engine": "c", "repeat": "once", "at": rng.choice([None, NOW, NOW + 1])},
                    {"type": "limit_reset", "engine": "c", "repeat": "once"},
                    {"type": "once", "at": None},
                ]
            )
            cases.append(["next", schedule, NOW])
    return cases


def _routine(rng: random.Random) -> Row:
    routine: Row = {
        "enabled": rng.random() < 0.8,
        "nextRunAt": rng.choice([None, NOW + rng.randrange(-3 * HOUR, 6 * HOUR)]),
    }
    if rng.random() < 0.5:
        routine["checks"] = rng.choice([[], ["calendar"], ["calendar", "mail", "runs"]])
    if rng.random() < 0.4:
        routine["wakeAt"] = NOW + rng.randrange(-2 * HOUR, 4 * HOUR)
    if rng.random() < 0.5:
        routine["checkedAt"] = NOW - rng.randrange(-HOUR, 4 * HOUR)
    if rng.random() < 0.05:
        routine["nextRunAt"] = NOW + rng.randrange(-HOUR, HOUR) + 0.5
    return routine


def _run(rng: random.Random) -> Row:
    run: Row = {
        "status": rng.choice(["queued", "queued", "running", "waiting", "completed", "failed", "cancelled", "skipped"])
    }
    if rng.random() < 0.5:
        run["retryAt"] = NOW + rng.randrange(-HOUR, 2 * HOUR)
    if rng.random() < 0.6:
        run["startedAt"] = rng.choice([None, NOW - rng.randrange(0, 3 * HOUR)])
    if rng.random() < 0.6:
        run["timeoutMinutes"] = rng.choice([None, 0, 5, 30, 90, 2.5, 600])
    if rng.random() < 0.4:
        run["waitedMs"] = rng.choice([None, 0, rng.randrange(0, HOUR)])
    if rng.random() < 0.3:
        run["asked"] = {
            "approval": rng.random() < 0.5,
            "subject": "to run a command",
            "since": NOW - rng.randrange(-HOUR, 2 * HOUR),
        }
    return run


def _due_cases(rng: random.Random, count: int) -> list[Case]:
    cases: list[Case] = []
    for _ in range(count):
        routines = [_routine(rng) for _ in range(rng.randrange(0, 7))]
        runs = [_run(rng) for _ in range(rng.randrange(0, 6))]
        now = NOW + rng.choice([0, 0, rng.randrange(-HOUR, HOUR)])
        roll = rng.random()
        if roll < 0.3:
            cases.append(["nextDue", routines, runs, now])
        elif roll < 0.55:
            cases.append(["wakeHold", routines, runs, now, rng.choice([2 * HOUR, 30 * MINUTE, 0, 6 * HOUR])])
        elif roll < 0.85:
            skips = None if rng.random() < 0.3 else [rng.random() < 0.3 for _ in routines]
            cases.append(["schedulerDue", routines, runs, now, now + rng.choice([0, 2 * MINUTE, -MINUTE, HOUR]), skips])
        elif roll < 0.93:
            cases.append(["activeRuns", runs, now])
        elif runs:
            cases.append(["activeMs", rng.choice(runs), now])
    return cases


def project_routine(routine: Row) -> Row:
    """What the shadow sends of a routine: the checks array's length, never its items."""
    projected = {key: routine[key] for key in ("enabled", "nextRunAt", "wakeAt", "checkedAt") if key in routine}
    if isinstance(routine.get("checks"), list):
        projected["checks"] = len(routine["checks"])
    return projected


def project_run(run: Row) -> Row:
    """What the shadow sends of a run: `asked.since`, never the subject. `run.asked ? ... : ...` is JavaScript's
    truthiness: an empty object counts, and its `since` is then undefined (UNDEFINED here)."""
    projected = {
        key: run[key] for key in ("status", "retryAt", "startedAt", "timeoutMinutes", "waitedMs") if key in run
    }
    asked = run.get("asked", UNDEFINED)
    if js_truthy(asked):
        projected["askedSince"] = asked.get("since", UNDEFINED) if isinstance(asked, dict) else UNDEFINED
    return projected


def sendable(case: Case) -> bool:
    """Whether the shadow would send a due case: Node counts skipped one whose projection holds an undefined value (a
    run asked of without `since`), which JSON cannot carry, so the port is never asked it."""
    fn, *args = case
    runs = {"nextDue": 1, "wakeHold": 1, "schedulerDue": 1, "activeRuns": 0}
    if fn == "activeMs":
        sent = [project_run(args[0])]
    elif fn in runs:
        sent = [project_run(run) for run in args[runs[fn]]]
    else:
        return True
    return all(value is not UNDEFINED for run in sent for value in run.values())


def _nested(depth: int, inner: Any) -> Any:
    for _ in range(depth):
        inner = [inner]
    return inner


# Where a zone skipped a calendar day (Samoa's Friday 2011-12-30, Kwajalein's Saturday 1993-08-21, Kiritimati's Saturday
# 1994-12-31): the cursors run from a day before to two days after.
SKIPPED_DAYS: Final = {"Pacific/Apia": "2011-12-29T00:00:00Z", "Pacific/Kwajalein": "1993-08-19T12:00:00Z",
                       "Pacific/Kiritimati": "1994-12-29T10:00:00Z"}  # fmt: skip


def _targeted() -> list[Row]:
    """Cases picked by hand, no seed: Node answers them as any other."""
    batches: list[Row] = []
    for tz, start in SKIPPED_DAYS.items():
        first = int(js_date_parse(start))
        batches.append({"tz": tz, "cases": [
            ["next", {"type": "daily", "time": time, "weekdays": [weekday]}, first + step * 4 * HOUR]
            for step in range(19) for time in ("00:00", "09:00", "12:00", "23:30") for weekday in range(7)
        ]})  # fmt: skip
    current = {"type": "interval", "everyMinutes": 30, "anchorAt": 0, "weekdays": [1]}
    inputs: list[Case] = [
        ["merge", current, None], ["merge", current, "interval"], ["merge", {"type": "daily"}, None],
        ["next", {"type": "daily", "weekdays": [1]}, NOW], ["next", {"type": "daily", "time": None}, NOW],
        ["next", {"type": "daily", "time": 900}, NOW],
        ["clean", {"type": "daily", "time": _nested(332, "09:00")}, NOW],
        ["clean", {"type": "daily", "time": _nested(999, ["09", "00"])}, NOW],
        ["clean", {"type": "once", "at": _nested(600, "0x10")}, NOW],
        ["clean", {"type": "daily", "time": [_nested(500, [{"toString": 1}]), "09:00"]}, NOW],
        ["clean", {"type": "interval", "everyMinutes": _nested(400, 5), "anchorAt": 0}, NOW],
    ]  # fmt: skip
    batches.append({"tz": "UTC", "cases": inputs})
    runs: list[Row] = [
        {"status": "running", "startedAt": NOW - HOUR, "timeoutMinutes": 90, "asked": {}},
        {"status": "waiting", "startedAt": NOW - HOUR, "timeoutMinutes": 90, "asked": {"subject": "to run a command"}},
        {"status": "running", "startedAt": NOW - HOUR, "timeoutMinutes": 90, "asked": {"since": None}},
        {"status": "running", "startedAt": NOW - HOUR, "timeoutMinutes": 90, "asked": {"since": NOW - 30 * MINUTE}},
    ]
    routines = [{"enabled": True, "nextRunAt": NOW + 2 * HOUR}]
    due: list[Case] = []
    for run in runs:
        due += [["activeMs", run, NOW], ["schedulerDue", routines, [run], NOW, NOW, None],
                ["nextDue", routines, [run], NOW], ["wakeHold", routines, [run], NOW, HOUR]]  # fmt: skip
    batches.append({"tz": "America/New_York", "cases": due})
    return batches


LOCAL_CASES_PER_ZONE: Final = 1_500
INPUT_CASES: Final = 30_000
DUE_CASES: Final = 22_000


def request() -> Row:
    rng = random.Random(SEED)
    batches = [{"tz": tz, "cases": _local_cases(rng, tz, LOCAL_CASES_PER_ZONE)} for tz in ZONES]
    batches.append({"tz": "UTC", "cases": _input_cases(rng, INPUT_CASES)})
    batches.append({"tz": "America/New_York", "cases": _due_cases(rng, DUE_CASES)})
    batches += _targeted()
    return {"batches": batches}
