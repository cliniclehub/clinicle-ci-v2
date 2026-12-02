"""core/jssort.py against V8's own Array.prototype.sort (jssort_driver.ts): the same order for comparators that
contradict themselves, at lengths that take every path of V8's TimSort (one run, binary insertion, merges, galloping),
and for the trace items' own comparator, under which two steps at the same time each claim to come first."""

from __future__ import annotations

import json
import random
import subprocess
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jssort import js_sort

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("jssort_driver.ts")
SIZES = [0, 1, 2, 3, 5, 8, 21, 31, 32, 33, 63, 64, 65, 100, 127, 128, 200, 257, 500, 1000, 2048]


def _cases() -> list[dict[str, Any]]:
    rng = random.Random(20261124)
    cases: list[dict[str, Any]] = []
    for size in SIZES:
        for _ in range(6):
            items = list(range(size))
            rng.shuffle(items)
            cases.append({"kind": "hash", "items": items, "a": rng.randrange(1, 97), "b": rng.randrange(1, 97),
                          "c": rng.randrange(0, 97)})  # fmt: skip
        # Long presorted stretches with noise: runs, merges and galloping.
        presorted = sorted(range(size), key=lambda item: (item // max(1, size // 4), rng.random() < 0.1, item))
        cases.append({"kind": "hash", "items": presorted, "a": 7, "b": 3, "c": 1})
        cases.append({"kind": "ties", "items": [rng.randrange(0, size + 1) for _ in range(size)], "width": 5})
        starts = [rng.choice([0, 0, 1, 1, 2, 3]) * 1000 + rng.randrange(0, 3) for _ in range(size)]
        trace = [
            {"startedAt": start, "kind": rng.choice(["step", "tool"]), "id": index}
            for index, start in enumerate(starts)
        ]
        cases.append({"kind": "trace", "items": trace})
        cases.append({"kind": "trace", "items": sorted(trace, key=lambda item: item["startedAt"])})
    return cases


def _python(case: dict[str, Any]) -> list[int]:
    if case["kind"] == "hash":
        a, b, c = case["a"], case["b"], case["c"]
        return js_sort(list(case["items"]), lambda x, y: float(((x * a + y * b + c) % 3) - 1))
    if case["kind"] == "ties":
        width = case["width"]
        return js_sort(list(case["items"]), lambda x, y: float(x // width - y // width))

    def order(x: dict[str, Any], y: dict[str, Any]) -> float:
        difference = float(x["startedAt"] - y["startedAt"])
        return difference or (-1.0 if x["kind"] == "step" else 1.0)

    return [item["id"] for item in js_sort(list(case["items"]), order)]


def test_sorts_as_v8_does_even_when_the_comparator_contradicts_itself() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    cases = _cases()
    result = subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
        input=json.dumps(cases), capture_output=True, text=True, timeout=300, check=False,
    )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    expected = cast(list[list[int]], json.loads(result.stdout))
    wrong = [index for index, case in enumerate(cases) if _python(case) != expected[index]]
    detail = [f"{cases[index]['kind']} n={len(cases[index]['items'])}" for index in wrong[:8]]
    assert not wrong, f"{len(wrong)} of {len(cases)} orders differ: {detail}"
    # The comparators really were contradictory: a stable sort by key would not give V8's order.
    hash_cases = [case for case in cases if case["kind"] == "hash" and len(case["items"]) > 64]
    assert any(sorted(case["items"]) != expected[cases.index(case)] for case in hash_cases)
