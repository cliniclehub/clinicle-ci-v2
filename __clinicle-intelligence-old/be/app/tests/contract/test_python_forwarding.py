"""Slice 0 acceptance, against the real Node server with OMB_PYTHON_APP=1.

- A forwarded route reaches the Python app with a principal it verifies, and only after the server's own gate.
- The child comes back after a crash.
- Nothing is left running when the server stops, gracefully or killed.
The default (OMB_PYTHON_APP unset) is covered by test_core_contract.py::test_unknown_routes: the route does not exist.
"""

from __future__ import annotations

import os
import signal
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from .launcher import TsServer, launch

pytestmark = [
    pytest.mark.contract,
    pytest.mark.skipif(os.name != "posix", reason="the Python app serves a Unix socket"),
]

APP_DIR = Path(__file__).resolve().parents[2]


def python_env() -> dict[str, str]:
    # This interpreter already has the app's dependencies (uv run); the server sets PYTHONPATH to the app's src.
    return {"OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR)}


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def eventually(check: Callable[[], bool], seconds: float = 15) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.1)
    return check()


def health(server: TsServer, **headers: str) -> tuple[int, dict[str, object]]:
    with server.client() as client:
        response = client.get("/api/python/health", headers=headers)
    return response.status_code, response.json()


def ready_health(server: TsServer) -> dict[str, object]:
    result: dict[str, object] = {}

    def ok() -> bool:
        status, body = health(server)
        result.update(body)
        return status == 200

    assert eventually(ok), f"the Python app never answered: {result}\n{server.log_tail()}"
    return result


@pytest.fixture
def py_server(node: str) -> Iterator[TsServer]:
    server = launch(node, python_env())
    try:
        yield server
    finally:
        server.stop()
        server.remove()


def test_forwarded_route_reaches_the_app_with_a_verified_principal(py_server: TsServer) -> None:
    body = ready_health(py_server)
    assert body["ok"] is True
    assert body["service"] == "clinicle-app"
    assert body["principal"] == {"kind": "loopback", "scopes": ["admin", "client"]}
    pid = body["pid"]
    assert isinstance(pid, int) and pid != py_server.process.pid


def test_the_servers_gate_answers_before_the_app_is_asked(py_server: TsServer) -> None:
    ready_health(py_server)
    status, body = health(py_server, **{"x-forwarded-for": "203.0.113.9"})
    assert (status, body) == (
        403,
        {"error": "forbidden: this request came through a proxy (pair this device to use the server remotely)"},
    )
    status, body = health(py_server, authorization="Bearer omb_sess_not-a-session")
    assert status == 401


def test_the_app_is_not_reachable_except_through_the_server(py_server: TsServer) -> None:
    ready_health(py_server)
    # Each launch serves a socket of its own name (sidecar.ts launchSocket): this launch's is the only one there.
    sockets = sorted((py_server.data_dir / "python-app").glob("app*.sock"))
    assert [socket.name[:4] for socket in sockets] == ["app-"], sockets
    socket_path = sockets[0]
    assert socket_path.exists()
    assert (socket_path.parent.stat().st_mode & 0o777) == 0o700
    assert (socket_path.stat().st_mode & 0o777) == 0o600
    import httpx

    with httpx.Client(transport=httpx.HTTPTransport(uds=str(socket_path)), base_url="http://python-app") as direct:
        refused = direct.get("/api/python/health")
    assert refused.status_code == 401


def test_a_crashed_app_is_started_again(py_server: TsServer) -> None:
    first = ready_health(py_server)["pid"]
    assert isinstance(first, int)
    os.kill(first, signal.SIGKILL)
    assert eventually(lambda: not alive(first), 5)

    def restarted() -> bool:
        status, body = health(py_server)
        return status == 200 and body.get("pid") != first

    assert eventually(restarted, 20), py_server.log_tail()


@pytest.mark.parametrize("how", ["graceful", "killed"])
def test_nothing_is_left_running_when_the_server_stops(node: str, how: str) -> None:
    server = launch(node, python_env())
    try:
        child = ready_health(server)["pid"]
        assert isinstance(child, int) and alive(child)
        if how == "graceful":
            assert server.stop() == 0
        else:
            server.process.kill()  # no cleanup runs: the child must notice its stdin close
            server.process.wait()
        assert eventually(lambda: not alive(child), 10), f"the Python app (pid {child}) outlived the server ({how})"
    finally:
        server.stop()
        server.remove()
