"""Slice 2c's black-box contract: the trace list and one trace answer the same, byte for byte, whichever runtime serves
them.

Each test starts the real Node server twice from the same seeded data folder: answering itself (TS mode), and
forwarding the `traces` route group to the Python app (Python mode), which reads the ledger and the span files and asks
the server's host socket which threads the reader may read, for the recorder's live turns, and for each root's title.
The titles come from conversations seeded as legacy message files, which the server imports on first read in either
mode. Status, the headers a client reads and the body bytes must be identical, and match the golden from TS mode.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import pytest

from ..crosslang.test_traces_parity import AUGUST, MESSAGES, SEPTEMBER, SPANS, T0, _line
from .conftest import Golden
from .launcher import launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, _exchange, _forwarded_count, _wait_for_python
from .test_usage_contract import _masked

pytestmark = pytest.mark.contract

SEPT = "from=2026-09-01&to=2026-09-30"
FIXED: list[str] = [
    f"/api/usage/traces?{SEPT}",
    f"/api/usage/traces?{SEPT}&offset=1&limit=3",
    f"/api/usage/traces?{SEPT}&offset=1000",
    f"/api/usage/traces?{SEPT}&limit=100",
    "/api/usage/traces?from=2026-08-01&to=2026-08-31",
    f"/api/usage/traces?{SEPT}&offset=1.5",
    f"/api/usage/traces?{SEPT}&offset=-1",
    f"/api/usage/traces?{SEPT}&offset=10000001",
    f"/api/usage/traces?{SEPT}&limit=0",
    f"/api/usage/traces?{SEPT}&limit=101",
    f"/api/usage/traces?{SEPT}&limit=%EF%BC%91",
    "/api/usage/traces?from=2026-02-31",
    f"/api/usage/traces/t-1~u-1?at={T0}",
    f"/api/usage/traces/t-2~u-2?at={T0}",
    f"/api/usage/traces/t-1%7Eu-1?at={T0}",
    f"/api/usage/traces/t-9~u-9?at={T0 + 700000}",
    f"/api/usage/traces/t-6~l-1?at={T0 + 200000}",
    "/api/usage/traces?from=2026-07-01&to=2026-07-31",
    "/api/usage/traces/42~o-1?at=1783850340000",
    f"/api/usage/traces/t-1~u-1?at={T0}&at=1",
    "/api/usage/traces/t-1~u-1?at=123",
    "/api/usage/traces/t-1~u-1?at=abc",
    "/api/usage/traces/t-1~u-1?at=123456789012345",
    "/api/usage/traces/t-1~u-1",
    "/api/usage/traces/nobody~nothing?at=1789034400000",
    "/api/usage/traces/%E0%A4%A",
    "/api/usage/traces/%25E0%25A4%25A",
    f"/api/usage/traces/t-8~u-8?at={T0 + 600000}",
    f"/api/usage/traces/t-17~u-17?at={T0 + 1000000}",
]
# The default range runs to now: compared between the runtimes with `to` masked, not recorded.
NOW: list[str] = ["/api/usage/traces"]
NOT_FORWARDED: list[tuple[str, str, dict[str, str]]] = [
    ("POST", "/api/usage/traces", {"content-type": "application/json"}),
    ("HEAD", f"/api/usage/traces?{SEPT}", {}),
    ("GET", "/api/usage/traces/", {}),
    ("GET", "/api/usage/traces/a/b", {}),
    ("GET", "/api/usage/traces/" + "x" * 601, {}),
    ("GET", f"/api/usage/traces?{SEPT}", {"x-forwarded-for": "203.0.113.9"}),
    ("GET", f"/api/usage/traces/t-1~u-1?at={T0}", {"authorization": "Bearer omb_sess_not-a-session"}),
]
STEPS: list[tuple[str, str, dict[str, str]]] = [("GET", path, {}) for path in FIXED + NOW] + NOT_FORWARDED


# Rows whose thread id is not a string: the server's message store cannot read such a conversation for a title, so a
# list or trace showing one fails (500) in TS mode. Kept to July, so the other answers stay whole.
ODD = [one for one in SEPTEMBER if not isinstance(one.get("threadId"), str)]
JULY = [
    {
        **one,
        "at": "2026-07-12T10:00:00.000Z",
        "startedAt": "2026-07-12T09:59:00.000Z",
        "endedAt": "2026-07-12T10:00:00.000Z",
    }
    for one in ODD
]


def _seed(data_dir: Path) -> None:
    usage = data_dir / "usage"
    (usage / "spans").mkdir(parents=True, exist_ok=True)
    (usage / "2026-09.jsonl").write_bytes(b"".join(_line(one) for one in SEPTEMBER if one not in ODD))
    (usage / "2026-07.jsonl").write_bytes(b"".join(_line(one) for one in JULY))
    (usage / "2026-08.jsonl").write_bytes(b"".join(_line(one) for one in AUGUST))
    lines = [one if isinstance(one, str) else json.dumps(one, ensure_ascii=False) for one in SPANS]
    (usage / "spans" / "2026-09-10.jsonl").write_text("\n".join(lines) + "\n", "utf-8")
    (usage / "spans" / "2026-09-11.jsonl").mkdir()
    # Conversations the server has never loaded: it imports each legacy file when a title first reads it.
    for thread, messages in MESSAGES.items():
        (data_dir / f"messages-{thread}.json").write_text(json.dumps(messages), "utf-8")


Run = tuple[list[dict[str, object]], dict[str, int] | None, tuple[int, int]]


def _run(node: str, *, python: bool, python_bin: str | None = None) -> Run:
    env: dict[str, str] = {}
    if python:
        env = {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": "traces",
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    server = launch(node, env, seed=_seed)
    try:
        if python and python_bin is None:
            _wait_for_python(server)
        with server.client() as client:
            begun = time.time_ns() // 1_000_000
            exchanges = [_exchange(client.request(method, path, headers=headers)) for method, path, headers in STEPS]
            ended = time.time_ns() // 1_000_000
            served = client.get("/api/python/health").json()["served"] if python and python_bin is None else None
        return exchanges, served, (begun, ended)
    finally:
        server.stop()
        server.remove()


def _comparable(exchanges: list[dict[str, object]], window: tuple[int, int]) -> list[dict[str, object]]:
    return [
        _masked(exchange, window) if STEPS[index][1] in NOW else exchange for index, exchange in enumerate(exchanges)
    ]


def test_every_trace_answers_alike_in_both_runtimes(node: str, golden: Golden, normalizer: Normalizer) -> None:
    ts, _, ts_window = _run(node, python=False)
    py, served, py_window = _run(node, python=True)
    left, right = _comparable(ts, ts_window), _comparable(py, py_window)
    for index, (one, other) in enumerate(zip(left, right, strict=True)):
        assert other == one, f"step {index} ({STEPS[index][0]} {STEPS[index][1]}) answered differently in Python mode"
    assert served is not None and _forwarded_count(served) == len(FIXED) + len(NOW), served
    statuses = {STEPS[index][1]: exchange["status"] for index, exchange in reversed(list(enumerate(ts)))}
    assert statuses[f"/api/usage/traces?{SEPT}"] == 200 and statuses["/api/usage/traces/%25E0%25A4%25A"] == 500
    assert (
        statuses["/api/usage/traces/%E0%A4%A"] == 400
        and statuses["/api/usage/traces/nobody~nothing?at=1789034400000"] == 404
        and statuses["/api/usage/traces?from=2026-07-01&to=2026-07-31"] == 500
    )
    listed = json.loads(str(ts[0]["body"]))
    assert "Launch the new pricing page" in [root["title"] for root in listed["roots"]], "a title came from a message"
    golden("traces", normalizer.value(ts[: len(FIXED)]))


def test_node_answers_as_before_while_the_python_app_is_down(node: str) -> None:
    ts, _, ts_window = _run(node, python=False)
    down, _, down_window = _run(node, python=True, python_bin="/nonexistent/python3")
    assert _comparable(down, down_window) == _comparable(ts, ts_window)
