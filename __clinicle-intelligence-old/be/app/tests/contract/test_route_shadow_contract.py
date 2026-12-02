"""Slice 3b's end-to-end check: the Node server's own router, shadowed by the real Python app over its socket.

route_shadow_driver.ts starts the app through the server's python-app module with OMB_PYTHON_SHADOW=route (the
sidecar handshake carries the server's Math.log probes), and routes the router corpus's edge, hand-written and seeded
random questions with their scripted models, habits and notes, one comparison at a time. The app must have compared
every one and differed on none. The one question holding a held secret, routed in the middle, must never have been
sent: the server counted it skipped, and the app compared only the others. Nothing logged may hold a question's text.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from ..crosslang.router_corpus import edge_routes, random_routes_of, written_routes
from .test_records_contract import APP_DIR

pytestmark = pytest.mark.contract

DRIVER = Path(__file__).with_name("route_shadow_driver.ts")
HELD = "hunter2-pass"


def _run(node: str, routes: list[dict[str, Any]]) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="omb-rs-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_SHADOW": "route",
            "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "held": HELD, "routes": routes}, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def test_the_app_agrees_with_every_route_the_server_decides(node: str) -> None:
    routes = edge_routes() + written_routes() + random_routes_of(400)
    assert any(route.get("habits", {}).get("priors") for route in routes), "learned priors go as Maps"
    assert any(route.get("notes") for route in routes)
    middle = len(routes) // 2
    held = dict(routes[middle - 1], question=f"Can I pay with the code {HELD}?")  # its documents are indexed already
    answer = _run(node, [*routes[:middle], held, *routes[middle:]])
    counts = answer["counts"]["route"]
    assert counts == {"compared": len(routes), "differed": 0}, counts
    server = answer["serverCounts"]["route"]
    assert server == {"compared": len(routes), "differed": 0, "dropped": 0, "failed": 0, "skipped": 1}, server
    assert len(answer["decisions"]) == len(routes) + 1
    assert {"InvalidKnowledgeReply", '{"kind":"none"}'} <= set(answer["decisions"])
    log = "\n".join(answer["logs"])
    assert "python-app: shadowing route (demo and synthetic data only)" in log
    assert "shadow route differed" not in log
    assert "python-app: shadow route not compared (skipped 1, dropped 0, failed 0 so far)" in log
    assert '"event": "math-log"' in log and '"variant": "fdlibm' in log, log[-2000:]
    assert HELD not in log and "zebra quarantine" not in log, "the shadow logs no content"
