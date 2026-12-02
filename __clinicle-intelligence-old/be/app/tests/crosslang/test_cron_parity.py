"""The croner port (routines/croner.py, cron_schedule.py, and the cron branches of schedules.py) against the Node
server's own (cron_driver.ts on croner 10.0.1), answer for answer and error message for error message.

cron_corpus.py says what the cases hold. Each answer is the runs' epoch milliseconds or the error's class and message,
compared byte for byte, and with it how many steps croner's search took (the port's loop must make the same ones).
The port answers every case but those it cannot know, and each of those must be one Node's own run shows it cannot (the
driver's --facts pass, which watches croner): an instant outside the zone rules Node wrote ("domain"), a pattern croner
reads as a date ("date"). Both search to the year 3000 however many steps that takes: no answer of Node's may say it
ran out of stack. From 3000-01-02Z on the port must answer, as Node does, whatever the zone (unless croner reads the
pattern as a date).
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import ClassVar, Final, cast

import pytest

from clinicle_app.core import jstime
from clinicle_app.core.jscompat import js_date_parse, js_json_dumps
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.routines import cron_schedule, croner, schedules
from clinicle_app.shadow import STACK_OVERFLOW

from ..contract.launcher import node_24
from .cron_corpus import DEEP, DEEP_AFTER, DEEP_ZONE, DEEPEST, FAR_START, MAX_TIME, Case, Row, request

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("cron_driver.ts")
SHOWN: Final = 5
# The driver collects as it goes (cron_driver.ts): each of the two processes then peaks near 0.25 GB on macOS, not 3.5 GB.
NODE_FLAGS: Final = ("--expose-gc", "--max-semi-space-size=1")


class Unknown(Exception):
    """The port cannot know this case's answer, for this reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _shown(call: Callable[[], object]) -> str | None:
    """As the driver shows an answer: JSON.stringify's text, or the class and message of what was thrown."""
    try:
        return js_json_dumps(call())
    except schedules.RoutineScheduleError as error:
        return f"threw RoutineScheduleError: {error}"
    except croner.JsError as error:
        return f"threw {error.name}: {error.message}"
    except JsTypeError as error:
        return f"threw TypeError: {error}"
    except jstime.DomainError as error:
        raise Unknown("domain") from error
    except croner.OnceUnknowable as error:
        raise Unknown("date") from error


def python_answer(case: Case) -> str | None:
    fn, *args = case
    if fn == "runs":
        return _shown(lambda: cron_schedule.next_cron_runs(args[0], args[1], args[2]))
    if fn == "normalize":
        return _shown(lambda: cron_schedule.normalize_cron_schedule(args[0], args[1]))
    if fn == "clean":
        return js_json_dumps(
            [
                _shown(lambda: schedules.clean_schedule(args[0], args[1])),
                _shown(lambda: schedules.load_schedule(args[0], args[1])),
            ]
        )
    # nextOccurrence of a cron schedule reads no local time: its own timezone's
    return _shown(lambda: schedules.next_occurrence(args[0], args[1], jstime.zone("UTC")))


def run_drivers(node: str, cases: Row) -> tuple[Row, Row]:
    """Node's answers, and (in a second process at the same time) its facts."""
    with tempfile.TemporaryDirectory(prefix="omb-cron-") as home:
        folder = Path(home)
        (folder / "request.json").write_text(json.dumps(cases, ensure_ascii=True), "ascii")
        runs: list[tuple[subprocess.Popen[bytes], Path]] = []
        try:
            for name, driver_flags in (("answers", []), ("facts", ["--facts"])):
                with (
                    (folder / "request.json").open("rb") as stdin,
                    (folder / f"{name}.out").open("wb") as stdout,
                    (folder / f"{name}.err").open("wb") as stderr,
                ):
                    runs.append((subprocess.Popen(
                        [node, *NODE_FLAGS, "--experimental-strip-types", "--no-warnings", str(DRIVER), *driver_flags],
                        stdin=stdin, stdout=stdout, stderr=stderr, env={"HOME": home, "PATH": str(Path(node).parent)},
                        cwd=DRIVER.parent,
                    ), folder / name))  # fmt: skip
            for process, out in runs:
                assert process.wait(timeout=900) == 0, out.with_suffix(".err").read_text("utf-8")[-3000:]
        finally:
            for process, _ in runs:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        theirs, facts = (cast(Row, json.loads(out.with_suffix(".out").read_text("utf-8"))) for _, out in runs)
        return theirs, facts


@pytest.fixture(scope="module")
def answers() -> tuple[Row, Row, Row]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = request()
    theirs, facts = run_drivers(node, cases)
    return cases, theirs, facts


def _justified(reason: str, fact: list[object]) -> bool:
    """Whether Node's own run shows the port cannot know the answer."""
    earliest, latest, _, parsed = fact
    if reason == "domain":
        return (earliest is not None and cast(float, earliest) < jstime.DOMAIN_START_MS) or (
            latest is not None and cast(float, latest) >= jstime.DOMAIN_END_MS
        )
    return reason == "date" and parsed is True


def _far(case: Case) -> bool:
    after = case[2]
    return isinstance(after, int | float) and FAR_START <= after <= MAX_TIME - 86_400_000


class _Watched(croner.Cron):
    """A Cron that is listed when made, so that how deep its searches went can be read after the case."""

    made: ClassVar[list[croner.Cron]] = []

    def __init__(self, expression: str, zone: croner.CronZone) -> None:
        _Watched.made.append(self)
        super().__init__(expression, zone)


@contextmanager
def watching() -> Iterator[None]:
    """cron_schedule makes _Watched calculators while this lasts."""
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(cron_schedule, "Cron", _Watched)
        yield


def judged(case: Case, node: str, fact: list[object]) -> tuple[str, str | None]:
    """What the case counts as (its function, or "skipped <reason>") and, if the port is wrong about it, how."""
    _Watched.made.clear()
    try:
        python = python_answer(case)
    except Unknown as unknown:
        if (unknown.reason == "domain" and _far(case)) or not _justified(unknown.reason, fact):
            return (
                f"skipped {unknown.reason}",
                f"python: skipped {unknown.reason}, which Node's run does not show ({fact})",
            )
        return f"skipped {unknown.reason}", None
    if python != node:
        return case[0], f"python: {python}"
    deepest = max((cron.deepest for cron in _Watched.made), default=0)
    if deepest != fact[2]:
        return case[0], f"python's search went {deepest} calls deep, Node's {fact[2]}"
    return case[0], None


Judged = list[tuple[Case, str, object]]
"""Each case, what it counted as, and how deep Node's search went (its facts)."""


@pytest.fixture(scope="module")
def compared(answers: tuple[Row, Row, Row]) -> tuple[Counter[str], Counter[str], Judged]:
    """Every case compared or skipped; the counts by function and by the reason skipped, and each case's verdict."""
    cases, theirs, facts = answers
    seen: Counter[str] = Counter()
    skipped: Counter[str] = Counter()
    verdicts: Judged = []
    wrong: list[str] = []
    with watching():
        for batch, node_batch, fact_batch in zip(cases["batches"], theirs["batches"], facts["batches"], strict=True):
            assert node_batch["zone"] == jstime.resolve_zone(batch["tz"]), batch["tz"]
            for case, node, fact in zip(batch["cases"], node_batch["answers"], fact_batch["answers"], strict=True):
                kind, problem = judged(case, node, fact)
                if kind.startswith("skipped "):
                    skipped[kind.removeprefix("skipped ")] += 1
                else:
                    seen[kind] += 1
                verdicts.append((case, kind, fact[2]))
                if problem is not None:
                    wrong.append(f"- TZ={batch['tz']} {js_json_dumps(case)}\n  node:   {node}\n  {problem}")
    assert not wrong, f"{len(wrong)} of {sum(seen.values()) + sum(skipped.values())} cases differ:\n" + "\n".join(
        wrong[:SHOWN]
    )
    return seen, skipped, verdicts


def test_node_has_the_zone_rules_versions(answers: tuple[Row, Row, Row]) -> None:
    assert (answers[1]["tz"], answers[1]["icu"]) == (jstime.TZ_VERSION, jstime.ICU_VERSION)


def test_every_cron_answer_agrees_and_every_skip_is_one_node_shows(
    compared: tuple[Counter[str], Counter[str], Judged],
) -> None:
    seen, skipped, _ = compared
    assert sum(seen.values()) >= 100_000, (seen, skipped)
    assert min(seen[fn] for fn in ("runs", "normalize", "clean", "next")) >= 10_000, seen
    # Node's own run touched instants past 2100, and read patterns as dates, in some of them
    assert set(skipped) == {"domain", "date"} and skipped["domain"] >= 100 and skipped["date"] >= 20, skipped
    assert sum(skipped.values()) < sum(seen.values()) / 20, skipped


def test_a_search_node_finishes_thousands_of_calls_deep_is_compared(
    compared: tuple[Counter[str], Counter[str], Judged],
) -> None:
    """Both follow croner's search however long it is: from 2026-11-18 in New York, `0 9 31 4,6 *` and the others of
    DEEP take 4,867 to 6,813 steps, those of DEEPEST 8,761 and more (as calls, Node ran out of stack on them), and none
    has a run: each is compared, and agreed, with the same steps."""
    deep: dict[str, list[tuple[str, object]]] = {}
    for case, kind, deepest in compared[2]:
        value = case[1] if isinstance(case[1], dict) else {}
        if case[2] == DEEP_AFTER and value.get("timeZone") == DEEP_ZONE:
            deep.setdefault(cast(str, value["expression"]), []).append(
                (kind if kind.startswith("skipped") else "", deepest)
            )
    for expressions, least in ((DEEP, 4_867), (DEEPEST, 8_761)):
        for expression in expressions:
            assert [kind for kind, _ in deep[expression]] == ["", "", ""], (expression, deep[expression])
            assert all(cast(int, steps) >= least for _, steps in deep[expression]), (expression, deep[expression])


def _node_answers(answers: tuple[Row, Row, Row]) -> list[tuple[str, Case, str]]:
    cases, theirs, _ = answers
    return [
        (batch["tz"], case, json.loads(node)[0] if case[0] == "clean" else node)
        for batch, node_batch in zip(cases["batches"], theirs["batches"], strict=True)
        for case, node in zip(batch["cases"], node_batch["answers"], strict=True)
    ]


def test_the_corpus_reaches_what_it_must(answers: tuple[Row, Row, Row]) -> None:
    """Node's answers show each path ran: every message of cronCalculator's, of croner's parser that five-part mode
    reaches, croner reading a pattern as a date, runs and none; and Node never ran out of stack."""
    shown = _node_answers(answers)
    assert not [(tz, case) for tz, case, text in shown if STACK_OVERFLOW in text]
    messages = {text.split(": ", 1)[1] for _, _, text in shown if text.startswith("threw")}
    expected = [
        "Choose a valid cron schedule", "Cron schedules accept only type, expression and timeZone; start/end dates",
        "Cron must have five fields: minute hour day-of-month month weekday",
        "Choose an IANA timezone such as America/New_York", "Choose a valid IANA timezone such as America/New_York",
        "This cron expression has no future runs. Choose dates that exist.", "Choose between 1 and 1000 cron preview runs",
        "Choose a valid cron preview date",
        "Invalid cron expression: Invalid ISO8601 passed to timezone parser.",
        *(f"CronPattern: configuration entry {index} (" for index in range(1, 6)),
        "contains illegal characters.", "CronPattern: configuration entry minute () is empty",
        "CronPattern: configuration entry day () is empty", "CronPattern: configuration entry dayOfWeek () is empty",
        "CronPattern: Day-of-week field cannot be empty after '+' modifier.", "CronPattern: minute is not a number: '",
        "CronPattern: dayOfWeek is not a number: '", "CronPattern: nearestWeekdays is not a number: '",
        *(f"CronPattern: Invalid value for {part}: " for part in ("minute", "hour", "day", "month", "dayOfWeek", "nearestWeekdays")),
        "CronPattern: nth weekday out of range, should be 1-5 or L. Value: ", ", Type: string",
        "CronPattern: From value is larger than to value: '", "CronPattern: Syntax error, illegal stepping: 0",
        "CronPattern: Syntax error, steps cannot be greater than maximum value of part (",
        "CronPattern: Syntax error, illegal range with stepping: '", "CronPattern: Syntax error, illegal range: '",
        "CronPattern: Syntax error, illegal lower range (NaN)", "CronPattern: Syntax error, illegal upper range (NaN)",
        "CronPattern: Syntax error, illegal stepping: (NaN)", "CronPattern: Syntax error, illegal stepping: '",
        "CronPattern: Syntax error, stepping with missing prefix ('", "CronPattern: Syntax error, stepping with numeric prefix ('",
        "CronPattern: Syntax error, W is not allowed in ranges with stepping.", "CronPattern: Syntax error, W is not allowed in a range.",
        "CronPattern: Syntax error, W is not allowed in parts with stepping.",
    ]  # fmt: skip
    missing = [part for part in expected if not any(part in message for message in messages)]
    assert not missing, missing
    runs = Counter(text == "[]" for _, case, text in shown if case[0] == "runs" and not text.startswith("threw"))
    assert runs[True] > 500 and runs[False] > 20_000, runs


def _runs(answers: tuple[Row, Row, Row], tz: str, expression: str) -> set[int]:
    found: set[int] = set()
    for zone, case, text in _node_answers(answers):
        value = case[1] if isinstance(case[1], dict) else {}
        if zone == tz and case[0] == "runs" and value.get("expression") == expression and text.startswith("["):
            found.update(json.loads(text))
    return found


def test_croner_takes_the_later_instant_where_a_fall_back_is_not_one_hour(answers: tuple[Row, Row, Row]) -> None:
    """The spec's H2, in Node's answers (the port agreed with each): on 2024-04-07 Lord Howe's 01:45 is 14:45Z (+11)
    and again 15:15Z (+10:30), and croner runs at 15:15Z only; on 2024-10-27 Troll's 01:30 is 23:30Z (+02) and again
    01:30Z (+00), and croner runs at 01:30Z only. In New York, whose fall-back is an hour, the first instant."""
    lord_howe = _runs(answers, "Australia/Lord_Howe", "45 1 * * *")
    assert int(js_date_parse("2024-04-06T15:15:00Z")) in lord_howe
    assert int(js_date_parse("2024-04-06T14:45:00Z")) not in lord_howe
    troll = _runs(answers, "Antarctica/Troll", "30 1 * * *")
    assert int(js_date_parse("2024-10-27T01:30:00Z")) in troll
    assert int(js_date_parse("2024-10-26T23:30:00Z")) not in troll
