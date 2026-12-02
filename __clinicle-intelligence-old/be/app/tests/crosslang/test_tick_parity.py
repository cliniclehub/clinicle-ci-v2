"""The routine scheduler's decisions (routines/scheduler.py) against the Node server's own RoutineManager.

tick_driver.ts runs the server's RoutineManager over seeded scheduling states (every schedule type, overlap modes,
late runs at and around 12 h, limit resets, held routines, waits on a person and on a hand-off, runs running, queued,
deferred, retried and failed, routines turned off by their computer not starting, callbacks that throw, the
restart-recovery state, the startup runs, near MAX_RUNS) and the fixed TARGETED states, with stub options and an
injected clock, and prints every decision the tick shadow showed. Each is replayed here by compare_tick exactly as the
app replays what the server sends: none may differ, and each one not compared is counted with its reason.

Every state also runs with no shadow hook, its clock moving or not: its transcript (each stub call with what it was
given, the microtasks after each start and interrupt, the file after each step) must be the same. Then the deliberate
bugs, each applied alone to a copy of the port: each must be caught; and a value of another type than the server's,
however Python's == sees it, differs.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
import tempfile
import types
from collections import Counter
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Final, cast

import pytest

import clinicle_app.routines.scheduler as scheduler_module
from clinicle_app import shadow
from clinicle_app.core.jscompat import js_json_loads

from ..contract.launcher import node_24
from .tick_coverage import coverage

pytestmark = pytest.mark.crosslang

DRIVER: Final = Path(__file__).with_name("tick_driver.ts")
SCHEDULER: Final = Path(scheduler_module.__file__)
SEED: Final = 7
STATES: Final = 3_000
BATCH: Final = 100
WORKERS: Final = 8
ZONES: Final = (
    "UTC", "America/New_York", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe", "America/Sao_Paulo",
    "Pacific/Chatham", "Asia/Tehran", "Europe/Berlin", "America/Los_Angeles",
)  # fmt: skip
# Decisions with more runs than this are left out of the deliberate-bug passes, which need none of them.
MUTANT_RUNS: Final = 200

# The deliberate bugs: the spec's for step (a) (docs/migration/specs/slice-7-automation.md, section 4) that a tick
# decision can show, and the slice's own. Each is (name, the port's text, the bug).
BUGS: Final = (
    ("catch-up 11 h, not 12 h", "CATCH_UP_MS: Final = 12 * 60 * 60_000", "CATCH_UP_MS: Final = 11 * 60 * 60_000"),
    ("missed at 12 h exactly (catch-up at < 12 h)", 'if late > CATCH_UP_MS and schedule.get("type") != "limit_reset":',
     'if late >= CATCH_UP_MS and schedule.get("type") != "limit_reset":'),
    ("a late limit reset marked missed (limit resets not excepted)",
     'if late > CATCH_UP_MS and schedule.get("type") != "limit_reset":', "if late > CATCH_UP_MS:"),
    ("overlap queue treated as skip", 'if not overlapping or (routine.get("overlap") == "queue" and not scheduled_queued):',
     "if not overlapping:"),
    ("two queued runs under queue", 'if not overlapping or (routine.get("overlap") == "queue" and not scheduled_queued):',
     'if not overlapping or routine.get("overlap") == "queue":'),
    ("skipNeedsNotice ignoring lastSkippedAt", "return due_at >= stale_at and (previous is UNDEFINED or _number(previous) < stale_at)",
     "return due_at >= stale_at"),
    ("the skip receipt sent twice (lastSkippedAt not kept)", 'routine["lastSkippedAt"] = scheduled_for', "pass"),
    (">= for > at the due instant", 'return not _nullish(next_run) and _number(next_run) <= self.now',
     "return not _nullish(next_run) and _number(next_run) < self.now"),
    ("scheduledFor = pendingAt for intervals", "scheduled_for = pending_at if latest is None else latest", "scheduled_for = pending_at"),
    ("a checks routine missed", 'if "checks" in routine:  # a routine with checks never misses',
     'if "checks" in routine and self.now - _number(_or(routine.get("nextRunAt"), self.now)) <= CATCH_UP_MS:'),
    ("startupLaunchId ignored", 'if given and self.launch == "same":', "if False:"),
    ("requeue without retried", 'if run.get("target") == "bot" and "retried" not in run:  # requeueOnce',
     'if run.get("target") == "bot":  # requeueOnce'),
    ("publish before commit", """            self._save()
        for routine in due_routines:
            self._emit_routine(routine)
        for run in scheduled:
            self._emit_run(run)""", """        for routine in due_routines:
            self._emit_routine(routine)
        for run in scheduled:
            self._emit_run(run)
        if due_routines:
            self._save()"""),
    ("the next run counted from the occurrence, not max(now, occurrence)", "after = _max(now, occurrence)", "after = occurrence"),
    ("a wait superseded without its notice window", "or not _number(since) <= due_at - ROUTINE_DEFERRAL_NOTICE_MS",
     "or not _number(since) <= due_at"),
    ("a routine switched off as enabled 0", 'routine["enabled"] = False\n            routine["updatedAt"] = _max(now,',
     'routine["enabled"] = 0\n            routine["updatedAt"] = _max(now,'),
    ("a run made with manual as a number", '"scheduledFor": scheduled_for, "manual": manual,',
     '"scheduledFor": scheduled_for, "manual": int(manual),'),
    ("a routine switched off by its computer not starting as enabled 0",
     'routine["enabled"] = False\n        routine["nextRunAt"] = None', 'routine["enabled"] = 0\n        routine["nextRunAt"] = None'),
    ("a started run's thread as 1", 'if thread:\n                run["thread"] = True', 'if thread:\n                run["thread"] = 1'),
    ("startup runs only before an interval's end, not at it", 'or now <= _number(cast(Row, routine["schedule"])["endsAt"])',
     'or now < _number(cast(Row, routine["schedule"])["endsAt"])'),
    ("switched off after one run alike, not two", 'earlier = self._outcomes(run["rid"], run)[: NO_START_RUNS_BEFORE_OFF - 1]',
     'earlier = self._outcomes(run["rid"], run)[: NO_START_RUNS_BEFORE_OFF - 2]'),
    ("no alert for a failure like the last", 'return [None] if _get(last, "error") == _get(run, "error") or "checkKey" in run else []',
     "return []"),
)  # fmt: skip


def _batch(node: str, first: int, out: Path) -> dict[str, Any]:
    """Seeded states from `first` (BATCH of them), or the TARGETED ones for a negative `first`."""
    request = {
        "seed": SEED,
        "first": max(first, 0),
        "count": BATCH,
        "zones": ZONES,
        "identity": True,
        "targeted": first < 0,
    }
    with out.open("w", encoding="utf-8") as sink:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request), stdout=sink, stderr=subprocess.PIPE, text=True, cwd=DRIVER.parent, timeout=1_200,
            check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], js_json_loads(out.read_text("utf-8")))


@pytest.fixture(scope="module")
def batches() -> Iterator[list[Path]]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-tick-parity-") as folder:
        paths = [Path(folder) / f"batch-{first}.json" for first in range(0, STATES, BATCH)]
        with ThreadPoolExecutor(WORKERS) as pool:
            list(pool.map(lambda path: _batch(node, int(path.stem.split("-")[1]), path), paths))
            _batch(node, -1, Path(folder) / "targeted.json")
        yield paths


def _shows(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    batch = cast(dict[str, Any], js_json_loads(path.read_text("utf-8")))
    return batch, cast(list[dict[str, Any]], batch.pop("shows"))


def _result(show: dict[str, Any]) -> str:
    try:
        differs, skipped = shadow.compare_tick(show)
    except shadow.MalformedShadow as error:
        return f"malformed: {error}"
    except Exception as error:
        return f"raised {type(error).__name__}: {error}"
    return f"skipped:{skipped}" if skipped else ("ok" if not differs else ",".join(differs))


def _targeted(batches: list[Path]) -> Path:
    return batches[0].with_name("targeted.json")


def test_the_port_agrees_with_every_decision_the_server_shows(batches: list[Path]) -> None:
    results: Counter[str] = Counter()
    seen: Counter[str] = Counter()
    states = identical = moving = shown_skipped = 0
    different: list[int] = []
    targeted, targeted_shows = _shows(_targeted(batches))
    assert targeted["identical"] == targeted["states"] >= 19, targeted
    assert {_result(show) for show in targeted_shows} == {"ok"}
    for path in batches:
        batch, shows = _shows(path)
        states += batch["states"]
        identical += batch["identical"]
        moving += batch["moving"]
        different += batch["different"]
        shown_skipped += len(batch["skipped"])
        for show in shows:
            results[_result(show)] += 1
        seen.update(coverage(shows))
    print(f"\ntick parity: {states} states, {sum(results.values())} decisions shown: {dict(results)}")
    print(f"not shown (counted skipped by the server): {shown_skipped}; identical with the shadow off: {identical}")
    print(f"targeted: {targeted['states']} states, {len(targeted_shows)} decisions, all compared alike")
    print("coverage:", dict(sorted(seen.items())))
    assert states == STATES
    assert not different, f"states that ran otherwise with the shadow on: {different[:20]}"
    assert identical == states and moving >= STATES // 10
    compared = results["ok"]
    assert set(results) <= {"ok", "skipped:detached", "skipped:clock", "skipped:thrown"}, results
    assert compared >= 20_000, results
    skipped = sum(count for result, count in results.items() if result.startswith("skipped:"))
    assert skipped < compared / 100, results
    for fn in ("tick", "recover", "startup"):
        assert seen[f"fn:{fn}"] >= 1_000, fn
    for kind in ("once", "daily", "interval", "cron", "limit_reset"):
        assert seen[f"advanced:{kind}"] >= 100 and seen[f"new by schedule:{kind}"] >= 50, kind
        # A one-time run (once, or the next reset only) never overlaps: it is never skipped behind another.
        skipped_behind = seen[f"skipped behind a run:{kind}"]
        assert (skipped_behind == 0) if kind == "once" else (skipped_behind >= 20), kind
    for kind in ("once", "daily", "interval", "cron"):
        assert seen[f"missed:offline:{kind}"] >= 50, kind
    assert seen["late past 12 h, queued:limit_reset"] >= 20  # a reset is never missed
    for kind in ("daily", "interval", "cron"):
        assert seen[f"missed:skipped:{kind}"] >= 5, kind  # the receipt once per wait
    for why in ("stop", "cancel", "turn", "goal", "fail"):
        assert seen[f"pause:{why}"] >= 50, why
    for call in (
        "check",
        "deferred",
        "cut",
        "paused",
        "join",
        "task",
        "goalTask",
        "resolve",
        "handedOff",
        "pending",
        "limitReset",
        "settled",
    ):
        assert seen[f"call:{call}"] >= 20, call
    for hold in ("running", "capped", "backoff", "None"):
        assert seen[f"check hold:{hold}"] >= 5, hold
    for found in ("stopped at its limit", "superseded wait", "deferred", "requeued after a restart", "failed by a restart",
                  "waits on a hand-off", "queued behind an active run", "interval run moved to its latest occurrence",
                  "retimed:limit_reset", "switched off:once", "switched off:interval", "near MAX_RUNS", "clock moved",
                  "new:queued:startup", "a run waits"):  # fmt: skip
        assert seen[found] >= 20, found
    assert seen["evicted"] >= 5
    for kind in ("daily", "interval", "cron"):
        assert seen[f"caught up 11-12 h:{kind}"] >= 5, kind
    for alert in ("off", "None"):
        assert seen[f"alert:{alert}"] >= 20, alert
    assert seen["switched off by its computer not starting"] >= 20


def _mutant(old: str, new: str) -> types.ModuleType:
    """A copy of the port with `old` (found exactly once) replaced by `new`."""
    source = SCHEDULER.read_text("utf-8")
    assert source.count(old) == 1, old
    name = "clinicle_app.routines._scheduler_mutant"
    module = types.ModuleType(name)
    module.__package__ = "clinicle_app.routines"
    module.__file__ = str(SCHEDULER)
    sys.modules[name] = module
    try:
        exec(compile(source.replace(old, new), str(SCHEDULER), "exec"), module.__dict__)  # noqa: S102
    finally:
        del sys.modules[name]
    return module


def test_each_deliberate_bug_is_caught(batches: list[Path], monkeypatch: pytest.MonkeyPatch) -> None:
    corpus: list[dict[str, Any]] = _shows(_targeted(batches))[1]
    for path in batches[: len(batches) // 2]:
        corpus += [show for show in _shows(path)[1] if len(show["input"]["segments"][0]["runs"]["rows"]) <= MUTANT_RUNS]
    caught: dict[str, int] = {}
    for name, old, new in BUGS:
        monkeypatch.setattr(shadow, "scheduler", _mutant(old, new))
        caught[name] = sum(1 for show in corpus if _result(show) not in ("ok", "skipped:detached", "skipped:clock"))
        monkeypatch.setattr(shadow, "scheduler", scheduler_module)
    assert sum(_result(show) == "ok" for show in corpus[:2_000]) >= 1_900  # the port itself, put back
    print(f"\ndeliberate bugs over {len(corpus)} decisions:", caught)
    assert all(count > 0 for count in caught.values()), caught


def _tampered(
    shows: list[dict[str, Any]],
    table: str,
    found: Callable[[dict[str, Any]], bool],
    field: str,
    value: Callable[[Any], Any],
) -> dict[str, Any] | None:
    """The first show the port agrees with in which the server showed, after a segment, a row of `table` for which
    `found` holds; with that row's `field` set to `value` of it."""
    for show in shows:
        for segment, done in enumerate(show["output"]["segments"]):
            for index, row in enumerate(done[table]["rows"]):
                if found(row) and _result(show) == "ok":
                    changed = copy.deepcopy(show)
                    changed["output"]["segments"][segment][table]["rows"][index][field] = value(row[field])
                    return changed
    return None


def test_a_value_of_another_type_than_the_servers_differs(batches: list[Path]) -> None:
    shows = _shows(batches[0])[1] + _shows(batches[1])[1]
    cases: list[tuple[str, Callable[[dict[str, Any]], bool], str, Callable[[Any], Any]]] = [
        ("routines", lambda row: row.get("enabled") is False, "enabled", lambda _value: 0),
        ("runs", lambda row: row.get("manual") is True, "manual", lambda _value: 1),
        ("runs", lambda row: row.get("manual") is False and row["status"] == "queued", "manual", lambda _value: 0),
        ("runs", lambda row: row.get("thread") is True and row["status"] == "running", "thread", lambda _value: 1),
        ("routines", lambda row: row.get("skippedRuns") == 1, "skippedRuns", lambda _value: True),
        ("routines", lambda row: row.get("resultsThread") == 1, "resultsThread", lambda _value: True),
    ]
    for table, found, field, value in cases:
        changed = _tampered(shows, table, found, field, value)
        assert changed is not None, field
        assert _result(changed) == table, (table, field)
    same = _tampered(shows, "routines", lambda row: isinstance(row.get("nextRunAt"), int), "nextRunAt", float)
    assert same is not None and _result(same) == "ok"  # JavaScript has one number: 5 and 5.0 are the same
