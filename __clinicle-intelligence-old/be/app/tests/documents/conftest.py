"""Helpers for the documents tests: a job folder is made and worked the way the service does it (worker.py)."""

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.documents import worker

LIMITS = {
    "timeoutMs": 120_000,
    "convertTimeoutMs": 120_000,
    "maxFileBytes": 52_428_800,
    "queueMs": 30_000,
    "maxProblems": 40,
    "paramChars": 200,
}
DESIGN_LIMITS = {
    **LIMITS,
    "slideTimeoutMs": 20_000,
    "deckLayoutTimeoutMs": 120_000,
    "maxSlides": 20,
    "maxSlideChars": 15_000,
    "maxDeckChars": 200_000,
    "reviewImages": 4,
    "reviewImageMaxBytes": 1_572_864,
    "boxOverlapPx": 8,
    "coverage": {"wordsNeeded": 0.5, "wordsWithNumbers": 1 / 3, "minWord": 3},
}


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    for item in items:
        if Path(str(item.fspath)).is_relative_to(Path(__file__).parent):
            item.add_marker(pytest.mark.documents)


@dataclass
class Done:
    report: dict[str, Any]
    out: Path


@pytest.fixture
def job(tmp_path: Path):
    """`job(command, request)`: work one job in the test's folder (which holds the template, images and assets the test
    wrote there) the way the service does, and return its report and its `out` folder."""

    def run(command: str, request: dict[str, Any]) -> Done:
        (tmp_path / "job.json").write_text(
            json.dumps({"command": command, **request}, ensure_ascii=False), encoding="utf-8"
        )
        worker.run(tmp_path)
        return Done(json.loads((tmp_path / "report.json").read_text(encoding="utf-8")), tmp_path / "out")

    return run


def render(job: Any, kind: str, spec: dict[str, Any], **request: Any) -> Done:
    return job("render", {"kind": kind, "spec": spec, "limits": LIMITS, **request})


def design(job: Any, deck: dict[str, Any], **request: Any) -> Done:
    return job("design", {"deck": deck, "limits": DESIGN_LIMITS, **request})


def texts(report: dict[str, Any]) -> list[str]:
    return [p["text"] for p in report["problems"]]
