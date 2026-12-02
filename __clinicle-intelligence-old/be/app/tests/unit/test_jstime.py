"""core/jstime.py: JavaScript Date's local time on the rules Node wrote. Every expected value was read from Node 24.22
(tz 2026e) with TZ set to the zone (`new Date(...)`, its getters, setDate, setHours, Date.UTC)."""

from __future__ import annotations

import pytest

from clinicle_app.core import jstime, jszones
from clinicle_app.core.jscompat import days_from_civil, iso_ms, js_date_parse


def _at(text: str) -> int:
    return int(js_date_parse(text))


def _wall(text: str) -> int:
    """A wall-clock time written as ISO, as milliseconds read as if UTC (what ES LocalTime gives)."""
    date, time = text.split("T")
    year, month, day = (int(part) for part in date.split("-"))
    hours, minutes, seconds = time.split(":")
    whole, _, fraction = seconds.partition(".")
    ms = int(fraction.ljust(3, "0")) if fraction else 0
    return ((days_from_civil(year, month, day) * 24 + int(hours)) * 60 + int(minutes)) * 60_000 + int(whole) * 1000 + ms


@pytest.mark.parametrize(
    ("zone", "wall", "instant"),
    [
        # a spring-forward gap is read with the offset before it; a repeated wall time is its first instant
        ("America/New_York", "2026-03-08T02:30:00", "2026-03-08T07:30:00.000Z"),
        ("America/New_York", "2026-03-08T01:59:59.999", "2026-03-08T06:59:59.999Z"),
        ("America/New_York", "2026-03-08T03:00:00", "2026-03-08T07:00:00.000Z"),
        ("America/New_York", "2026-11-01T01:30:00", "2026-11-01T05:30:00.000Z"),
        ("America/New_York", "2026-11-01T00:59:59.999", "2026-11-01T04:59:59.999Z"),
        ("America/New_York", "2026-11-01T02:00:00", "2026-11-01T07:00:00.000Z"),
        ("Australia/Lord_Howe", "2026-10-04T02:15:00", "2026-10-03T15:45:00.000Z"),  # a half-hour gap
        ("Australia/Lord_Howe", "2026-04-05T01:45:00", "2026-04-04T14:45:00.000Z"),  # a half-hour repeat
        ("Antarctica/Troll", "2026-03-29T02:00:00", "2026-03-29T02:00:00.000Z"),  # a two-hour gap
        ("Antarctica/Troll", "2026-10-25T02:00:00", "2026-10-25T00:00:00.000Z"),  # a two-hour repeat
        ("Pacific/Apia", "2011-12-30T12:00:00", "2011-12-30T22:00:00.000Z"),  # the day Samoa skipped
        ("Pacific/Apia", "2011-12-29T23:59:59.999", "2011-12-30T09:59:59.999Z"),
        ("Pacific/Apia", "2011-12-31T00:00:00", "2011-12-30T10:00:00.000Z"),
        ("America/Santiago", "2026-09-06T00:30:00", "2026-09-06T04:30:00.000Z"),  # a midnight that does not exist
        ("America/Santiago", "2026-04-04T23:30:00", "2026-04-05T02:30:00.000Z"),
    ],
)
def test_a_wall_time_reads_back_as_v8_reads_it(zone: str, wall: str, instant: str) -> None:
    assert iso_ms(jstime.local_to_utc(jstime.zone(zone), _wall(wall))) == instant


def test_local_fields_are_the_date_getters() -> None:
    new_york = jstime.zone("America/New_York")
    assert list(jstime.local_fields(new_york, 1_772_953_200_000)) == [2026, 2, 8, 0, 3, 0, 0, 0]
    assert list(jstime.local_fields(new_york, 1_772_953_199_999)) == [2026, 2, 8, 0, 1, 59, 59, 999]
    # both instants of the repeated 01:30
    assert list(jstime.local_fields(new_york, 1_793_511_000_000)) == [2026, 10, 1, 0, 1, 30, 0, 0]
    assert list(jstime.local_fields(new_york, 1_793_514_600_000)) == [2026, 10, 1, 0, 1, 30, 0, 0]
    assert list(jstime.local_fields(new_york, 0)) == [1969, 11, 31, 3, 19, 0, 0, 0]


def test_set_date_and_set_hours_are_v8s() -> None:
    new_york = jstime.zone("America/New_York")
    # 02:30 on the 8th is skipped, so it reads as 03:30
    assert iso_ms(jstime.set_date(new_york, _at("2026-03-07T07:30:00Z"), 8) or 0) == "2026-03-08T07:30:00.000Z"
    assert iso_ms(jstime.set_hours(new_york, _at("2026-03-08T12:00:00Z"), 2, 30) or 0) == "2026-03-08T07:30:00.000Z"
    # one argument keeps the minutes, seconds and milliseconds; 25 hours carries into the next day
    assert iso_ms(jstime.set_hours(new_york, _at("2026-03-08T12:34:56.789Z"), 25) or 0) == "2026-03-09T05:34:56.789Z"
    assert iso_ms(jstime.set_date(new_york, _at("2026-01-31T12:00:00Z"), 60) or 0) == "2026-03-01T12:00:00.000Z"


def test_date_utc_carries_months_maps_two_digit_years_and_clips() -> None:
    assert jstime.date_utc(99, 0) == 915_148_800_000
    assert jstime.date_utc(2026, 12, 1) == 1_798_761_600_000
    assert jstime.date_utc(2026, -1, 1) == 1_764_547_200_000
    assert jstime.date_utc(275760, 8, 13) == 8_640_000_000_000_000
    assert jstime.date_utc(275760, 8, 13, 0, 0, 0, 1) is None
    assert jstime.date_utc(-271821, 3, 20) == -8_640_000_000_000_000
    assert jstime.date_utc(-271821, 3, 19, 23, 59, 59, 999) is None
    assert jstime.date_utc(1_000_001, 0) is None  # past V8's MakeDay


def test_time_clip_truncates_toward_zero() -> None:
    assert jstime.time_clip(1.9) == 1
    assert jstime.time_clip(-1.9) == -1
    assert jstime.time_clip(8.64e15) == 8_640_000_000_000_000
    assert jstime.time_clip(8.64e15 + 1) is None
    assert jstime.time_clip(float("nan")) is None
    assert jstime.time_clip(float("inf")) is None


def test_names_resolve_without_regard_to_ascii_case() -> None:
    assert jstime.resolve_zone("america/new_york") == "America/New_York"
    assert jstime.resolve_zone("ASIA/KOLKATA") == "Asia/Calcutta"  # ICU's canonical spelling
    assert jstime.resolve_zone("us/pacific-new") == "America/Los_Angeles"
    assert jstime.resolve_zone("Etc/GMT") == "UTC"
    assert jstime.resolve_zone("antarctica/dumontdurville") == "Antarctica/DumontDUrville"
    assert jstime.resolve_zone("America/New_\u212aork") is None  # the Kelvin sign is not ASCII "k"
    assert jstime.resolve_zone("Canada/East-Saskatchewan") == "America/Regina"  # ICU keeps it; tzdata dropped it
    for refused in ("Factory", "Etc/Unknown", "Asia/Hanoi", "", " UTC"):
        assert jstime.resolve_zone(refused) is None
    for offset_id in ("+05:30", "-08:00", "+05", "-00", "+0530", "+05:00"):  # Intl takes ES2024's offset ids
        assert jstime.resolve_zone(offset_id) is None
    with pytest.raises(jstime.UnknownZone, match="Invalid time zone specified: Mars/Olympus_Mons"):
        jstime.zone("Mars/Olympus_Mons")


def test_outside_the_domain_is_an_error_not_a_guess() -> None:
    utc = jstime.zone("UTC")
    with pytest.raises(jstime.DomainError):
        jstime.local_fields(utc, -1)
    with pytest.raises(jstime.DomainError):
        jstime.local_fields(utc, jstime.DOMAIN_END_MS)
    with pytest.raises(jstime.DomainError):
        jstime.local_to_utc(utc, jstime.DOMAIN_START_MS + jstime.MS_PER_DAY)  # within two days of the start
    assert jstime.local_to_utc(utc, jstime.DOMAIN_START_MS + 2 * jstime.MS_PER_DAY) == 2 * jstime.MS_PER_DAY
    assert jstime.offset_at(utc, jstime.DOMAIN_END_MS - 1) == 0


def test_havana_follows_tz_2026e_as_node_does() -> None:
    """Node's ICU (tz 2026e) has Cuba fall back on 1 November 2026; tz 2026f keeps it on daylight time."""
    assert jstime.TZ_VERSION == "2026e"
    havana = jstime.zone("America/Havana")
    assert jstime.offset_at(havana, _at("2026-10-31T12:00:00Z")) == -4 * 3_600_000
    assert jstime.offset_at(havana, _at("2026-11-24T14:00:00Z")) == -5 * 3_600_000


def test_the_changes_v8s_date_cache_cannot_tell_apart_are_found_from_the_rules() -> None:
    """Two changes less than 19 days apart: 19 such pairs in the domain (Western Sahara 1976, Tucuman 2004, five
    Brazilian zones in 2000, Gaza and Hebron six times each from 2040), each window reaching 19 days past either."""
    windows = {name: jstime.short_pair_windows(jstime.zone(name)) for name in jszones.RULES}
    assert sum(len(found) for found in windows.values()) == 19
    assert {name for name, found in windows.items() if found} == {
        "Africa/El_Aaiun", "America/Argentina/Tucuman", "America/Boa_Vista", "America/Fortaleza", "America/Maceio",
        "America/Noronha", "America/Recife", "Asia/Gaza", "Asia/Hebron",
    }  # fmt: skip
    gaza = jstime.zone("Asia/Gaza")
    first, second = _at("2040-10-20T00:00:00Z"), _at("2040-10-26T23:00:00Z")
    assert windows["Asia/Gaza"][0] == (first - jstime.DATE_CACHE_SPAN_MS, second + jstime.DATE_CACHE_SPAN_MS)
    assert jstime.DATE_CACHE_SPAN_MS == 19 * jstime.MS_PER_DAY
    assert jstime.near_short_pair(gaza, first - jstime.DATE_CACHE_SPAN_MS - 5, first - jstime.DATE_CACHE_SPAN_MS)
    assert not jstime.near_short_pair(gaza, 0, first - jstime.DATE_CACHE_SPAN_MS - 1)
    assert not jstime.near_short_pair(gaza, second + jstime.DATE_CACHE_SPAN_MS + 1, _at("2041-01-01T00:00:00Z"))
    assert not jstime.near_short_pair(jstime.zone("America/New_York"), 0, jstime.DOMAIN_END_MS)
