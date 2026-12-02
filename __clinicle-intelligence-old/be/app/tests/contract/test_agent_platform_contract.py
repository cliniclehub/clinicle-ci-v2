"""The agent platform's and Settings → Databases' black-box contract while no platform write group exists: the real
Node server answers the same whether the Python app is off, or on with every platform group named in
OMB_PYTHON_ROUTES (only Slice 5d's read groups exist, so only their GETs are forwarded and the server stays the store's
only writer).

Each run starts the real server on a fresh data folder seeded with the old SQL Server connections file, walks the
platform's admin and member routes, the Access Map and Settings → Databases (a connection to a closed local port, so
the driver's failure is the answer), and reads the platform's own audit through its route. Status, cache-control and
body must be identical in both modes and match the golden recorded from TS mode; of these steps the app is sent the read
groups' GETs and nothing else.
"""

from __future__ import annotations

import contextlib
import json
import re
import sys
import time
from pathlib import Path
from typing import Any

import httpx
import pytest

from .conftest import Golden
from .launcher import REPO, TsServer, launch
from .normalize import Normalizer

pytestmark = pytest.mark.contract

APP_DIR = REPO / "be" / "app"
P = "/api/agent-platform"
GROUPS = "platform-read,platform-write,platform-tick,access-map-read,sqlserver-read,sqlserver-write"
NO_SUCH_GROUPS = "platform-write, platform-tick, sqlserver-write"
# The steps Slice 5d's three read groups take (be/ai/server/python-app/groups.ts): GETs only.
UNSERVED_GETS = {f"{P}/people", f"{P}/nothing", f"{P}/semantic/overview", f"{P}/me/managed-groups",
                 "/api/sqlserver-connections/nothing"}  # fmt: skip
CONNECTION = {"server": "127.0.0.1", "port": 9, "database": "Clinic", "user": "reader", "timeoutSeconds": 1}
STEPS: list[tuple[str, str, object]] = [
    ("GET", f"{P}/builder-policy", None),
    ("GET", f"{P}/capability-types", None),
    ("PUT", f"{P}/builder-policy", "{ not json"),
    ("GET", f"{P}/overview", None),
    ("GET", f"{P}/people", None),
    ("GET", f"{P}/nothing", None),
    ("POST", f"{P}/teams", {"name": "Operations", "members": ["alice@clinic.test"]}),
    ("POST", f"{P}/teams", {"name": ""}),
    ("GET", f"{P}/teams", None),
    ("GET", f"{P}/sql/connectors", None),
    ("POST", f"{P}/tools", {"name": "Follow-ups", "kind": "follow_up"}),
    ("POST", f"{P}/tools", {"name": "Bad", "kind": "webhook", "url": "ftp://x"}),
    ("GET", f"{P}/tools", None),
    ("GET", f"{P}/knowledge-spaces", None),
    ("POST", f"{P}/knowledge-spaces", {}),
    ("GET", f"{P}/me/sql-agents", None),
    ("GET", f"{P}/me/memory", None),
    ("DELETE", f"{P}/me/memory/nothing", None),
    ("GET", f"{P}/me/actions", None),
    ("GET", f"{P}/me/runs", None),
    ("GET", f"{P}/me/follow-ups", None),
    ("POST", f"{P}/analytics/ask", {"botId": "nobot", "question": "How many?", "conversationId": "c1"}),
    ("POST", f"{P}/analytics/ask", "{ bad"),
    ("GET", f"{P}/analytics/settings", None),
    ("GET", f"{P}/semantic/overview", None),
    ("GET", f"{P}/runs", None),
    ("GET", f"{P}/actions", None),
    ("GET", f"{P}/access-map", None),
    ("POST", f"{P}/access-map", None),
    ("POST", f"{P}/access-map/apply", {"revision": "stale", "changes": []}),
    ("GET", f"{P}/me/managed-groups", None),
    ("GET", "/api/sqlserver-connections", None),
    ("POST", "/api/sqlserver-connections", {"name": "clinic", **CONNECTION, "password": "Synthetic-contract-pass"}),
    ("POST", "/api/sqlserver-connections", {"name": "clinic", **CONNECTION, "password": "x"}),
    ("POST", "/api/sqlserver-connections", {"name": "nopass", **CONNECTION}),
    ("PUT", "/api/sqlserver-connections/clinic", {**CONNECTION, "password": ""}),
    ("POST", "/api/sqlserver-connections/clinic/schema", None),
    ("POST", "/api/sqlserver-connections/clinic/disable", None),
    ("POST", "/api/sqlserver-connections/clinic/schema", None),
    ("POST", "/api/sqlserver-connections/clinic/enable", None),
    ("PATCH", "/api/sqlserver-connections/clinic", None),
    ("GET", "/api/sqlserver-connections", None),
    ("DELETE", "/api/sqlserver-connections/clinic", None),
    ("GET", "/api/sqlserver-connections/nothing", None),
    ("GET", f"{P}/audit?limit=200", None),
]


def _seed(data_dir: Path) -> None:
    legacy = {"name": "legacy", "server": "legacy.clinic.test", "database": "Old", "user": "reader"}
    connections = [legacy | {"password": "Legacy-synthetic-pass"}]
    (data_dir / "sqlserver-connections.json").write_text(json.dumps({"version": 1, "connections": connections}))


def _environment(python: bool) -> dict[str, str]:
    if not python:
        return {}
    return {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_ROUTES": GROUPS,
        "OMB_PYTHON_BIN": sys.executable,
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
    body: Any = response.content.decode("utf-8")
    with contextlib.suppress(ValueError):
        body = json.loads(body)
    return {
        "request": f"{response.request.method} {response.request.url.raw_path.decode()}",
        "status": response.status_code,
        "cache-control": response.headers.get("cache-control"),
        "body": body,
    }


def _run(node: str, python: bool) -> tuple[list[dict[str, object]], dict[str, int] | None, str]:
    server = launch(node, _environment(python), seed=_seed)
    try:
        if python:
            _wait_for_python(server)
        normalizer = Normalizer(str(server.data_dir))
        exchanges: list[dict[str, object]] = []
        with server.client() as client:
            for method, path, body in STEPS:
                content = None if body is None else body if isinstance(body, str) else json.dumps(body)
                headers = {} if content is None else {"content-type": "application/json"}
                exchanges.append(_exchange(client.request(method, path, content=content, headers=headers)))
            served = client.get("/api/python/health").json()["served"] if python else None
        return [_stable(normalizer.value(exchange)) for exchange in exchanges], served, server.log_tail(200_000)
    finally:
        server.stop()
        server.remove()


def _stable(exchange: object) -> dict[str, object]:
    """Values a run makes itself, beyond the normaliser's ids and times: the platform's own short ids and digests of
    them, and the milliseconds a call took."""
    text = json.dumps(exchange)
    for pattern, stand in (
        (r"\b(?:sc|tool|team|ws)_[0-9a-f-]{8,}\b", "<platform id>"),
        (r'"(configHash|revision)": "[0-9a-f]{32,64}"', r'"\1": "<digest>"'),
        (r'"ms": \d+', '"ms": "<n>"'),
        (r'"(at|createdAt|updatedAt)": \d+', r'"\1": "<n>"'),
    ):
        text = re.sub(pattern, stand, text)
    return json.loads(text)


def test_the_platform_answers_alike_with_the_app_off_and_on_with_every_platform_group_named(
    node: str, golden: Golden
) -> None:
    ts, _, _ = _run(node, python=False)
    py, served, log = _run(node, python=True)
    for index, (left, right) in enumerate(zip(ts, py, strict=True)):
        assert right == left, f"step {index} ({STEPS[index][0]} {STEPS[index][1]}) answered differently"
    assert served is not None
    reads = [path for method, path, _ in STEPS if method == "GET" and path.split("?")[0] not in UNSERVED_GETS]
    assert sum(count for route, count in served.items() if route != "/api/python/health") == len(reads), served
    assert f"OMB_PYTHON_ROUTES names no route group: {NO_SUCH_GROUPS}" in log
    assert '"event": "platform-writer", "writer": false' in log
    for secret in ("Synthetic-contract-pass", "Legacy-synthetic-pass"):
        assert secret not in json.dumps(ts)
    statuses = {exchange["status"] for exchange in ts}
    assert {200, 201, 400, 403, 404, 405, 409, 501} <= statuses, statuses
    golden("agent-platform-routes", ts)
