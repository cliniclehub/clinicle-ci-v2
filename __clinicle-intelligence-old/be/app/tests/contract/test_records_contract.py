"""Slice 2a's black-box contract: the decision log and admin activity reports answer the same, byte for byte, whichever
runtime serves them.

Each test starts the real Node server twice from the same seeded logs: answering itself (TS mode), and forwarding the
`records` route group to the Python app (Python mode), which reads the logs and asks the server's host socket what
the reader may see and to scrub held secrets. Status, the headers a client reads, and the body bytes must be identical,
and match the golden recorded from TS mode. A CSV download is recorded by the server's always-on audit in both modes.
"""

from __future__ import annotations

import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import cast

import httpx
import pytest

from ..crosslang.test_records_parity import ADMIN, DECISIONS
from .conftest import Golden
from .launcher import REPO, TsServer, launch
from .normalize import Normalizer

pytestmark = pytest.mark.contract

APP_DIR = REPO / "be" / "app"
COMPARED_HEADERS = (
    "content-type", "content-length", "transfer-encoding", "content-disposition", "cache-control",
    "x-content-type-options",
)  # fmt: skip
RANGE = "from=2026-08-01&to=2026-11-20"
FORWARDED: list[str] = [
    "/api/decisions",
    "/api/decisions?limit=2",
    "/api/decisions?limit=1e1",
    "/api/decisions?limit=0",
    "/api/decisions?limit=abc",
    "/api/decisions?limit=",
    "/api/decisions?limit=2.5",
    f"/api/decisions.csv?{RANGE}",
    "/api/decisions.csv?from=2026-02-31",
    "/api/decisions.csv?from=2026-11-20&to=2026-11-01",
    f"/api/admin-activity?{RANGE}",
    f"/api/admin-activity?{RANGE}&what=bot",
    f"/api/admin-activity?{RANGE}&what=approvals",
    f"/api/admin-activity?{RANGE}&what=decisions",
    f"/api/admin-activity?{RANGE}&what=data",
    f"/api/admin-activity?{RANGE}&what=nope",
    f"/api/admin-activity?{RANGE}&limit=1",
    f"/api/admin-activity?{RANGE}&limit=0",
    f"/api/admin-activity?{RANGE}&limit=99999",
    "/api/admin-activity?from=bad",
    f"/api/admin-activity.csv?{RANGE}",
    f"/api/admin-activity.csv?{RANGE}&what=config",
    f"/api/admin-activity?{RANGE}&what=config&who=%20WORKER",
    f"/api/admin-activity?{RANGE}&what=bot&who=b%2Bo+b",
    # The seeded log holds a user decision whose actor is a bare string, so its `who` is undefined and a filter by
    # person throws in Node's handler: Python must fail the same way, not quietly answer.
    f"/api/admin-activity?{RANGE}&who=alice",
]
NOT_FORWARDED: list[tuple[str, str, dict[str, str]]] = [
    ("POST", "/api/decisions", {"content-type": "application/json"}),
    ("HEAD", f"/api/decisions.csv?{RANGE}", {}),
    ("GET", "/api/decisions", {"x-forwarded-for": "203.0.113.9"}),
    ("GET", f"/api/admin-activity?{RANGE}", {"authorization": "Bearer omb_sess_not-a-session"}),
    ("GET", "/api/decisions.csv", {"origin": "http://evil.example"}),
]


def _seed(data_dir: Path) -> None:
    for files in (DECISIONS, ADMIN):
        for name, rows in files.items():
            path = data_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n")


def _environment(*, python: bool, python_bin: str | None = None) -> dict[str, str]:
    if not python:
        return {}
    return {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": "records",
        "OMB_PYTHON_BIN": python_bin or sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }


def _wait_for_python(server: TsServer) -> None:
    deadline = time.monotonic() + 30
    with server.client() as client:
        while time.monotonic() < deadline:
            if client.get("/api/python/health").status_code == 200:
                return
            time.sleep(0.1)
    pytest.fail(f"the Python app did not start:\n{server.log_tail()}")


def _exchange(response: httpx.Response) -> dict[str, object]:
    return {
        "request": f"{response.request.method} {response.request.url.raw_path.decode()}",
        "status": response.status_code,
        "headers": {name: response.headers.get(name) for name in COMPARED_HEADERS},
        "body": response.content.decode("utf-8"),
    }


@dataclass
class Run:
    exchanges: list[dict[str, object]]
    audited: list[str]
    served: dict[str, int] | None


def _audit_rows(data_dir: Path, since_ms: int) -> list[str]:
    """The records exports the server's always-on audit wrote during the run."""
    rows: list[str] = []
    for path in sorted((data_dir / "admin-activity").glob("*.ndjson")):
        for line in path.read_text("utf-8").splitlines():
            row = json.loads(line) if line.startswith("{") else None
            if isinstance(row, dict) and row.get("action") == "records.export":
                at = row.get("at")
                if isinstance(at, str) and at >= time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(since_ms / 1000)):
                    rows.append(json.dumps(row.get("target"), sort_keys=True))
    return rows


def _run(
    node: str, steps: list[tuple[str, str, dict[str, str]]], *, python: bool, python_bin: str | None = None
) -> Run:
    server = launch(node, _environment(python=python, python_bin=python_bin), seed=_seed)
    started = time.time_ns() // 1_000_000 - 1_000
    try:
        if python and python_bin is None:
            _wait_for_python(server)
        with server.client() as client:
            exchanges = [_exchange(client.request(method, path, headers=headers)) for method, path, headers in steps]
            served = None
            if python and python_bin is None:
                served = client.get("/api/python/health").json()["served"]
        time.sleep(0.2)  # the audit's append is fire-and-forget
        return Run(exchanges, sorted(_audit_rows(server.data_dir, started)), served)
    finally:
        server.stop()
        server.remove()


STEPS: list[tuple[str, str, dict[str, str]]] = [("GET", path, {}) for path in FORWARDED] + NOT_FORWARDED


def _as_forwarded(exchange: dict[str, object]) -> dict[str, object]:
    """TS mode's answer as Python mode gives it: the same in every byte, but that a CSV the server pipes through from
    the app also says `x-content-type-options: nosniff`, which forward.ts adds to every reply it pipes (security review
    of the coexistence layer). TS mode's own CSV handlers send none."""
    headers = cast(dict[str, str | None], exchange["headers"])
    if not (headers.get("content-type") or "").startswith("text/csv"):
        return exchange
    assert headers.get("x-content-type-options") is None, headers
    return {**exchange, "headers": {**headers, "x-content-type-options": "nosniff"}}


def _forwarded_count(served: dict[str, int]) -> int:
    return sum(count for path, count in served.items() if path != "/api/python/health")


def test_every_report_answers_alike_in_both_runtimes(node: str, golden: Golden, normalizer: Normalizer) -> None:
    ts = _run(node, STEPS, python=False)
    py = _run(node, STEPS, python=True)
    for index, (left, right) in enumerate(zip(ts.exchanges, py.exchanges, strict=True)):
        assert right == _as_forwarded(left), f"step {index} ({STEPS[index][0]} {STEPS[index][1]}) answered differently"
    assert py.audited == ts.audited, "the always-on audit recorded the exports differently"
    assert len(ts.audited) == 3, "each CSV download (decisions, and activity twice) is audited once"
    assert py.served is not None and _forwarded_count(py.served) == len(FORWARDED), py.served
    golden("records-reports", normalizer.value(ts.exchanges))


def test_node_answers_as_before_while_the_python_app_is_down(node: str) -> None:
    steps: list[tuple[str, str, dict[str, str]]] = [("GET", path, {}) for path in FORWARDED[:12]]
    ts = _run(node, steps, python=False)
    down = _run(node, steps, python=True, python_bin="/nonexistent/python3")
    assert down.exchanges == ts.exchanges
