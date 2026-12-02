"""Slice 3d-1's end-to-end check: the server's own routine schedule and due functions, shadowed by the real Python app
over its socket, under many time zones.

schedule_shadow_driver.ts starts the app through the server's python-app module, installs the server's own shadow
client for `schedule` and `due` over its sidecar, and runs a sample of the schedule parity corpus (once, daily, interval
and limit-reset schedules across 52 zones and the daylight-saving changes of 2024-2030; schedule inputs valid and not;
due projections), batch by batch with TZ set, waiting for each comparison. Every comparison must agree, and an input the
app cannot know (a zone outside Node's rules) is counted skipped.

Then a sample of the cron parity corpus (Slice 3d-2): cron schedules through cleanSchedule and nextOccurrence, and the
server's normalizeCronSchedule and nextCronRuns wrappers, in 52 zones around their daylight-saving changes, valid and
not. They are compared off the app's event loop; none may differ, and none of their text may reach the log.

Then TZ values under which Date and Intl part (PARTED): the app must skip each of their local-time questions, never
differ. Last, cron cases under a TZ Intl does not resolve (UNRESOLVED_TZ: its zone is undefined, which JSON cannot
carry): a cron call shows no local time, so they are compared all the same, and none may differ.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Final, cast

import pytest

from ..crosslang.cron_corpus import request as cron_request
from ..crosslang.schedule_corpus import request as corpus_request
from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

DRIVER = Path(__file__).with_name("schedule_shadow_driver.ts")
SHADOWED = {"next", "latest", "clean", "nextDue", "wakeHold", "schedulerDue"}
SAMPLE = 3_000
# TZ values whose Date is not in the zone Intl names, and the corpus zone whose questions each is asked: ICU takes an id
# only it knows (PST, JST, IST) as Intl's zone but leaves Date in UTC; "" and Factory give Etc/Unknown, and GMT+5 an
# offset Intl names "+05:00" (POSIX's sign: Date is at UTC-5).
PARTED: Final = {"PST": "America/Los_Angeles", "JST": "Asia/Tokyo", "IST": "Asia/Kolkata", "GMT+5": "UTC",
                 "Factory": "UTC", "": "UTC"}  # fmt: skip
PARTED_CASES: Final = 40
CRON_SAMPLE: Final = 1_500
# A TZ Intl does not resolve (it resolves names in any case only for an explicit timeZone): Date keeps no daylight
# saving, and Intl names no zone.
UNRESOLVED_TZ: Final = "america/new_york"
UNRESOLVED_CASES: Final = 80


def _sample(batches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    every = [(batch["tz"], case) for batch in batches for case in batch["cases"] if case[0] in SHADOWED]
    step = max(1, len(every) // SAMPLE)
    picked: dict[str, list[Any]] = {}
    for tz, case in every[::step]:
        picked.setdefault(tz, []).append(case)
    return [{"tz": tz, "cases": cases} for tz, cases in picked.items()]


def _parted(batches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    local: dict[str, list[Any]] = {}
    for batch in batches:
        local.setdefault(batch["tz"], batch["cases"])  # a zone's first batch is its local-time questions
    return [{"tz": tz, "cases": [case for case in local[zone] if case[0] in ("next", "latest")][:PARTED_CASES]}
            for tz, zone in PARTED.items()]  # fmt: skip


def _cron_sample(batches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Every so many cron cases, without the 1,000-run previews (each is one comparison of seconds' work)."""
    every = [
        (batch["tz"], case)
        for batch in batches
        for case in batch["cases"]
        if not (case[0] == "runs" and case[3] == 1000)
    ]
    step = max(1, len(every) // CRON_SAMPLE)
    picked: dict[str, list[Any]] = {}
    for tz, case in every[::step]:
        picked.setdefault(tz, []).append(case)
    return [{"tz": tz, "cases": cases} for tz, cases in picked.items()]


def _unresolved(batches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The New York cron cases of cron schedules, asked under UNRESOLVED_TZ, without the 1,000-run previews."""
    cases = [
        case
        for batch in batches
        if batch["tz"] == "America/New_York"
        for case in batch["cases"]
        if isinstance(case[1], dict) and case[1].get("type") == "cron" and not (case[0] == "runs" and case[3] == 1000)
    ]
    return [{"tz": UNRESOLVED_TZ, "cases": cases[:UNRESOLVED_CASES]}]


def test_the_app_agrees_with_every_schedule_and_due_date_the_server_computes(node: str) -> None:
    corpus = cast(list[dict[str, Any]], corpus_request()["batches"])
    sampled, parted = _sample(corpus), _parted(corpus)
    cron_batches = cast(list[dict[str, Any]], cron_request()["batches"])
    cron, unresolved = _cron_sample(cron_batches), _unresolved(cron_batches)
    with tempfile.TemporaryDirectory(prefix="omb-sd-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "batches": sampled + parted + cron + unresolved}, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=900, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    answer = cast(dict[str, Any], json.loads(result.stdout))
    for library in ("schedule", "due"):
        server, app = answer["counts"][library], answer["appCounts"][library]
        assert server["differed"] == 0 and server["failed"] == 0 and server["dropped"] == 0, (library, server)
        assert app == {"compared": server["compared"], "differed": 0}, (library, app, server)
    assert answer["counts"]["schedule"]["compared"] >= 1_500 and answer["counts"]["due"]["compared"] >= 300, answer[
        "counts"
    ]
    assert len(sampled) >= 20, "many zones"
    # Under a parted TZ each question Node answered (rather than threw) was shown, and the app skipped it.
    answers = cast(list[str | None], answer["answers"])
    start = sum(len(batch["cases"]) for batch in sampled)
    for index, batch in enumerate(parted, start=len(sampled)):
        before, after = answer["batchCounts"][index - 1]["schedule"], answer["batchCounts"][index]["schedule"]
        shown = [one for one in answers[start : start + len(batch["cases"])] if not (one or "").startswith("threw")]
        start += len(batch["cases"])
        moved = {key: after[key] - before[key] for key in after}
        assert moved["compared"] == 0 and moved["skipped"] == len(shown) >= PARTED_CASES // 2, (batch["tz"], moved)
    log = "\n".join(answer["logs"])
    assert "differed" not in log, log[-2000:]
    # The cron cases came next: what they moved, and that none of their text was logged.
    cron_end = len(sampled) + len(parted) + len(cron) - 1
    before, after = (
        answer["batchCounts"][len(sampled) + len(parted) - 1]["schedule"],
        answer["batchCounts"][cron_end]["schedule"],
    )
    moved = {key: after[key] - before[key] for key in after}
    # A cleanSchedule and its loadSchedule arrive together; the app has a slot for each (CRON_AT_ONCE).
    assert moved["compared"] >= 500 and moved["differed"] == moved["failed"] == moved["dropped"] == 0, moved
    assert moved["skipped"] < moved["compared"] / 10, moved
    # Under a TZ Intl does not resolve, the cron calls were compared too, none skipped for it.
    assert answer["zones"][-1] is None and len(unresolved[0]["cases"]) == UNRESOLVED_CASES, answer["zones"][-1]
    before, after = after, answer["counts"]["schedule"]
    moved = {key: after[key] - before[key] for key in after}
    assert moved["compared"] >= UNRESOLVED_CASES and moved["differed"] == 0 and moved["failed"] == 0, moved
    assert moved["dropped"] == 0 and moved["skipped"] < moved["compared"] / 10, moved
    shown = [case[1].get("expression") for batch in cron for case in batch["cases"] if isinstance(case[1], dict)]
    texts = {text for text in shown if isinstance(text, str) and len(text) > 8}
    assert len(texts) > 200 and not [text for text in texts if text in log], "no cron expression is logged"
