"""Slice 5 step b's end-to-end check: the agent platform's own analytics ask, shadowed (`analytics`) by the real Python
app over its socket.

analytics_shadow_driver.ts starts the app through the server's python-app module with OMB_PYTHON_SHADOW=analytics and
asks each question through the semantic layer's graph (semantic.testkit.ts: a published bot over an approved catalog
of a synthetic messages view in an in-memory DuckDB, which stands in for SQL Server), with ollama.ts's own model over a
scripted reply where the planner asks one (a reply that is not JSON first, so the retry turn is compared too). Every
planning, compiled plan and answer the graph made is shown to the app, which must compare all of them and differ on
none; a question a held value could be rebuilt from (folded: upper-cased) must be skipped, never sent; the answers
must be the same with the shadow off; nothing logged may hold a question's text or a held value.

No server end-to-end test covers the analytics ask route (spec problem 8): this reaches the platform's ask (the graph,
the catalog and the SQL connector code, the guard, the shadow client and the app), not the HTTP route in front of it.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

DRIVER = Path(__file__).with_name("analytics_shadow_driver.ts")
HELD = ("sms blast-7",)
QUESTIONS = [
    "attempts on 2026-01-01", "How many attempts yesterday?", "cost by channel", "delivery rate on 2026-01-02",
    "messages per day",
    "top channel by cost", "lowest 2 channels by attempts", "average cost last week", "cost on 2026-01-05",
    "delivery rate on 2026-01-05",
    "costly attempts on 2026-01-01", "sms attempts this month", "email cost in 2025", "delivery rate by channel",
    "attempts since 2026-01-02",
    "attempts between 2026-01-01 and 2026-01-02", "كم عدد المحاولات اليوم", "التكلفة حسب القناة",
    "نسبة التسليم في 2026-01-02", "الرسائل يومياً",
    "how many pigeons arrived", "banana cost", "delete all messages", "Please remove the email attempts", "attempts",
    "attempts last quarter",
    "weekly cost", "monthly attempts this year", "cost per week last month", "messages fiscal year",
    "attempts until 2026-01-02",
    "attempts today and yesterday", "text attempts by channel", "Messages via emial", "average cost by channel",
    "spend this year",
    "attempts in the last 3 days", "top 3 days by attempts", "which channel had the most messages", "cost ytd",
]  # fmt: skip
# DuckDB returns rows that tie in its own order, run to run, so no question here groups rows into a tie.
FOLLOW_UPS = [
    ("cost by channel", "f1"),
    ("and yesterday?", "f1"),
    ("only sms", "f1"),
    ("attempts on 2026-01-01", "f2"),
    ("by channel", "f2"),
]
HELD_QUESTIONS = ["How many SMS BLAST-7 attempts?", "cost for Sms Blast-7 today"]


def _questions() -> list[dict[str, str]]:
    asked = [{"question": question, "conversation": f"q{at}"} for at, question in enumerate(QUESTIONS)]
    asked.extend({"question": question, "conversation": conversation} for question, conversation in FOLLOW_UPS)
    for at, question in enumerate(HELD_QUESTIONS):
        asked.insert(
            (at + 1) * len(asked) // (len(HELD_QUESTIONS) + 1), {"question": question, "conversation": f"h{at}"}
        )
    return asked


def _run(node: str, questions: list[dict[str, str]]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-an-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_SHADOW": "analytics",
            "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "held": list(HELD), "questions": questions}, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_the_app_agrees_with_every_analytics_answer_the_platform_gives(node: str) -> None:
    questions = _questions()
    found = _run(node, questions)
    assert found["shadowed"] == found["alone"], "the shadow changes no answer"
    answers = [json.loads(one) for one in found["shadowed"]]
    statuses = {answer.get("status") for answer in answers}
    assert {"answered", "clarify", "unsupported"} <= statuses, statuses
    assert sum(answer.get("status") == "answered" for answer in answers) >= 25
    assert any(answer.get("provenance", {}).get("planner") == "ollama" for answer in answers), "the model planned one"
    assert any("حسب" in answer.get("text", "") for answer in answers), "an answer in Arabic"
    client = found["clientCounts"]["analytics"]
    app = found["counts"]["analytics"]
    assert client["differed"] == 0 and client["dropped"] == 0 and client["failed"] == 0, client
    assert app == {"compared": client["compared"], "differed": 0}, (app, client)
    # Every planning, and the compiling and wording of every answered question, was compared.
    assert client["compared"] >= len(questions) + 2 * 25, client
    # The held questions' planning, and anything carrying their question, are skipped; nothing else is.
    assert client["skipped"] >= len(HELD_QUESTIONS), client
    log = "\n".join(found["logs"])
    assert "python-app: shadowing analytics (demo and synthetic data only)" in log
    assert "differed" not in log
    assert not any(value.lower() in log.lower() for value in HELD), "no held value is logged"
    assert not any(question in log for question in QUESTIONS), "no question is logged"
