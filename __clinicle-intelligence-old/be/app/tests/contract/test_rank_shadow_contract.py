"""Slices 3c-2a and 3c-2b's end-to-end check: the Node server's own brief writer, Data Room search and answer retrieval,
shadowed by the real Python app over its socket.

rank_shadow_driver.ts starts the app through the server's python-app module with OMB_PYTHON_SHADOW=rank, writes a
teammate brief for each question over each synthetic library (both maskings), syncs a Data Room from a fake Drive of
the same files and searches it, and answers each question over each library with a scripted model (and, for some, a
scripted embedding ranker), one comparison at a time. The app must have compared every one and differed on none;
the brief whose question holds a held secret must be skipped, never sent; nothing logged may hold a question's text.
"""

from __future__ import annotations

import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from ..crosslang.router_corpus import BOTS, QUESTIONS
from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

DRIVER = Path(__file__).with_name("rank_shadow_driver.ts")
HELD = "hunter2-pass"


def _libraries() -> list[list[dict[str, Any]]]:
    """Each teammate's documents as one library, and two mixed libraries."""
    own = [
        [
            {"id": f"{bot_id}-{index}", "name": name, "passages": list(passages)}
            for index, (name, passages) in enumerate(documents)
        ]
        for bot_id, _, _, _, documents in BOTS
        if documents
    ]
    every = [document for library in own for document in library]
    # Passages longer than a brief quotes (600 UTF-16 units), so briefs are cut.
    handbook = [{
        "id": "handbook", "name": "Ward handbook.md",
        "passages": [
            f"Section {n}: patients fast for {n + 4} hours before surgery; visitors sign the book at reception. "
            + " ".join(
                f"On ward {n}, bay {bay}, dressings are changed every morning and pain is scored every hour "
                f"by nurse {bay}."
                for bay in range(1, 8)
            )
            for n in range(1, 7)
        ],
    }]  # fmt: skip
    return [*own, handbook, every + handbook, every[::2]]


def _cases() -> dict[str, Any]:
    rng = random.Random(3_2026_11_25)
    libraries = _libraries()
    briefs = [
        {"question": question, "documents": library, "hosted": hosted}
        for question in QUESTIONS
        for hosted in (True, False)
        for library in [libraries[-2], rng.choice(libraries)]
    ]
    handbook = next(library for library in libraries if library[0]["id"] == "handbook")
    briefs += [
        {"question": question, "documents": library, "hosted": hosted}
        for question in ("How many hours do patients fast before surgery?", "When are dressings changed?",
                         "Who scores pain every hour on the ward?")
        for hosted in (True, False)
        for library in (handbook, libraries[-2])
    ]  # fmt: skip
    held = {"question": f"Can I pay with the code {HELD}?", "documents": libraries[-1], "hosted": True}
    briefs.insert(len(briefs) // 2, held)
    files = [
        {"id": f"file-{index}", "name": document["name"], "text": "\n\n".join(document["passages"])}
        for index, document in enumerate(libraries[-2])
    ]
    searches = [
        {"query": question, "hosted": hosted, "limit": rng.choice([None, None, 1, 5, 0])}
        for question in QUESTIONS
        for hosted in (True, False)
    ]

    # More than 96 passages, so the ranking pool is cut and the cached flags decide what is ranked.
    def bay(n: int, at: int) -> str:
        return f"Ward {n}, bay {at}: nurses start at {at % 12 + 1}, and visitors sign the book at reception."

    wide = [{"id": f"wide-{n}", "name": f"Ward {n}.md", "passages": [bay(n, at) for at in range(30)]} for n in range(4)]
    answers = [
        {"question": question, "documents": library, "hosted": hosted, "rank": rank}
        for question in QUESTIONS
        for hosted, rank in ((True, "none"), (False, "flat"), (True, "cached"))
        for library in (rng.choice(libraries[:-1]),)
    ] + [
        {"question": question, "documents": wide, "hosted": hosted, "rank": "cached"}
        for question in (
            "When do nurses start in bay 7?",
            "Who signs the book at reception?",
            "Where do visitors sign?",
        )
        for hosted in (True, False)
    ]
    return {"briefs": briefs, "files": files, "searches": searches, "answers": answers}


def _run(node: str, cases: dict[str, Any]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-ks-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_SHADOW": "rank",
            "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "held": HELD, **cases}, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_the_app_agrees_with_every_brief_and_search_the_server_ranks(node: str) -> None:
    cases = _cases()
    answer = _run(node, cases)
    rankings = (
        len(cases["briefs"]) + len(cases["searches"]) + 1 + len(cases["answers"])
    )  # and the held Data Room search
    assert answer["shadowed"] == answer["alone"], "the shadow changes no brief, hit or answer"
    assert answer["counts"]["rank"] == {"compared": rankings - 2, "differed": 0}, answer["counts"]
    server = answer["serverCounts"]["rank"]
    assert server == {"compared": rankings - 2, "differed": 0, "dropped": 0, "failed": 0, "skipped": 2}, server
    shadowed = answer["shadowed"]
    quoted = sum(1 for brief in shadowed["briefs"] if brief)
    found = sum(1 for hits in shadowed["hits"] if hits)
    assert quoted >= len(cases["briefs"]) // 4 and found >= len(cases["searches"]) // 4, (quoted, found)
    assert sum(1 for brief in shadowed["briefs"] if "\u2026" in brief) >= 6, "briefs cut a long passage at 600"
    answered = [json.loads(one) for one in shadowed["answers"] if one != "InvalidKnowledgeReply"]
    assert len(answered) >= len(cases["answers"]) // 2 and all("parts" in one for one in answered), (
        "answers compared whole"
    )
    log = "\n".join(answer["logs"])
    assert "python-app: shadowing rank (demo and synthetic data only)" in log
    assert "shadow rank differed" not in log
    assert HELD not in log and "visitors sign the book" not in log and QUESTIONS[0] not in log, "no content is logged"
