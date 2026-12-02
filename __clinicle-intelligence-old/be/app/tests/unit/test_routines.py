"""routines/intervals.py, schedules.py and due.py. Every expected value was read from Node 24.22 running the
TypeScript (routine-schedules.ts, routine-intervals.ts, routine-due.ts) with TZ set to the zone; the due cases are
routine-due.test.ts's own."""

from __future__ import annotations

from typing import Any

import pytest

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import UNDEFINED, iso_ms, js_date_parse, js_json_dumps
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.routines import due, intervals, schedules
from clinicle_app.routines._coerce import MAX_NESTING, TooDeep

ALL = [0, 1, 2, 3, 4, 5, 6]


def _at(text: str) -> int:
    return int(js_date_parse(text))


def _clean(value: object) -> str:
    try:
        return js_json_dumps(schedules.clean_schedule(value, 0)) or ""
    except schedules.RoutineScheduleError as error:
        assert error.status == 400
        return f"error: {error}"


@pytest.mark.parametrize(
    ("value", "cleaned"),
    [
        ({"type": "daily", "time": {"toString": 1}}, "error: Cannot convert object to primitive value"),
        ({"type": "daily", "time": ["09:00"]}, '{"type":"daily","time":"09:00","weekdays":[0,1,2,3,4,5,6]}'),
        ({"type": "daily", "time": [["09:00"]]}, '{"type":"daily","time":"09:00","weekdays":[0,1,2,3,4,5,6]}'),
        ({"type": "daily", "time": [{"toString": 1}]}, "error: Cannot convert object to primitive value"),
        ({"type": "daily", "time": "\u0660\u0669:\u0660\u0660"}, "error: Time must use HH:MM"),  # JS's \d is ASCII
        ({"type": "daily", "time": "09:00\n"}, "error: Time must use HH:MM"),  # and its $ is the end alone
        ({"type": "daily", "time": "0\u0669:0\u0660"}, "error: Time must use HH:MM"),
        ({"type": "once", "at": {"toString": 1}}, "error: Cannot convert object to primitive value"),
        ({"type": "once", "at": {"valueOf": 1}}, "error: Choose a valid date and time"),
        ({"type": "once", "at": {"valueOf": 1, "toString": 2}}, "error: Cannot convert object to primitive value"),
        ({"type": "once", "at": [5]}, '{"type":"once","at":5}'),
        ({"type": "once", "at": "0x10"}, '{"type":"once","at":16}'),
        ({"type": "once", "at": "-0x10"}, "error: Choose a valid date and time"),
        ({"type": "once", "at": "1e100"}, "error: Choose a valid date and time"),
        ({"type": "once", "at": " 12\n"}, '{"type":"once","at":12}'),
        ({"type": "once", "at": True}, '{"type":"once","at":1}'),
        ({"type": "once", "at": None}, '{"type":"once","at":0}'),
        ({"type": "once", "at": []}, '{"type":"once","at":0}'),
        ({"type": "once", "at": [[]]}, '{"type":"once","at":0}'),
        ({"type": "once", "at": "-0"}, '{"type":"once","at":0}'),
        ({"type": "once"}, "error: Choose a valid date and time"),
        ({"type": "interval", "everyMinutes": 5, "anchorAt": 0, "window": {"start": ["01:00"], "end": "02:00"}},
         "error: Interval window times must use HH:MM"),
        ({"type": "interval", "everyMinutes": 5, "anchorAt": 0, "weekdays": [0, -0.0]},
         "error: Choose each interval day only once"),
        ({"type": "interval", "everyMinutes": 5.0, "anchorAt": 0, "weekdays": [1.0]},
         '{"type":"interval","everyMinutes":5,"anchorAt":0,"weekdays":[1]}'),
        ({"type": "interval", "everyMinutes": 5, "anchorAt": 0, "weekdays": ALL},
         '{"type":"interval","everyMinutes":5,"anchorAt":0}'),
        ({"type": "interval", "everyMinutes": 5, "anchorAt": 0, "weekdays": None, "window": None, "endsAt": None},
         '{"type":"interval","everyMinutes":5,"anchorAt":0}'),
        ({"type": "interval", "everyMinutes": 60, "anchorAt": 0, "window": {"start": "09:00", "end": "09:59"}},
         "error: Interval window must be at least as long as the interval"),
        ({"type": "interval", "everyMinutes": True, "anchorAt": 0},
         "error: Interval must be a whole number from 5 to 1440 minutes"),
        ({"type": "limit_reset", "engine": " claude ", "repeat": None}, "error: Choose once or every reset"),
        ({"type": "limit_reset", "engine": "claude", "at": 5.5},
         '{"type":"limit_reset","engine":"claude","repeat":"once","at":null}'),
        ({"type": "limit_reset", "engine": "\u3000claude\u3000"},
         '{"type":"limit_reset","engine":"claude","repeat":"once","at":null}'),
        ({"type": "limit_reset", "engine": "a" * 129}, "error: Choose which AI's limit to wait for"),
        ({"type": "daily", "time": "09:00", "weekdays": [3, 1, "2", 1.5, 6, 6, -0.0, 0]},
         '{"type":"daily","time":"09:00","weekdays":[0,1,3,6]}'),
        ({"type": "weekly"}, "error: Choose a supported schedule"),
        (None, "error: Choose a supported schedule"),
        (["once"], "error: Choose a supported schedule"),
    ],
)  # fmt: skip
def test_clean_schedule_reads_input_as_javascript_does(value: object, cleaned: str) -> None:
    assert _clean(value) == cleaned


def test_load_schedule_drops_what_clean_refuses_cron_included() -> None:
    assert schedules.load_schedule({"type": "weekly"}, 0) is None
    assert schedules.load_schedule({"type": "once", "at": 5}, 0) == {"type": "once", "at": 5}
    cron = {"type": "cron", "expression": "0 9 * * *", "timeZone": "UTC"}
    assert schedules.clean_schedule(cron, 0) == cron
    assert schedules.load_schedule({"type": "cron", "expression": "bad"}, 0) is None
    assert schedules.next_occurrence(cron, 0, jstime.zone("UTC")) == 9 * 3_600_000  # 1970-01-01T09:00:00Z


def _daily(zone: str, time: str, after: str, weekdays: list[int] | None = None) -> str:
    schedule = {"type": "daily", "time": time, "weekdays": ALL if weekdays is None else weekdays}
    at = schedules.next_occurrence(schedule, _at(after), jstime.zone(zone))
    return "null" if at is None else iso_ms(int(at))


@pytest.mark.parametrize(
    ("zone", "time", "after", "expected"),
    [
        ("America/New_York", "02:30", "2026-03-07T12:00:00Z", "2026-03-08T07:30:00.000Z"),  # 02:30 is skipped: 03:30
        ("America/New_York", "02:30", "2026-03-08T06:59:00Z", "2026-03-08T07:30:00.000Z"),
        ("America/New_York", "01:30", "2026-10-31T12:00:00Z", "2026-11-01T05:30:00.000Z"),  # the first 01:30
        ("America/New_York", "01:30", "2026-11-01T05:45:00Z", "2026-11-02T06:30:00.000Z"),  # never the second
        ("America/New_York", "01:30", "2026-11-01T06:10:00Z", "2026-11-02T06:30:00.000Z"),
        ("Australia/Lord_Howe", "02:15", "2026-10-03T00:00:00Z", "2026-10-03T15:45:00.000Z"),
        ("Australia/Lord_Howe", "01:45", "2026-04-04T00:00:00Z", "2026-04-04T14:45:00.000Z"),
        ("Australia/Lord_Howe", "01:45", "2026-04-04T14:50:00Z", "2026-04-05T15:15:00.000Z"),
        ("America/Santiago", "00:30", "2026-09-05T12:00:00Z", "2026-09-06T04:30:00.000Z"),
        ("America/Santiago", "23:30", "2026-04-04T12:00:00Z", "2026-04-05T02:30:00.000Z"),
        ("Antarctica/Troll", "01:30", "2026-10-24T12:00:00Z", "2026-10-24T23:30:00.000Z"),
        ("Antarctica/Troll", "02:30", "2026-03-28T12:00:00Z", "2026-03-29T02:30:00.000Z"),
        ("Pacific/Apia", "12:00", "2011-12-29T00:00:00Z", "2011-12-29T22:00:00.000Z"),
        ("America/Havana", "09:00", "2026-11-24T00:00:00Z", "2026-11-24T14:00:00.000Z"),  # tz 2026e, not 2026f
    ],
)
def test_daily_runs_where_nodes_local_time_puts_them(zone: str, time: str, after: str, expected: str) -> None:
    assert _daily(zone, time, after) == expected


@pytest.mark.parametrize(
    ("zone", "time", "weekday", "after", "expected"),
    [
        # Samoa skipped Friday 2011-12-30: the next Friday is eight days on by setDate's count, the ninth day searched
        ("Pacific/Apia", "09:00", 5, "2011-12-29T20:00:00Z", "2012-01-05T19:00:00.000Z"),
        ("Pacific/Apia", "23:30", 5, "2011-12-29T10:00:00Z", "2012-01-06T09:30:00.000Z"),
        ("Pacific/Kwajalein", "09:00", 6, "1993-08-20T12:00:00Z", "1993-08-27T21:00:00.000Z"),  # Saturday 1993-08-21
        ("Pacific/Kwajalein", "12:00", 6, "1993-08-20T13:00:00Z", "1993-08-28T00:00:00.000Z"),
        ("Pacific/Kiritimati", "23:30", 6, "1994-12-30T10:00:00Z", "1995-01-07T09:30:00.000Z"),  # Saturday 1994-12-31
        ("Pacific/Kiritimati", "00:00", 6, "1994-12-30T11:00:00Z", "1995-01-06T10:00:00.000Z"),
    ],
)
def test_a_skipped_calendar_day_puts_the_next_run_on_the_ninth_day_searched(
    zone: str, time: str, weekday: int, after: str, expected: str
) -> None:
    assert _daily(zone, time, after, [weekday]) == expected


def test_a_daily_time_that_is_not_a_string_fails_as_v8_says() -> None:
    utc = jstime.zone("UTC")
    cases = [
        ({"type": "daily"}, "Cannot read properties of undefined (reading 'split')"),
        ({"type": "daily", "time": None}, "Cannot read properties of null (reading 'split')"),
        ({"type": "daily", "time": 5}, "schedule.time.split is not a function"),
        ({"type": "daily", "time": ["09:00"]}, "schedule.time.split is not a function"),
    ]
    for schedule, message in cases:
        with pytest.raises(JsTypeError) as raised:
            schedules.next_occurrence(schedule, 0, utc)
        assert str(raised.value) == message


def _nested(depth: int, inner: object) -> object:
    for _ in range(depth):
        inner = [inner]
    return inner


def test_arrays_nested_deep_are_joined_as_v8_joins_them_and_past_the_bound_not_guessed() -> None:
    """Node cleans them (it runs out of stack only past about 2,800 levels, as deep as its stack then allows)."""
    for depth in (332, MAX_NESTING):
        assert _clean({"type": "daily", "time": _nested(depth, "09:00")}) == (
            '{"type":"daily","time":"09:00","weekdays":[0,1,2,3,4,5,6]}'
        )
        assert _clean({"type": "once", "at": _nested(depth, 5)}) == '{"type":"once","at":5}'
    assert _clean({"type": "daily", "time": [_nested(400, [{"toString": 1}]), "x"]}) == (
        "error: Cannot convert object to primitive value"
    )
    for call in (schedules.clean_schedule, schedules.load_schedule):
        with pytest.raises(TooDeep):
            call({"type": "daily", "time": _nested(MAX_NESTING + 1, "09:00")}, 0)


def test_daily_weekdays_are_cleaned_and_an_empty_list_is_every_day() -> None:
    assert _daily("America/New_York", "09:00", "2026-11-24T00:00:00Z", [0]) == "2026-11-29T14:00:00.000Z"
    assert _daily("America/New_York", "09:00", "2026-11-24T00:00:00Z", []) == "2026-11-24T14:00:00.000Z"


SUNDAY_NIGHTS: dict[str, Any] = {
    "type": "interval", "everyMinutes": 30, "anchorAt": _at("2026-03-01T00:00:00Z"), "weekdays": [0],
    "window": {"start": "01:00", "end": "04:00"},
}  # fmt: skip


def test_an_interval_window_across_the_spring_forward() -> None:
    new_york = jstime.zone("America/New_York")
    seen: list[str] = []
    at: float = _at("2026-03-08T05:00:00Z")
    for _ in range(6):
        following = schedules.next_occurrence(SUNDAY_NIGHTS, at, new_york)
        assert following is not None
        seen.append(iso_ms(int(following)))
        at = following
    assert seen == [
        "2026-03-08T06:00:00.000Z", "2026-03-08T06:30:00.000Z", "2026-03-08T07:00:00.000Z", "2026-03-08T07:30:00.000Z",
        "2026-03-15T05:00:00.000Z", "2026-03-15T05:30:00.000Z",
    ]  # fmt: skip
    latest = intervals.latest_interval_occurrence(SUNDAY_NIGHTS, _at("2026-03-08T08:00:00Z"), new_york)
    assert iso_ms(int(latest or 0)) == "2026-03-08T07:30:00.000Z"
    assert intervals.interval_allows_occurrence(SUNDAY_NIGHTS, _at("2026-03-08T08:00:00Z"), new_york) is False
    assert intervals.is_same_local_day(_at("2026-03-08T04:59:59Z"), _at("2026-03-08T05:00:00Z"), new_york) is False
    assert intervals.is_same_local_day(_at("2026-03-08T05:00:00Z"), _at("2026-03-09T03:59:00Z"), new_york) is True


def test_null_and_empty_restrictions_restrict() -> None:
    new_york = jstime.zone("America/New_York")
    after = _at("2026-03-08T05:00:00Z")
    ends_null = {"type": "interval", "everyMinutes": 30, "anchorAt": 0, "endsAt": None}
    assert schedules.next_occurrence(ends_null, after, new_york) is None  # candidate > null is candidate > 0
    assert intervals.latest_interval_occurrence(ends_null, after, new_york) is None
    no_days = {"type": "interval", "everyMinutes": 30, "anchorAt": 0, "weekdays": []}
    assert schedules.next_occurrence(no_days, after, new_york) is None  # [] is truthy and holds no day


def test_the_grid_floors_the_double_quotient() -> None:
    """Math.floor(1792832400000 / 438000.00000000006) is 4093224, as Node computes it."""
    schedule = {"type": "interval", "everyMinutes": 7.3, "anchorAt": 0}
    assert intervals.latest_interval_occurrence(schedule, 1_792_832_400_000, jstime.zone("UTC")) == 1_792_832_112_000
    # on a grid of fractional milliseconds the double quotient rounds up to 109816 where // gives 109815
    on_grid = {"type": "interval", "everyMinutes": 33.3, "anchorAt": 12_332_589_482}
    assert intervals.latest_interval_occurrence(on_grid, 231744957481.99997, jstime.zone("UTC")) == 231744957481.99997


def test_merge_keeps_what_the_edit_does_not_name() -> None:
    current = {"type": "interval", "everyMinutes": 5, "anchorAt": 0, "weekdays": [], "endsAt": None}
    merged = schedules.merge_schedule_update(current, {"type": "interval", "1": 2, "everyMinutes": 10})
    assert js_json_dumps(merged) == '{"1":2,"type":"interval","everyMinutes":10,"weekdays":[],"endsAt":null}'
    assert schedules.merge_schedule_update(current, {"type": "interval", "endsAt": None}) == {
        "type": "interval",
        "endsAt": None,
        "weekdays": [],
    }
    daily = {"type": "daily", "time": "09:00", "weekdays": ALL}
    assert schedules.merge_schedule_update(daily, {"type": "interval"}) == {"type": "interval"}
    assert schedules.merge_schedule_update(daily, None) is None  # `current.type !== "interval"` decides first
    for incoming, name in ((None, "null"), (UNDEFINED, "undefined")):
        with pytest.raises(JsTypeError, match=rf"^Cannot read properties of {name} \(reading 'type'\)$"):
            schedules.merge_schedule_update(current, incoming)


def test_clone_copies_as_the_typescript_does() -> None:
    assert schedules.clone_schedule({"type": "weekly", "time": "09:00", "weekdays": "135"}) == {
        "type": "daily", "time": "09:00", "weekdays": ["1", "3", "5"],
    }  # fmt: skip
    for weekdays in (5, None, {"a": 1}, UNDEFINED):
        schedule = {"type": "daily"} if weekdays is UNDEFINED else {"type": "daily", "weekdays": weekdays}
        with pytest.raises(TypeError, match=r"^schedule\.weekdays is not iterable$"):
            schedules.clone_schedule(schedule)
    interval = {"type": "interval", "everyMinutes": 5, "anchorAt": 0, "weekdays": [], "window": {}, "endsAt": None}
    assert schedules.clone_schedule(interval) == interval


def test_limit_reset_occurrence_and_runs_once() -> None:
    assert schedules.limit_reset_occurrence(None) is None
    assert schedules.limit_reset_occurrence("5") is None
    assert schedules.limit_reset_occurrence(1_000) == 61_000
    assert schedules.limit_reset_occurrence(1_000, 61_000) is None
    assert schedules.limit_reset_occurrence(1_000, 60_999) == 61_000
    assert schedules.limit_reset_occurrence(1_000, "x") == 61_000  # at <= "x" is false
    assert schedules.limit_reset_occurrence(-60_000, None) is None  # 0 <= null
    assert schedules.runs_once({"type": "once"}) and schedules.runs_once({"type": "limit_reset", "repeat": None})
    assert not schedules.runs_once({"type": "limit_reset", "repeat": "every_reset"})


MINUTE = 60_000
NOW = 1_792_832_400_000  # Date.UTC(2026, 9, 24, 9, 0)


def _watch(**fields: object) -> dict[str, object]:
    return {"enabled": True, "nextRunAt": NOW + 10 * MINUTE, "checks": 3, **fields}


def test_next_due_wakes_a_cloud_home_for_its_checks_hourly() -> None:
    assert due.next_due_of([], [], NOW) is None
    assert due.next_due_of([{"enabled": True, "nextRunAt": None}], [], NOW) is None
    assert due.next_due_of([_watch(nextRunAt=None)], [], NOW) is None
    assert due.next_due_of([_watch(checkedAt=NOW - 20 * MINUTE)], [], NOW) == NOW + 40 * MINUTE
    assert due.next_due_of([_watch(checkedAt=NOW)], [], NOW) == NOW + due.CHECK_WAKE_MS
    assert due.next_due_of([_watch()], [], NOW) == NOW + due.CHECK_WAKE_MS
    assert due.next_due_of([_watch(checkedAt=NOW, wakeAt=NOW + 25 * MINUTE)], [], NOW) == NOW + 25 * MINUTE
    assert due.next_due_of([_watch(enabled=False, checkedAt=NOW)], [], NOW) is None
    assert due.next_due_of([_watch(checkedAt=NOW, nextRunAt=NOW + 180 * MINUTE)], [], NOW) == NOW + 180 * MINUTE
    assert (
        due.next_due_of([_watch(checkedAt=NOW - 2 * due.CHECK_WAKE_MS, nextRunAt=NOW - 5 * MINUTE)], [], NOW)
        == NOW - 5 * MINUTE
    )
    assert (
        due.next_due_of([_watch(checkedAt=NOW - 3 * due.CHECK_WAKE_MS, nextRunAt=NOW + 14 * MINUTE)], [], NOW)
        == NOW + due.CHECK_WAKE_MS
    )
    # an empty checks array is truthy: the routine counts its (meeting) wake, not its next run
    assert due.next_due_of([_watch(checks=0, wakeAt=NOW + MINUTE)], [], NOW) == NOW + MINUTE
    assert due.next_due_of([_watch(checks=0)], [], NOW) is None


def test_wake_hold_and_scheduler_due() -> None:
    horizon = 2 * due.CHECK_WAKE_MS
    assert due.wake_hold_of([_watch(checkedAt=NOW - 2 * due.CHECK_WAKE_MS)], [], NOW, horizon) == {"hold": False}
    assert due.wake_hold_of([_watch(checkedAt=NOW, wakeAt=NOW + 25 * MINUTE)], [], NOW, horizon) == {
        "hold": True, "reason": "due", "at": NOW + 25 * MINUTE,
    }  # fmt: skip
    assert due.wake_hold_of([], [{"status": "waiting"}], NOW, horizon) == {"hold": True, "reason": "running"}
    assert due.scheduler_due_of([], [], NOW, NOW) is None
    assert due.scheduler_due_of([_watch(nextRunAt=NOW - MINUTE)], [], NOW, NOW + 2 * MINUTE) == NOW + 2 * MINUTE
    assert due.scheduler_due_of([_watch(wakeAt=NOW + MINUTE)], [], NOW, NOW) == NOW + MINUTE
    assert due.scheduler_due_of([{"enabled": True, "nextRunAt": None, "wakeAt": NOW + MINUTE}], [], NOW, NOW) is None
    gone = {"enabled": True, "nextRunAt": NOW - MINUTE, "botId": "gone"}
    here = {"enabled": True, "nextRunAt": NOW + MINUTE, "botId": "here"}
    assert (
        due.scheduler_due_of([gone, here], [], NOW, NOW, lambda routine: routine.get("botId") == "gone") == NOW + MINUTE
    )
    assert due.scheduler_due_of([], [{"status": "queued"}], NOW, NOW) == NOW
    assert due.scheduler_due_of([], [{"status": "queued", "retryAt": NOW + MINUTE}], NOW, NOW) == NOW + MINUTE
    running = {"status": "running", "startedAt": NOW - 10 * MINUTE, "timeoutMinutes": 30}
    assert due.scheduler_due_of([], [running], NOW, NOW) == NOW + 20 * MINUTE
    waiting = {"status": "waiting", "startedAt": NOW - 10 * MINUTE, "waitedMs": 5 * MINUTE, "timeoutMinutes": 30}
    assert due.scheduler_due_of([], [waiting], NOW, NOW) == NOW + 25 * MINUTE
    late = {"status": "running", "startedAt": NOW - 40 * MINUTE, "timeoutMinutes": 30}
    assert due.scheduler_due_of([], [late], NOW, NOW) == NOW
    asked = {"status": "waiting", "startedAt": NOW - 10 * MINUTE, "askedSince": NOW - 4 * MINUTE}
    assert due.active_ms(asked, NOW) == 6 * MINUTE
    assert due.active_runs_of([{"status": "waiting"}], NOW) is False
    assert due.active_runs_of([{"status": "queued", "retryAt": NOW - 1}], NOW) is True
