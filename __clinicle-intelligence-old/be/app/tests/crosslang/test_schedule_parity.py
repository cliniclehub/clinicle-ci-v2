"""The Python routine schedules and due dates (routines/intervals.py, schedules.py, due.py) against the Node server's
own (schedule_driver.ts), answer for answer and error message for error message.

schedule_corpus.py says what the cases hold: local-time questions in 52 zones around every change from 2024 to 2030,
each batch with TZ set to its zone and read in the zone Intl then names (what the shadow sends); cleanSchedule,
loadSchedule, mergeScheduleUpdate, cloneSchedule, cleanDays, limitResetOccurrence and runsOnce over JSON valid and not;
and nextDueOf, wakeHoldOf, schedulerDueOf (with a recorded skip, whose calls are compared too) and activeMs over
TypeScript-shaped routines and runs, which the port reads as the shadow projects them.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from collections import Counter
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Final, cast

import pytest

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.routines import due, intervals, schedules

from ..contract.launcher import node_24
from .schedule_corpus import SKIPPED_DAYS, Case, Row, project_routine, project_run, request, sendable

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("schedule_driver.ts")
SHOWN: Final = 5
LOCAL: Final = frozenset({"next", "latest", "allows", "aligned", "sameDay"})
INPUT: Final = frozenset({"clean", "merge", "clone", "days", "reset", "runsOnce", "clock", "restricted"})
DUE: Final = frozenset({"nextDue", "wakeHold", "schedulerDue", "activeRuns", "activeMs"})


def _shown(call: Callable[[], object]) -> str | None:
    """As the driver shows an answer: JSON.stringify's text, or the class and message of what was thrown."""
    try:
        return js_json_dumps(call())
    except schedules.RoutineScheduleError as error:
        return f"threw RoutineScheduleError: {error}"
    except JsTypeError as error:
        return f"threw TypeError: {error}"
    except jstime.DomainError:
        return "skipped: domain"
    except Exception as error:
        return f"python raised {type(error).__name__}: {error}"


def _scheduler_due(
    routines: list[Row], runs: list[Row], now: float, checks_from: float, skips: list[bool] | None
) -> object:
    projected = [project_routine(routine) for routine in routines]
    asked: list[int] = []

    def skip(routine: Mapping[str, object]) -> bool:
        index = next(index for index, candidate in enumerate(projected) if candidate is routine)
        asked.append(index)
        return cast(list[bool], skips)[index]

    runs_sent = [project_run(run) for run in runs]
    if skips is None:
        return [due.scheduler_due_of(projected, runs_sent, now, checks_from), asked]
    return [due.scheduler_due_of(projected, runs_sent, now, checks_from, skip), asked]


def python_answer(case: Case, where: jstime.Zone) -> str | None:
    fn, *args = case
    routines = lambda: [project_routine(routine) for routine in args[0]]  # noqa: E731
    runs = lambda position: [project_run(run) for run in args[position]]  # noqa: E731
    calls: dict[str, Callable[[], object]] = {
        "next": lambda: schedules.next_occurrence(args[0], args[1], where),
        "latest": lambda: intervals.latest_interval_occurrence(args[0], args[1], where),
        "allows": lambda: intervals.interval_allows_occurrence(args[0], args[1], where),
        "aligned": lambda: intervals.next_aligned_interval(args[0], args[1]),
        "restricted": lambda: intervals.interval_has_restrictions(args[0]),
        "clock": lambda: intervals.clock_minutes(args[0]),
        "sameDay": lambda: intervals.is_same_local_day(args[0], args[1], where),
        "merge": lambda: schedules.merge_schedule_update(args[0], args[1]),
        "clone": lambda: schedules.clone_schedule(args[0]),
        "days": lambda: schedules.clean_days(args[0]),
        "reset": lambda: schedules.limit_reset_occurrence(*args),
        "runsOnce": lambda: schedules.runs_once(args[0]),
        "nextDue": lambda: due.next_due_of(routines(), runs(1), args[2]),
        "wakeHold": lambda: due.wake_hold_of(routines(), runs(1), args[2], args[3]),
        "activeRuns": lambda: due.active_runs_of(runs(0), args[1]),
        "activeMs": lambda: due.active_ms(project_run(args[0]), args[1]),
        "schedulerDue": lambda: _scheduler_due(args[0], args[1], args[2], args[3], args[4]),
    }
    if fn == "clean":
        return js_json_dumps(
            [
                _shown(lambda: schedules.clean_schedule(args[0], args[1])),
                js_json_dumps(schedules.load_schedule(args[0], args[1])),
            ]
        )
    return _shown(calls[fn])


@pytest.fixture(scope="module")
def answers() -> tuple[Row, Row]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = request()
    with tempfile.TemporaryDirectory(prefix="omb-schedule-") as home:
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(cases, ensure_ascii=True), "ascii")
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
        node_answers = cast(Row, json.loads((folder / "out").read_text("utf-8")))
    return cases, node_answers


def _compare(kinds: frozenset[str], answers: tuple[Row, Row]) -> Counter[str]:
    """Compares each case of these kinds but those the shadow would not send (counted as "unsent")."""
    cases, theirs = answers
    seen: Counter[str] = Counter()
    wrong: list[str] = []
    for batch, node_batch in zip(cases["batches"], theirs["batches"], strict=True):
        assert node_batch["zone"] == jstime.resolve_zone(batch["tz"]), batch["tz"]
        where = jstime.zone(node_batch["zone"])
        for case, node in zip(batch["cases"], node_batch["answers"], strict=True):
            if case[0] not in kinds:
                continue
            if not sendable(case):
                seen["unsent"] += 1
                continue
            seen[case[0]] += 1
            python = python_answer(case, where)
            if python != node:
                wrong.append(f"- TZ={batch['tz']} {js_json_dumps(case)}\n  node:   {node}\n  python: {python}")
    assert not wrong, f"{len(wrong)} of {sum(seen.values())} cases differ:\n" + "\n".join(wrong[:SHOWN])
    return seen


def test_node_has_the_tz_version_of_the_zone_rules(answers: tuple[Row, Row]) -> None:
    assert answers[1]["tz"] == jstime.TZ_VERSION


def test_local_time_schedules_agree_in_every_zone(answers: tuple[Row, Row]) -> None:
    seen = _compare(LOCAL, answers)
    assert sum(seen.values()) >= 75_000 and min(seen.values()) > 2_000, seen


def test_schedule_input_agrees_message_for_message(answers: tuple[Row, Row]) -> None:
    seen = _compare(INPUT, answers)
    assert sum(seen.values()) >= 29_000 and seen["clean"] > 15_000, seen


def test_due_dates_agree(answers: tuple[Row, Row]) -> None:
    seen = _compare(DUE, answers)
    assert sum(seen.values()) >= 20_000, seen
    # a run asked of without `since` (an empty object is truthy) is projected with an undefined `askedSince`: unsent
    assert seen["unsent"] == 8, seen


def test_a_skipped_calendar_day_takes_the_daily_search_to_its_ninth_day(answers: tuple[Row, Row]) -> None:
    """Node runs some of the targeted daily schedules eight local days after the cursor's (offset 8, the last the
    search tries), which only a skipped calendar day makes the next match; the port agreed with each above."""
    cases, theirs = answers
    reached: Counter[str] = Counter()
    for batch, node_batch in zip(cases["batches"], theirs["batches"], strict=True):
        if batch["tz"] not in SKIPPED_DAYS or any(case[0] != "next" for case in batch["cases"]):
            continue
        where = jstime.zone(batch["tz"])
        for case, node in zip(batch["cases"], node_batch["answers"], strict=True):
            if node != "null":
                days = [jstime.local_time(where, int(at)) // jstime.MS_PER_DAY for at in (case[2], json.loads(node))]
                reached[batch["tz"]] += days[1] - days[0] == 8
    assert min(reached[tz] for tz in SKIPPED_DAYS) >= 20, reached


def test_the_corpus_reaches_what_it_must(answers: tuple[Row, Row]) -> None:
    """Node's answers show each path ran: every error message, results and nulls of each local-time question, the
    TypeErrors, and due dates both ways."""
    cases, theirs = answers
    shown: Counter[str] = Counter()
    for batch, node_batch in zip(cases["batches"], theirs["batches"], strict=True):
        for case, node in zip(batch["cases"], node_batch["answers"], strict=True):
            fn = case[0]
            if fn == "clean":
                clean = json.loads(node)[0]
                shown["clean " + (clean.split(": ", 1)[1] if clean.startswith("threw") else "ok")] += 1
            elif node is None or node.startswith("threw"):
                shown[f"{fn} {node}"] += 1
            else:
                shown[f"{fn} {'null' if node == 'null' else 'false' if node == 'false' else 'value'}"] += 1
    messages = [
        "Choose a valid date and time", "Time must use HH:MM", "Interval must be a whole number from 5 to 1440 minutes",
        "Choose a valid interval start time", "Choose at least one valid interval day",
        "Interval days must be whole numbers from 0 to 6", "Choose each interval day only once",
        "Choose a valid interval time window", "Interval window times must use HH:MM",
        "Interval window must start before it ends on the same day",
        "Interval window must be at least as long as the interval", "Choose a valid interval end time after its start",
        "Choose which AI's limit to wait for", "Choose once or every reset", "Choose a supported schedule",
        "Cannot convert object to primitive value", "ok",
    ]  # fmt: skip
    missing = [message for message in messages if shown[f"clean {message}"] == 0]
    assert not missing, missing
    for fn in ("next", "latest", "aligned"):
        assert shown[f"{fn} null"] > 30 and shown[f"{fn} value"] > 1_000, (fn, shown)
    assert shown["allows false"] > 500 and shown["allows value"] > 500
    assert shown["clone threw TypeError: schedule.weekdays is not iterable"] > 10
    assert shown["nextDue null"] > 100 and shown["nextDue value"] > 1_000


def _wall_kind(where: jstime.Zone, at: int, time: str) -> str:
    """Whether a daily run landed off its time (a skipped wall time), on a repeated wall time, or plainly."""
    fields = jstime.local_fields(where, at)
    if f"{fields.hours:02d}:{fields.minutes:02d}" != time:
        return "shifted"
    wall = jstime.local_time(where, at)
    near = [index for index, start in enumerate(where.starts) if index and abs(start - at) < 2 * 86_400_000]
    instants = {wall - where.offsets[index - shift] for index in near for shift in (0, 1)}
    repeats = [instant for instant in instants if instant != at and jstime.local_time(where, instant) == wall]
    return "repeated" if repeats else "plain"


def test_daily_runs_land_in_gaps_and_repeats(answers: tuple[Row, Row]) -> None:
    cases, theirs = answers
    kinds: Counter[str] = Counter()
    for batch, node_batch in zip(cases["batches"], theirs["batches"], strict=True):
        where = jstime.zone(node_batch["zone"])
        for case, node in zip(batch["cases"], node_batch["answers"], strict=True):
            if case[0] == "next" and case[1].get("type") == "daily" and node != "null" and "threw" not in node:
                kinds[_wall_kind(where, int(json.loads(node)), case[1]["time"])] += 1
    assert kinds["shifted"] > 100 and kinds["repeated"] > 100 and kinds["plain"] > 10_000, kinds
