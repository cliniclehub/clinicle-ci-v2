"""Prompt assembly and prompt-split receipts as the Node server computes them (Slice 10a, items 1 and the receipts).

prompt_driver.ts runs buildSystemPrompt, heavyPrompt, every pure producer of system-prompt.ts, the prompt-split
functions, and sequences of turns over the receipt files on prompt_corpus.py's seeded cases. The golden keeps a digest
of each result, grouped by function, and the receipt sequences in full: file names, modes and bytes. A port gives each
the same inputs and compares. The test with a real launch is test_turn_prompt_golden.py.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path
from typing import Any, Final, cast

import pytest

from ..crosslang.prompt_corpus import corpus
from .conftest import Golden
from .launcher import REPO, driver_env

DRIVER: Final = Path(__file__).parents[1] / "crosslang" / "prompt_driver.ts"
SEED: Final = 10


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=True, sort_keys=True).encode()).hexdigest()[:16]


@pytest.fixture(scope="module")
def ran(node: str, tmp_path_factory: pytest.TempPathFactory) -> tuple[dict[str, Any], dict[str, Any]]:
    request = corpus(SEED)
    env = driver_env(node, tmp_path_factory.mktemp("prompt-data"))
    done = subprocess.run(
        [node, "--experimental-strip-types", str(DRIVER)],
        cwd=REPO,
        env=env,
        input=json.dumps(request),
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr[-3_000:]
    return request, cast(dict[str, Any], json.loads(done.stdout))


def test_prompt_functions(ran: tuple[dict[str, Any], dict[str, Any]], golden: Golden) -> None:
    request, out = ran
    by_function: dict[str, list[str]] = {}
    for call, result in zip(request["calls"], out["calls"], strict=True):
        by_function.setdefault(call["fn"], []).append(digest(result))
    built = [r for call, r in zip(request["calls"], out["calls"], strict=True) if call["fn"] == "buildSystemPrompt"]
    heavy = [r for call, r in zip(request["calls"], out["calls"], strict=True) if call["fn"] == "heavyPrompt"]
    # The corpus reaches both answers and both halves.
    assert set(heavy) == {True, False}
    assert any(r["volatile"] for r in built) and any(not r["volatile"] for r in built)
    assert all(r["text"] == "".join(s["text"] for s in r["sections"]) for r in built)
    golden("prompt-core/functions", {"seed": SEED, "results": by_function})


def test_prompt_split_receipts(ran: tuple[dict[str, Any], dict[str, Any]], golden: Golden) -> None:
    sessions = ran[1]["sessions"]
    files = [file for steps in sessions for step in steps for file in step["files"]]
    if os.name == "posix":
        planted = {step["op"] for step in ran[0]["sessions"][-1]["steps"]}
        assert "plant" in planted and {file["mode"] for file in files} == {"600"}
    # The whole of a few sequences, readable; a digest of every one.
    golden(
        "prompt-core/receipts",
        {
            "seed": SEED,
            "full": [*sessions[:3], sessions[-1]],
            "all": [digest(steps) for steps in sessions],
        },
    )
