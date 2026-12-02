"""RoutineManager's run lifecycle as the Node server runs it (Slice 10a, item 5; Slice 10f ports it).

routine_lifecycle_driver.ts plays the sequences of routine_lifecycle_corpus.py: a turn started, completed, failed
(busy, usage limit, sign-in, rate limit, crash, stall, a stop, a refusal), waiting on a person or a hand-off, the
run limit, cancels, restarts. A golden per named sequence keeps, step by step, every stub call with its arguments,
every frame and the bytes of routines.json; the seeded sequences keep a digest each. Synthetic data only.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any, Final, cast

import pytest

from ..crosslang.routine_lifecycle_corpus import SCENARIOS, corpus
from .conftest import Golden
from .launcher import REPO, driver_env

DRIVER: Final = Path(__file__).parents[1] / "crosslang" / "routine_lifecycle_driver.ts"
SEED: Final = 10
SEEDED: Final = 300


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True).encode()).hexdigest()[:16]


@pytest.fixture(scope="module")
def played(node: str, tmp_path_factory: pytest.TempPathFactory) -> dict[str, list[dict[str, Any]]]:
    done = subprocess.run(
        [node, "--experimental-strip-types", str(DRIVER)],
        cwd=REPO,
        env=driver_env(node, tmp_path_factory.mktemp("routines")),
        input=json.dumps({"scenarios": corpus(SEED, SEEDED)}),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=150,
    )
    assert done.returncode == 0, done.stderr[-3_000:]
    return cast(dict[str, list[dict[str, Any]]], json.loads(done.stdout))


def compact(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The file only where it changed, each call on its own."""
    previous: object = None
    kept: list[dict[str, Any]] = []
    for record in records:
        entry = {"step": record["step"], "result": record["result"], "calls": record["calls"]}
        if record["file"] != previous:
            entry["file"] = previous = record["file"]
        kept.append(entry)
    return kept


@pytest.mark.parametrize("name", SCENARIOS)
def test_lifecycle(played: dict[str, list[dict[str, Any]]], golden: Golden, name: str) -> None:
    golden(f"routine-lifecycle/{name}", compact(played[name]))


def test_seeded_lifecycles(played: dict[str, list[dict[str, Any]]], golden: Golden) -> None:
    golden(
        "routine-lifecycle/seeded",
        {"seed": SEED, "digests": [digest(played[f"seeded-{n}"]) for n in range(SEEDED)]},
    )


def test_corpus_reaches_each_end(played: dict[str, list[dict[str, Any]]]) -> None:
    def last_run(name: str) -> dict[str, Any]:
        files = [record["file"] for record in played[name] if record["file"]]
        return cast(dict[str, Any], json.loads(files[-1])["runs"][0])

    def statuses(name: str) -> set[str]:
        """The run's states as its frames showed them (progress reaches the file only with the next save)."""
        return {
            call[1]["run"]["status"]
            for record in played[name]
            for call in record["calls"]
            if call[0] == "frame" and "run" in call[1]
        }

    assert last_run("completed")["status"] == "completed"
    assert "waiting" in statuses("waiting-approval-allowed")
    assert "waiting" in statuses("waiting-on-handoff")
    assert last_run("missing-bot")["status"] == "failed"
    assert last_run("restart-twice")["status"] == "failed"
    assert any(call[0] == "onRunCut" for record in played["restart-running"] for call in record["calls"])
    assert not any(
        isinstance(record["result"], str) and record["result"].startswith("threw")
        for records in played.values()
        for record in records
    )
    reached = {status for name in played for status in statuses(name)}
    assert reached >= {"queued", "running", "waiting", "completed", "failed", "cancelled"}
