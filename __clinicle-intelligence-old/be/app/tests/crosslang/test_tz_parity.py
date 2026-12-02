"""Time zones (core/jszones.py, core/jstime.py) against Node's own Intl and Date (tz_driver.ts).

core/jszones.py is exactly what tests/fixtures/gen-jszones.mjs writes under this Node; every name Python's zoneinfo
lists was probed; each change it lists is where Intl's offset changes, to the millisecond; names in any ASCII case
resolve as Intl resolves them; 200,000 seeded (zone, instant) pairs read the local fields Intl reads; and with TZ set to
each zone, Date's getters, the Date constructor from local fields (ES UTC(t)) around every change in the domain, setDate
and setHours give what jstime gives.

Date is not compared within 19 days of two changes closer than 19 days (V8's DateCache takes no zone to change twice in
that span, and answers depend on what was asked before; see core/jstime.py, whose short_pair_windows are the windows
left out, as the shadow leaves them out): Intl is, there as everywhere. ES2024's offset ids ("+05:30"), which Intl
accepts and the rules cannot hold, are refused by the port.
"""

from __future__ import annotations

import json
import random
import re
import subprocess
import tempfile
import zoneinfo
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final, cast

import pytest

from clinicle_app.core import jstime, jszones
from clinicle_app.core.jscompat import iso_ms

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

APP: Final = Path(__file__).resolve().parents[2]
GENERATOR: Final = APP / "tests" / "fixtures" / "gen-jszones.mjs"
TABLE: Final = APP / "src" / "clinicle_app" / "core" / "jszones.py"
DRIVER: Final = Path(__file__).with_name("tz_driver.ts")
SEED: Final = 3_2026_11_26
HOUR: Final = 3_600_000
DAY: Final = 24 * HOUR
INTL_SAMPLES: Final = 200_000
SHOWN: Final = 5
# What the wall times around a change are moved by, from the change's wall time on either side of it.
NUDGES: Final = (-90 * 60_000, -HOUR, -1, 0, 1, 30 * 60_000, HOUR, 90 * 60_000)
# Names Intl accepts that name no zone (ES2024's offset ids): the port refuses them.
OFFSET_IDS: Final = ("+05:30", "-08:00", "+05", "-00", "+0530", "+14:00", "-12")
# TZ values Date is checked under besides each resolved zone: links, ICU-only names and aliases Intl resolves elsewhere.
ALIASES: Final = (
    "US/Pacific", "US/Pacific-New", "Asia/Kolkata", "SystemV/EST5EDT", "SystemV/AST4", "Europe/Kyiv", "Etc/UTC",
    "America/Argentina/ComodRivadavia", "Pacific/Enderbury", "Asia/Saigon", "Atlantic/Jan_Mayen",
)  # fmt: skip

Row = dict[str, Any]


def test_the_zone_rules_are_nodes_own() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    result = subprocess.run([node, str(GENERATOR)], capture_output=True, text=True, timeout=600, check=False)
    assert result.returncode == 0, result.stderr[-2000:]
    assert result.stdout == TABLE.read_text("utf-8"), f"regenerate it: node {GENERATOR.relative_to(APP)} --write"


def test_every_name_this_systems_tzdata_lists_was_probed() -> None:
    """The generator finds Intl's links by probing the names Python's zoneinfo listed when it was written."""
    block = re.search(r"const IANA = `([^`]*)`", GENERATOR.read_text("utf-8"))
    assert block is not None
    probed = set(block[1].split())
    missing = sorted(set(zoneinfo.available_timezones()) - probed)
    assert not missing, f"add these to the generator's IANA names and regenerate: {missing}"


def test_the_table_holds_what_the_port_needs() -> None:
    assert jszones.TZ_VERSION == "2026e" and jszones.ICU_VERSIONS == ("78.3", "79.1")
    assert jszones.DOMAIN_START_MS == 0
    assert jszones.DOMAIN_END_MS == 4_133_980_800_000  # 2101-01-01
    assert set(jszones.NAMES.values()) == set(jszones.RULES)
    assert all(jszones.NAMES[zone.lower()] == zone for zone in jszones.RULES)
    assert {"systemv/est5", "us/pacific-new", "ist", "canada/east-saskatchewan"} <= jszones.ICU_ONLY
    assert not {"factory", "etc/unknown", "localtime"} & set(jszones.NAMES)


def _shuffled_case(rng: random.Random, name: str) -> str:
    return "".join(char.upper() if rng.random() < 0.5 else char.lower() for char in name)


def _outside(windows: tuple[tuple[int, int], ...], at: int) -> bool:
    return not any(low <= at <= high for low, high in windows)


def _in_domain(at: int) -> bool:
    return jszones.DOMAIN_START_MS <= at < jszones.DOMAIN_END_MS


def _in_wall_domain(wall: int) -> bool:
    return jszones.DOMAIN_START_MS + 2 * DAY <= wall < jszones.DOMAIN_END_MS - 2 * DAY


def _date_cases(rng: random.Random, tz: str) -> Row:
    zone = jstime.zone(tz)
    windows = jstime.short_pair_windows(zone)
    changes = zone.starts[1:]
    fields = [at for change in changes for at in (change - 1, change) if _outside(windows, at)]
    fields += [
        at
        for at in (rng.randrange(jszones.DOMAIN_START_MS, jszones.DOMAIN_END_MS) for _ in range(300))
        if _outside(windows, at)
    ]
    walls: list[int] = []
    for index, change in enumerate(changes, start=1):
        for offset in (zone.offsets[index - 1], zone.offsets[index]):
            walls += [change + offset + nudge for nudge in NUDGES]
    walls += [rng.randrange(jszones.DOMAIN_START_MS, jszones.DOMAIN_END_MS) for _ in range(300)]
    walls = [wall for wall in walls if _in_wall_domain(wall)]
    picked = [
        at
        for at in (rng.choice(fields) + rng.randrange(-DAY, DAY) for _ in range(150))
        # setDate moves at most two months, so every answer stays inside the domain
        if _in_wall_domain(at - 70 * DAY) and _in_wall_domain(at + 70 * DAY) and _outside(windows, at)
    ]
    set_date = [
        [at, jstime.local_fields(zone, at).date + rng.choice([-40, -31, -1, 0, 1, 2, 7, 28, 31, 32, 60])]
        for at in picked
    ]
    set_hours = [[at, rng.choice([
        [rng.randrange(24)], [rng.randrange(24), rng.randrange(60)], [rng.randrange(24), rng.randrange(60), 0, 0],
        [rng.choice([-1, 24, 25, 47]), rng.randrange(-5, 70)], [rng.randrange(24), rng.randrange(60), rng.randrange(-5, 70), rng.randrange(-5, 1100)],
    ])] for at in picked]  # fmt: skip
    return {"fields": fields, "walls": walls, "setDate": set_date, "setHours": set_hours}


@pytest.fixture(scope="module")
def request_and_answers() -> tuple[Row, Row]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    rng = random.Random(SEED)
    zones = sorted(jszones.RULES)
    changes = {name: list(jstime.zone(name).starts[1:]) for name in zones}
    names = [
        *jszones.NAMES,
        *jszones.NAMES.values(),
        *(_shuffled_case(rng, key) for key in jszones.NAMES for _ in range(3)),
    ]
    names += [
        "Factory", "Etc/Unknown", "posix/America/New_York", "right/UTC", "localtime", "posixrules", "America/New York",
        "America/New_York ", " UTC", "", "America/New_\u212aork", "\u0130ST", "Asia/Hanoi", "Mars/Olympus_Mons",
        "US/Pacific-Old", "Etc/GMT+13", "Etc/GMT-15", "GMT+5", "Z", "Canada/East-Saskatchewan",
    ]  # fmt: skip
    intl: list[tuple[str, int]] = []
    keys = list(jszones.NAMES)
    while len(intl) < INTL_SAMPLES:
        name = rng.choice(keys)
        zone = jstime.zone(name)
        if rng.random() < 0.4 and len(zone.starts) > 1:
            at = rng.choice(zone.starts[1:]) + rng.randrange(-2 * DAY, 2 * DAY)
        else:
            at = rng.randrange(jszones.DOMAIN_START_MS, jszones.DOMAIN_END_MS)
        if _in_domain(at):
            intl.append((_shuffled_case(rng, name) if rng.random() < 0.3 else name, at))
    # Date under TZ: names shorter than five characters are left out, as ICU checks them against the C library's zone.
    tz_values = sorted({*(zone for zone in zones if len(zone) >= 5 or zone == "UTC"), *ALIASES})
    dates = {tz: _date_cases(rng, tz) for tz in tz_values}
    request: Row = {"changes": changes, "names": names, "offsetIds": list(OFFSET_IDS), "intl": intl, "dates": dates}
    with tempfile.TemporaryDirectory(prefix="omb-tz-") as home:
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(request, ensure_ascii=True), "ascii")
        with (
            (folder / "request.json").open("rb") as stdin,
            (folder / "out").open("wb") as stdout,
            (folder / "err").open("wb") as stderr,
        ):
            process = subprocess.Popen(
                [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
                stdin=stdin, stdout=stdout, stderr=stderr, env={"HOME": home, "PATH": str(Path(node).parent)}, cwd=DRIVER.parent,
            )  # fmt: skip
            try:
                returncode = process.wait(timeout=900)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        assert returncode == 0, (folder / "err").read_text("utf-8")[-3000:]
        answers = cast(Row, json.loads((folder / "out").read_text("utf-8")))
    return request, answers


def _report(what: str, wrong: list[str], total: int) -> None:
    assert not wrong, f"{len(wrong)} of {total} {what} differ:\n" + "\n".join(wrong[:SHOWN])


def test_node_has_the_tz_version_the_table_was_written_with(request_and_answers: tuple[Row, Row]) -> None:
    assert request_and_answers[1]["tz"] == jszones.TZ_VERSION


def test_each_change_is_where_intls_offset_changes(request_and_answers: tuple[Row, Row]) -> None:
    request, answers = request_and_answers
    wrong: list[str] = []
    total = 0
    for name, instants in request["changes"].items():
        zone = jstime.zone(name)
        for index, (at, (before, after)) in enumerate(zip(instants, answers["changes"][name], strict=True), start=1):
            total += 1
            if [before, after] != [zone.offsets[index - 1], zone.offsets[index]]:
                wrong.append(
                    f"{name} at {iso_ms(at)}: node {before} -> {after}, table {zone.offsets[index - 1]} -> {zone.offsets[index]}"
                )
    _report("changes", wrong, total)
    assert total > 30_000


def test_names_resolve_as_intl_resolves_them(request_and_answers: tuple[Row, Row]) -> None:
    request, answers = request_and_answers
    wrong = [f"{name!r}: node {theirs!r}, python {jstime.resolve_zone(name)!r}"
             for name, theirs in zip(request["names"], answers["names"], strict=True) if jstime.resolve_zone(name) != theirs]  # fmt: skip
    _report("names", wrong, len(request["names"]))
    assert len(request["names"]) > 3_000


def test_offset_ids_intl_accepts_are_refused_by_the_port(request_and_answers: tuple[Row, Row]) -> None:
    request, answers = request_and_answers
    accepted = dict(zip(request["offsetIds"], answers["offsetIds"], strict=True))
    assert all(accepted.values()), accepted
    assert all(resolved.startswith(("+", "-")) for resolved in accepted.values()), accepted
    assert [jstime.resolve_zone(name) for name in accepted] == [None] * len(accepted)


def test_local_fields_are_intls(request_and_answers: tuple[Row, Row]) -> None:
    request, answers = request_and_answers
    wrong = [f"{name} at {at} ({iso_ms(at)}): node {theirs}, python {list(jstime.local_fields(jstime.zone(name), at))}"
             for (name, at), theirs in zip(request["intl"], answers["intl"], strict=True)
             if list(jstime.local_fields(jstime.zone(name), at)) != theirs]  # fmt: skip
    _report("Intl local fields", wrong, len(request["intl"]))
    assert len(request["intl"]) >= INTL_SAMPLES


def _python_dates(name: str, asked: Row) -> Row:
    zone = jstime.zone(name)
    return {
        "fields": [list(jstime.local_fields(zone, at)) for at in asked["fields"]],
        "walls": [jstime.local_to_utc(zone, wall) for wall in asked["walls"]],
        "setDate": [jstime.set_date(zone, at, date) for at, date in asked["setDate"]],
        "setHours": [jstime.set_hours(zone, at, *clock) for at, clock in asked["setHours"]],
    }


def test_dates_under_tz_read_and_set_local_time_as_jstime_does(request_and_answers: tuple[Row, Row]) -> None:
    """As the shadow will: the zone is the one Intl says the process is in (resolvedOptions().timeZone)."""
    request, answers = request_and_answers
    counts = dict.fromkeys(("fields", "walls", "setDate", "setHours"), 0)
    wrong: list[str] = []
    for tz, asked in request["dates"].items():
        theirs = answers["dates"][tz]
        assert theirs["zone"] is not None, f"TZ={tz}: Intl names no default zone"
        windows = jstime.short_pair_windows(jstime.zone(theirs["zone"]))
        ours = _python_dates(theirs["zone"], asked)
        for part, total in counts.items():
            counts[part] = total + len(asked[part])
            for index, (node, python) in enumerate(zip(theirs[part], ours[part], strict=True)):
                if node != python and (part != "fields" or _outside(windows, asked[part][index])):
                    wrong.append(
                        f"TZ={tz} ({theirs['zone']}) {part} {asked[part][index]}: node {node}, python {python}"
                    )
    _report("Date answers", wrong, sum(counts.values()))
    assert counts["fields"] > 70_000 and counts["walls"] > 500_000
    assert counts["setDate"] > 50_000 and counts["setHours"] > 50_000


def test_tz_names_icu_takes_as_the_default_zone(request_and_answers: tuple[Row, Row]) -> None:
    """With TZ set, Intl's default zone is the zone TZ names, except where ICU refuses the value as a host zone (its
    isValidOlsonID): a name with letters after its digits (SystemV/EST5EDT), but for the four POSIX-style names it
    allows. The process is then in the computer's own zone, and Date follows it too. The shadow sends the zone Intl
    names, so it stays right either way."""
    request, answers = request_and_answers
    refused = sorted(tz for tz in request["dates"] if answers["dates"][tz]["zone"] != jstime.resolve_zone(tz))
    allowed = {"PST8PDT", "MST7MDT", "CST6CDT", "EST5EDT"}
    assert refused == sorted(tz for tz in request["dates"] if re.search(r"[0-9][A-Za-z]", tz) and tz not in allowed)
    assert "SystemV/EST5EDT" in refused and "SystemV/EST5" not in refused


def test_stable_zones_agree_with_the_system_tzdata() -> None:
    """An independent source for the table's decoding: zones whose rules have not changed since 2007 read as this
    machine's tzdata reads them (America/Havana, changed in tz 2026f, need not: that is why Node writes the rules)."""
    for name in ("America/New_York", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe", "UTC"):
        info = zoneinfo.ZoneInfo(name)
        zone = jstime.zone(name)
        for at in range(1_200_000_000_000, jszones.DOMAIN_END_MS, 3 * DAY + HOUR):
            system = (datetime(1970, 1, 1, tzinfo=UTC) + timedelta(milliseconds=at)).astimezone(info).utcoffset()
            assert system is not None and int(system.total_seconds() * 1000) == jstime.offset_at(zone, at), (
                name,
                iso_ms(at),
            )
