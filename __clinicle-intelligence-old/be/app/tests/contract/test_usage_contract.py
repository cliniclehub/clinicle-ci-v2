"""Slice 2b's black-box contract: the usage report and its CSV answer the same, byte for byte, whichever runtime
serves them.

Each test starts the real Node server twice from the same seeded ledger: answering itself (TS mode), and forwarding
the `usage` route group to the Python app (Python mode), which reads the ledger and asks the server's host socket what
the reader may see and for the prices, the budget and the currency. Two setups: a plain server (no prices, no
budget), and one whose stand-in enterprise layer grants `billing` and `budgets` (a fixture layer, as the server's own
tests use; no licence is involved) with prices, a currency and a monthly budget configured. Status, the headers a
client reads and the body bytes must be identical, and the fixed-range answers match the golden recorded from TS mode.
"""

from __future__ import annotations

import calendar
import json
import re
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import cast

import pytest

from ..crosslang.test_usage_parity import PRICES, _row, _write_ledger
from .conftest import Golden
from .launcher import launch
from .normalize import Normalizer
from .test_records_contract import APP_DIR, _as_forwarded, _audit_rows, _exchange, _forwarded_count, _wait_for_python

pytestmark = pytest.mark.contract

RANGE = "from=2026-08-01&to=2026-10-31"
GROUPINGS = ("model", "user", "day", "engine", "routine", "department")
FIXED: list[str] = [
    f"/api/usage?{RANGE}",
    *(f"/api/usage?{RANGE}&groupBy={group_by}" for group_by in GROUPINGS),
    f"/api/usage?{RANGE}&groupBy=nope",
    f"/api/usage?{RANGE}&groupBy=",
    f"/api/usage?{RANGE}&groupBy=Bot",
    "/api/usage?from=2026-02-31",
    "/api/usage?from=2026-11-20&to=2026-11-01",
    "/api/usage?from=2025-01-01&to=2026-06-01",
    "/api/usage?from=2026-09-15&to=2026-09-30&from=2026-08-01",
    "/api/usage?from=2026%2D09%2D01&to=2026-09-30&groupBy=day",
    "/api/usage?to=2026-10-31&from=2026-10-01&groupBy=user",
    f"/api/usage.csv?{RANGE}",
    "/api/usage.csv?from=bad",
    "/api/usage.csv?from=2026-11-01&to=2026-11-20",
    # November holds a row whose person is a number: grouping by person throws in Node's handler, and Python must
    # fail the same way rather than quietly answer.
    "/api/usage?from=2026-11-01&to=2026-11-20&groupBy=user",
]
# The default range runs to now, so these are compared between the runtimes (with `to` masked) but not recorded.
NOW: list[str] = ["/api/usage", "/api/usage?groupBy=day", "/api/usage.csv"]
NOT_FORWARDED: list[tuple[str, str, dict[str, str]]] = [
    ("POST", "/api/usage", {"content-type": "application/json"}),
    ("HEAD", f"/api/usage.csv?{RANGE}", {}),
    ("GET", f"/api/usage/traces?{RANGE}", {}),
    ("GET", f"/api/usage?{RANGE}", {"x-forwarded-for": "203.0.113.9"}),
    ("GET", f"/api/usage?{RANGE}", {"authorization": "Bearer omb_sess_not-a-session"}),
    ("GET", f"/api/usage.csv?{RANGE}", {"origin": "http://evil.example"}),
]
STEPS: list[tuple[str, str, dict[str, str]]] = [("GET", path, {}) for path in FIXED + NOW] + NOT_FORWARDED
CSV_DOWNLOADS = 3  # the fixed range, November, and the default range


@dataclass(frozen=True)
class Setup:
    name: str
    env: dict[str, str]
    config: dict[str, object]


@pytest.fixture(scope="module")
def layer() -> Iterator[Path]:
    """A stand-in enterprise layer granting the two features the usage report reads."""
    with tempfile.TemporaryDirectory(prefix="omb-usage-layer-") as name:
        path = Path(name)
        (path / "server").mkdir()
        (path / "server" / "index.ts").write_text(
            "export function register() {\n"
            '  return { customer: "Usage contract fixture", features: ["billing", "budgets"], expiresAt: null };\n'
            "}\n"
        )
        yield path


def _setups(layer: Path) -> list[Setup]:
    billed = {
        "billing": {"currency": "EUR", "prices": PRICES["full"]},
        "budgets": {"monthlyUsd": 1, "warnAtPercent": 50},
    }
    return [
        Setup("plain", {}, {}),
        Setup("billed", {"OMB_ENTERPRISE_DIR": str(layer), "OMB_LICENSE_KEY": "fixture-only"}, billed),
    ]


def _current_month_rows() -> list[dict[str, object]]:
    """This month's spend for the budget and the default range: written the same for both runs of a test."""
    now = time.time_ns() // 1_000_000
    today = time.gmtime(now / 1000)
    at_ms = max(calendar.timegm((today.tm_year, today.tm_mon, 1, 0, 0, 0)) * 1000, now - 60_000)
    at = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(at_ms / 1000)) + f".{at_ms % 1000:03d}Z"
    return [
        _row(at, costUsd=0.4, botId="b-now", botName="Now", trigger={"kind": "user", "email": "now@x.test"}),
        _row(at, costUsd=0.35, botId="b-now", botName="Now", costSource="estimated"),
    ]


def _seeder(setup: Setup, current: list[dict[str, object]]) -> Callable[[Path], None]:
    def seed(data_dir: Path) -> None:
        _write_ledger(data_dir)
        month = str(current[0]["at"])[:7]
        with (data_dir / "usage" / f"{month}.jsonl").open("a", encoding="utf-8") as ledger:
            ledger.writelines(json.dumps(row) + "\n" for row in current)
        config = json.loads((data_dir / "config.json").read_text())
        (data_dir / "config.json").write_text(json.dumps({**config, **setup.config}, indent=2))

    return seed


@dataclass
class Run:
    exchanges: list[dict[str, object]]
    audited: list[str]
    served: dict[str, int] | None
    window: tuple[int, int]


def _run(node: str, setup: Setup, seed: Callable[[Path], None], *, python: bool, python_bin: str | None = None) -> Run:
    env = dict(setup.env)
    if python:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": "usage",
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    server = launch(node, env, seed=seed)
    started = time.time_ns() // 1_000_000 - 1_000
    try:
        if python and python_bin is None:
            _wait_for_python(server)
        with server.client() as client:
            begun = time.time_ns() // 1_000_000
            exchanges = [_exchange(client.request(method, path, headers=headers)) for method, path, headers in STEPS]
            ended = time.time_ns() // 1_000_000
            served = None
            if python and python_bin is None:
                served = client.get("/api/python/health").json()["served"]
        time.sleep(0.2)  # the audit's append is fire-and-forget
        return Run(exchanges, sorted(_audit_rows(server.data_dir, started)), served, (begun, ended))
    finally:
        server.stop()
        server.remove()


_TO = re.compile(r'"to":"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)"')


def _masked(exchange: dict[str, object], window: tuple[int, int]) -> dict[str, object]:
    """A default-range answer with its `to` (the time it was asked) masked, once that is checked to be a time in the
    run's window."""
    body = str(exchange["body"])
    for stamp in _TO.findall(body):
        at = calendar.timegm(time.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S")) * 1000 + int(stamp[20:23])
        assert window[0] - 1_000 <= at <= window[1] + 1_000, stamp
    return {**exchange, "body": _TO.sub('"to":"<now>"', body)}


def _recorded(exchanges: list[dict[str, object]]) -> list[dict[str, object]]:
    """The fixed-range answers, with the budget (this month's spend) left out: it is compared between the runtimes."""
    out: list[dict[str, object]] = []
    for exchange in exchanges[: len(FIXED)]:
        body = str(exchange["body"])
        headers = cast(dict[str, str | None], exchange["headers"])
        if (headers.get("content-type") or "").startswith("application/json") and '"budget":{' in body:
            parsed = json.loads(body)
            parsed["budget"] = "<this month>"
            body = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
        out.append({**exchange, "body": body})
    return out


@pytest.mark.parametrize("name", ["plain", "billed"])
def test_every_usage_report_answers_alike_in_both_runtimes(
    name: str, node: str, layer: Path, golden: Golden, normalizer: Normalizer
) -> None:
    setup = next(setup for setup in _setups(layer) if setup.name == name)
    seed = _seeder(setup, _current_month_rows())
    ts = _run(node, setup, seed, python=False)
    py = _run(node, setup, seed, python=True)
    for index, (left, right) in enumerate(zip(ts.exchanges, py.exchanges, strict=True)):
        if STEPS[index][1] in NOW:
            left, right = _masked(left, ts.window), _masked(right, py.window)
        assert right == _as_forwarded(left), f"step {index} ({STEPS[index][0]} {STEPS[index][1]}) answered differently"
    assert py.audited == ts.audited, "the always-on audit recorded the exports differently"
    assert len(ts.audited) == CSV_DOWNLOADS, ts.audited
    assert py.served is not None and _forwarded_count(py.served) == len(FIXED) + len(NOW), py.served
    by_path: dict[str, dict[str, object]] = {}
    for index, exchange in enumerate(ts.exchanges):
        by_path.setdefault(STEPS[index][1], exchange)  # the forwarded GET, not a later refusal of the same path
    billed = json.loads(str(by_path[f"/api/usage?{RANGE}"]["body"]))
    if name == "billed":
        assert billed["billing"] == {"currency": "EUR"} and billed["total"]["billableUsd"] > 0
        assert billed["budget"]["monthlyUsd"] == 1 and billed["budget"]["warn"] is True, billed["budget"]
        assert "billable_usd" in str(by_path[f"/api/usage.csv?{RANGE}"]["body"]).split("\n", 1)[0]
    else:
        assert billed["billing"] is None and billed["budget"] is None
    assert by_path["/api/usage?from=2026-11-01&to=2026-11-20&groupBy=user"]["status"] == 500
    golden(f"usage-reports-{name}", normalizer.value(_recorded(ts.exchanges)))


def test_node_answers_as_before_while_the_python_app_is_down(node: str, layer: Path) -> None:
    setup = _setups(layer)[1]
    seed = _seeder(setup, _current_month_rows())
    ts = _run(node, setup, seed, python=False)
    down = _run(node, setup, seed, python=True, python_bin="/nonexistent/python3")
    for index, (left, right) in enumerate(zip(ts.exchanges, down.exchanges, strict=True)):
        if STEPS[index][1] in NOW:
            left, right = _masked(left, ts.window), _masked(right, down.window)
        assert right == left, f"step {index} ({STEPS[index][1]}) answered differently with the app down"
