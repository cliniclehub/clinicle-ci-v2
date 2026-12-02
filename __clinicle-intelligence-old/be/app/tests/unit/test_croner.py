"""The croner port's quirks one by one (the spec's H5 and H2), with the answers Node's croner 10.0.1 gives
(tests/crosslang/test_cron_parity.py holds the port to Node over the whole grammar)."""

from __future__ import annotations

import pytest

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import js_date_parse, js_parse_int
from clinicle_app.routines import cron_schedule, croner, schedules

AFTER = int(js_date_parse("2026-11-24T08:00:00Z"))  # a Tuesday


def _runs(expression: str, count: int = 5, zone: str = "UTC", after: float = AFTER) -> list[str]:
    schedule = {"type": "cron", "expression": expression, "timeZone": zone}
    return [_iso(at) for at in cron_schedule.next_cron_runs(schedule, after, count)]


def _iso(at: int) -> str:
    from clinicle_app.core.jscompat import iso_ms

    return iso_ms(at)


def _refused(expression: str) -> str:
    with pytest.raises(cron_schedule.CronError) as raised:
        cron_schedule.normalize_cron_schedule({"type": "cron", "expression": expression, "timeZone": "UTC"}, AFTER)
    return raised.value.message


EVERY_DAY = [f"2026-11-{day}T09:00:00.000Z" for day in (24, 25, 26, 27, 28)]


def test_a_question_mark_after_a_day_or_weekday_runs_every_day() -> None:
    """croner sets its star flags before `?` becomes `*`, so the field with `?` is not "any" but "every": OR'ed with
    the other day field, every day matches."""
    assert _runs("0 9 1 * ?") == EVERY_DAY
    assert _runs("0 9 ? * 1") == EVERY_DAY


def test_nth_weekdays() -> None:
    assert _runs("0 9 * * MON#", 3) == [
        "2026-11-30T09:00:00.000Z",
        "2026-12-07T09:00:00.000Z",
        "2026-12-14T09:00:00.000Z",
    ]
    assert _runs("0 9 * * 1#1#2", 2) == ["2026-12-07T09:00:00.000Z", "2027-01-04T09:00:00.000Z"]  # the first Monday
    assert _runs("0 9 * * 5L", 2) == ["2026-11-27T09:00:00.000Z", "2026-12-25T09:00:00.000Z"]  # the last Friday
    assert _refused("0 9 * * 1#6") == (
        "Invalid cron expression: CronPattern: nth weekday out of range, should be 1-5 or L. Value: 6, Type: string"
    )
    assert _refused("0 9 * * L") == "Invalid cron expression: CronPattern: dayOfWeek is not a number: 'L'"


def test_names_are_replaced_in_order_and_ranges_of_weekdays_take_seven_as_sunday() -> None:
    assert _refused("0 9 * * sunday") == (
        "Invalid cron expression: CronPattern: configuration entry 5 (0day) contains illegal characters."
    )
    assert _runs("0 9 * * MON-sun") == EVERY_DAY
    assert _runs("0 9 * * 0-7/2", 4) == [f"2026-11-{day}T09:00:00.000Z" for day in (24, 26, 28, 29)]


def test_a_step_needs_a_star_or_a_range_before_it() -> None:
    assert _refused("5/10 * * * *") == (
        "Invalid cron expression: CronPattern: Syntax error, stepping with numeric prefix ('5/10') is not allowed. "
        "Use wildcard (*/step) or range (min-max/step) instead."
    )
    assert _refused("/10 * * * *").startswith(
        "Invalid cron expression: CronPattern: Syntax error, stepping with missing"
    )
    assert _runs("10-50/20 9 * * *", 3) == [f"2026-11-24T09:{minute}:00.000Z" for minute in (10, 30, 50)]


def test_last_days_and_nearest_weekdays() -> None:
    assert _runs("0 9 L * *", 2) == ["2026-11-30T09:00:00.000Z", "2026-12-31T09:00:00.000Z"]
    assert _runs("0 9 LW * *", 2) == ["2026-11-30T09:00:00.000Z", "2026-12-31T09:00:00.000Z"]
    assert _runs("0 9 1W * *", 2) == ["2026-12-01T09:00:00.000Z", "2027-01-01T09:00:00.000Z"]
    assert _refused("0 9 W * *") == "Invalid cron expression: CronPattern: nearestWeekdays is not a number: 'W'"


def test_numbers_are_read_by_parse_int_and_large_ones_print_as_javascript_prints_them() -> None:
    assert js_parse_int("15W") == 15 and js_parse_int("1L") == 1 and js_parse_int("x") != js_parse_int("x")
    assert _refused("0 99999999999999999999 * * *") == (
        "Invalid cron expression: CronPattern: Invalid value for hour: 100000000000000000000"
    )
    assert _refused("0 " + "9" * 22 + " * * *") == "Invalid cron expression: CronPattern: Invalid value for hour: 1e+22"
    assert _runs("0 9 * * 1L-5", 1) == ["2026-11-24T09:00:00.000Z"]  # parseInt("1L") is 1: Monday to Friday


def test_the_search_ends_at_the_year_3000() -> None:
    pattern = croner.CronPattern("0 0 1 7 *")
    july = [2999, 5, 1, 0, 0, 1, 0]
    assert croner._recurse(july, pattern)[0] and july[:3] == [2999, 6, 1]  # pyright: ignore[reportPrivateUsage]
    january = croner.CronPattern("0 0 1 1 *")
    assert not croner._recurse([2999, 5, 1, 0, 0, 1, 0], january)[0]  # pyright: ignore[reportPrivateUsage]
    # From 3000-01-02Z every zone's clock is in the year 3000: no runs, whatever the zone, as Node answers.
    for zone in ("UTC", "Etc/GMT+12", "Pacific/Kiritimati", "America/New_York"):
        assert _runs("* * * * *", 3, zone, after=int(js_date_parse("3000-01-02T00:00:00Z"))) == []
    with pytest.raises(jstime.DomainError):  # 3000-01-01Z is still 2999 west of Greenwich: past the zone rules
        _runs("* * * * *", 3, "America/New_York", after=int(js_date_parse("3000-01-01T00:00:00Z")))


def test_february_29_is_found_though_apply_normalises_it() -> None:
    """apply's table has no leap years, so 29 February is carried through Date.UTC (to itself) and the search goes round
    once more; the run is the same."""
    assert _runs("0 9 29 2 *", 2) == ["2028-02-29T09:00:00.000Z", "2032-02-29T09:00:00.000Z"]
    assert _refused("0 9 30 2 *") == "This cron expression has no future runs. Choose dates that exist."


NEW_YORK_AFTER = 1_795_000_000_000  # 2026-11-18T09:46:40Z


@pytest.mark.parametrize(
    "expression, depth",
    [("0 9 31 4,6 *", 4_867), ("0 9 31 2,4 *", 4_867), ("0 9 31 9,11 *", 4_869), ("0 9 31 4,6,9 *", 6_813),
     ("0 9 31 4,6,9,11 *", 8_761), ("0 9 30 2 *", 2_921)],
)  # fmt: skip
def test_every_search_is_answered_however_deep_croners_chain_goes(expression: str, depth: int) -> None:
    """croner's search calls itself once a step; the port loops, on to the year 3000, and so does the Node server. From
    2026-11-18 in New York none of these has a run. The step counts are Node's own (croner's recurse, counted)."""
    value = {"type": "cron", "expression": expression, "timeZone": "America/New_York"}
    with pytest.raises(cron_schedule.CronError) as raised:
        cron_schedule.normalize_cron_schedule(value, NEW_YORK_AFTER)
    assert raised.value.message == "This cron expression has no future runs. Choose dates that exist."
    _, cron = cron_schedule.cron_calculator(value)
    assert cron_schedule.future_runs(cron, NEW_YORK_AFTER, 3) == [] and cron.deepest == depth


NEAREST_ALL = ",".join(f"{day}W" for day in range(1, 32))


def test_nearest_weekdays_are_worked_out_once_a_month(monkeypatch: pytest.MonkeyPatch) -> None:
    """croner works out every W day's nearest weekday again for each day it tries (31 times 31 a month); the port once
    for each month it searches, with the same runs (Node's): so a search through 31 W days to the year 3000 is cheap."""
    value = {"type": "cron", "expression": f"0 9 {NEAREST_ALL} * +1#5", "timeZone": "America/New_York"}
    assert [_iso(at) for at in cron_schedule.next_cron_runs(value, NEW_YORK_AFTER, 4)] == [
        "2026-11-30T14:00:00.000Z", "2027-03-29T13:00:00.000Z", "2027-05-31T13:00:00.000Z", "2027-08-30T13:00:00.000Z",
    ]  # fmt: skip
    value["expression"] = f"30 2 {NEAREST_ALL} 3,11 *"
    assert [_iso(at) for at in cron_schedule.next_cron_runs(value, NEW_YORK_AFTER, 3)] == [
        "2026-11-19T07:30:00.000Z", "2026-11-20T07:30:00.000Z", "2026-11-23T07:30:00.000Z",
    ]  # fmt: skip
    asked: list[tuple[int, int, int]] = []
    nearest = croner._nearest_weekday  # pyright: ignore[reportPrivateUsage]

    def counted(year: int, month: int, day: int) -> int:
        asked.append((year, month, day))
        return nearest(year, month, day)

    monkeypatch.setattr(croner, "_nearest_weekday", counted)
    value["expression"] = f"0 9 {NEAREST_ALL} 4,6 +0"  # never a Sunday: no run in April or June of 2027 to 2999
    _, cron = cron_schedule.cron_calculator(value)
    assert cron_schedule.future_runs(cron, NEW_YORK_AFTER, 1) == [] and cron.deepest == 4_867
    assert len(asked) == 31 * 2 * (2999 - 2027 + 1) and len(set(asked)) == len(asked)


def test_lord_howe_and_troll_repeat_a_wall_time_and_croner_takes_its_later_instant() -> None:
    """croner's fromTZ probes exactly one hour earlier: where clocks go back 30 minutes (Lord Howe, 2024-04-07, 02:00
    to 01:30) or two hours (Troll, 2024-10-27, 03:00 to 01:00), it lands on the later instant. In New York, whose
    clocks go back an hour, on the first."""
    assert _runs("45 1 * * *", 1, "Australia/Lord_Howe", int(js_date_parse("2024-04-06T12:00:00Z"))) == [
        "2024-04-06T15:15:00.000Z"
    ]
    assert _runs("30 1 * * *", 1, "Antarctica/Troll", int(js_date_parse("2024-10-26T20:00:00Z"))) == [
        "2024-10-27T01:30:00.000Z"
    ]
    assert _runs("30 1 * * *", 1, "America/New_York", int(js_date_parse("2024-11-03T04:00:00Z"))) == [
        "2024-11-03T05:30:00.000Z"
    ]
    # inside New York's repeated hour the first candidate lies in the past: futureRuns asks for more
    assert _runs("30 1 * * *", 1, "America/New_York", int(js_date_parse("2024-11-03T06:00:00Z"))) == [
        "2024-11-04T06:30:00.000Z"
    ]


def test_a_skipped_wall_time_runs_after_the_gap() -> None:
    assert _runs("30 2 * * *", 1, "America/New_York", int(js_date_parse("2024-03-10T05:00:00Z"))) == [
        "2024-03-10T07:30:00.000Z"
    ]


def test_cron_calculator_messages_and_the_kept_schedule() -> None:
    kept = cron_schedule.normalize_cron_schedule(
        {"type": "cron", "expression": "  0  9\t1 * *  ", "timeZone": " asia/kolkata "}, AFTER
    )
    assert list(kept.items()) == [("type", "cron"), ("expression", "0 9 1 * *"), ("timeZone", "asia/kolkata")]
    for zone, message in (
        ("Factory", "Choose an IANA timezone such as America/New_York, Asia/Kolkata, or UTC"),
        ("Etc/Unknown", "Choose a valid IANA timezone such as America/New_York, Asia/Kolkata, or UTC"),
        ("+05:30", "Choose an IANA timezone such as America/New_York, Asia/Kolkata, or UTC"),
        ("utc", "Choose an IANA timezone such as America/New_York, Asia/Kolkata, or UTC"),
    ):
        with pytest.raises(cron_schedule.CronError, match=message.replace("/", ".")):
            cron_schedule.normalize_cron_schedule({"type": "cron", "expression": "0 9 * * *", "timeZone": zone}, AFTER)
    assert (
        cron_schedule.normalize_cron_schedule(
            {"type": "cron", "expression": "0 9 * * *", "timeZone": "SystemV/EST5"}, AFTER
        )["timeZone"]
        == "SystemV/EST5"
    )
    with pytest.raises(cron_schedule.CronError, match="1 and 1000"):
        cron_schedule.next_cron_runs(kept, AFTER, 1001)
    with pytest.raises(cron_schedule.CronError, match="preview date"):
        cron_schedule.next_cron_runs(kept, 8.64e15 + 1, 3)


def test_a_pattern_croner_reads_as_a_date_is_not_answered() -> None:
    """Node reads "0 9:30 * * *" with Date.parse (as 2000-01-01 09:30 local time, so it has no future run)."""
    with pytest.raises(croner.OnceUnknowable):
        _runs("0 9:30 * * *", 1)


def test_clean_schedule_and_next_occurrence_take_cron_schedules() -> None:
    value = {"type": "cron", "expression": "0 9 * * 1", "timeZone": "UTC"}
    assert schedules.clean_schedule(value, AFTER) == value
    assert schedules.next_occurrence(value, AFTER, jstime.zone("UTC")) == js_date_parse("2026-11-30T09:00:00Z")
    with pytest.raises(schedules.RoutineScheduleError, match="no future runs"):
        schedules.clean_schedule({**value, "expression": "0 9 30 2 *"}, AFTER)
    assert schedules.load_schedule({**value, "expression": "bad"}, AFTER) is None
