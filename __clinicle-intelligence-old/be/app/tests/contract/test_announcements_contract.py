"""Slice 1's black-box contract: `/api/announcements` answers the same, byte for byte, whichever runtime serves it.

Each scenario starts the real Node server twice from the same seeded data folder: once answering itself (TS mode),
once forwarding the `announcements` route group to the Python app (Python mode). The replies (status, headers that a
client reads, body bytes) must be identical, and match the golden recorded from TS mode.

The network: both runtimes reach GitHub only through a stand-in proxy on 127.0.0.1 that records the CONNECT and answers
502 Bad Gateway, as a real proxy does when it cannot reach the host (NODE_USE_ENV_PROXY=1, as an operator behind a proxy
runs the server). So "network down" is deterministic, nothing leaves this machine, and the test sees that each runtime
tried to download exactly when it should. (A proxy that hangs up without answering sends Node's fetch into a tight
reconnect loop until its 10 s abort; the plan's Slice 1 findings record that, and this test does not depend on it.)
"""

from __future__ import annotations

import contextlib
import json
import socket
import sys
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

import httpx
import pytest

from .conftest import Golden
from .launcher import REPO, TsServer, launch
from .normalize import Normalizer

pytestmark = pytest.mark.contract

APP_DIR = REPO / "be" / "app"
# Headers a client or a proxy acts on; Date and Connection vary per request.
COMPARED_HEADERS = ("content-type", "content-length", "cache-control", "x-content-type-options", "vary")
GET_ONLY = "/api/announcements"


@dataclass
class StandInProxy:
    """Accepts a connection, records the request line, answers 502: an unreachable GitHub, deterministically."""

    port: int = 0
    lines: list[str] = field(default_factory=list[str])
    _socket: socket.socket | None = None

    def start(self) -> StandInProxy:
        listener = socket.create_server(("127.0.0.1", 0))
        self._socket = listener
        self.port = listener.getsockname()[1]
        threading.Thread(target=self._serve, daemon=True).start()
        return self

    def _serve(self) -> None:
        assert self._socket is not None
        while True:
            try:
                connection, _ = self._socket.accept()
            except OSError:
                return
            with connection:
                connection.settimeout(5)
                try:
                    data = connection.recv(4096)
                except OSError:
                    data = b""
                self.lines.append(data.split(b"\r\n", 1)[0].decode("latin-1"))
                with contextlib.suppress(OSError):
                    connection.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")

    def stop(self) -> None:
        if self._socket is not None:
            self._socket.close()


@pytest.fixture
def proxy() -> Iterator[StandInProxy]:
    stand_in = StandInProxy().start()
    try:
        yield stand_in
    finally:
        stand_in.stop()


def _card(card_id: str, ends: str, **extra: object) -> dict[str, object]:
    return {
        "id": card_id,
        "kind": "product",
        "title": "Title",
        "body": "Body.",
        "primary": {"label": "Open", "action": {"open_url": "https://example.com/"}},
        "ends": ends,
        **extra,
    }


CACHED_FEED = {
    "version": 1,
    "updatedAt": "2026-11-20T00:00:00Z",
    "cards": [
        _card("still-on", "2099-01-01T00:00:00Z", label={"en": "New", "fr": "Nouveau"}),
        _card("over", "2026-01-01T00:00:00Z"),
        _card(
            "odd-text",
            "2099-01-01T00:00:00.5+01:00",
            title="\U0001f600 \u00e9t\u00e9 \ud800",
            body="Line one.\nLine two.",
            audience={"2": 1, "1": 2, "later": {"x": [0.1, 1e21]}},
            image={"mark": "claude"},
        ),
    ],
}


def _seed_cache(fetched_at_ms: int | None) -> Callable[[Path], None] | None:
    """The same cache for both runtimes: the Node server's file and the Python app's own beside it."""
    if fetched_at_ms is None:
        return None
    text = json.dumps({"fetchedAtMs": fetched_at_ms, "feed": CACHED_FEED}, ensure_ascii=True)

    def seed(data_dir: Path) -> None:
        folder = data_dir / "providers" / "announcements"
        folder.mkdir(parents=True)
        (folder / "announcements.json").write_text(text)
        (folder / "announcements-py.json").write_text(text)

    return seed


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _environment(
    proxy: StandInProxy,
    *,
    python: bool,
    disabled: bool = False,
    switched_on: bool = True,
    python_bin: str | None = None,
) -> dict[str, str]:
    env = {
        "OMB_ENABLE_ANNOUNCEMENTS_FETCH": "1" if switched_on else "",
        "OMB_DISABLE_ANNOUNCEMENTS": "1" if disabled else "0",
        "NODE_USE_ENV_PROXY": "1",
        "HTTPS_PROXY": f"http://127.0.0.1:{proxy.port}",
        "NO_PROXY": "127.0.0.1,localhost",
    }
    if python:
        env |= {
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_ROUTES": "announcements",
            "OMB_PYTHON_BIN": python_bin or sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }
    return env


def _wait_for_python(server: TsServer) -> None:
    deadline = time.monotonic() + 30
    with server.client() as client:
        while time.monotonic() < deadline:
            if client.get("/api/python/health").status_code == 200:
                return
            time.sleep(0.1)
    pytest.fail(f"the Python app did not start:\n{server.log_tail()}")


def _served(server: TsServer) -> int:
    with server.client() as client:
        served: dict[str, int] = client.get("/api/python/health").json()["served"]
    return served.get(GET_ONLY, 0)


def _exchange(response: httpx.Response) -> dict[str, object]:
    return {
        "request": f"{response.request.method} {response.request.url.raw_path.decode()}",
        "status": response.status_code,
        "headers": {name: response.headers.get(name) for name in COMPARED_HEADERS},
        "body": response.content.decode("utf-8"),
    }


def _ask(server: TsServer, steps: list[tuple[str, str, dict[str, str]]]) -> list[dict[str, object]]:
    with server.client() as client:
        return [_exchange(client.request(method, path, headers=headers)) for method, path, headers in steps]


ASK_TWICE: list[tuple[str, str, dict[str, str]]] = [("GET", GET_ONLY, {}), ("GET", GET_ONLY, {})]
EVERY_METHOD: list[tuple[str, str, dict[str, str]]] = [
    ("GET", GET_ONLY, {}),
    ("GET", f"{GET_ONLY}?locale=fr&x=%20", {}),
    ("POST", GET_ONLY, {"content-type": "application/json"}),
    ("PUT", GET_ONLY, {}),
    ("PATCH", GET_ONLY, {}),
    ("DELETE", GET_ONLY, {}),
    ("HEAD", GET_ONLY, {}),
    # The gate answers these before any route, in either mode.
    ("GET", GET_ONLY, {"x-forwarded-for": "203.0.113.9"}),
    ("GET", GET_ONLY, {"authorization": "Bearer omb_sess_not-a-session"}),
    ("GET", GET_ONLY, {"origin": "http://evil.example"}),
]
FORWARDED_IN_EVERY_METHOD = 6  # the GETs and the four other methods; HEAD stays with Node, the gate stops the rest


@dataclass
class Run:
    exchanges: list[dict[str, object]]
    connects: list[str]
    served: int | None


def _run(
    node: str,
    proxy: StandInProxy,
    steps: list[tuple[str, str, dict[str, str]]],
    *,
    python: bool,
    cache_age_ms: int | None,
    disabled: bool = False,
    switched_on: bool = True,
    python_bin: str | None = None,
) -> Run:
    proxy.lines.clear()
    seed = _seed_cache(None if cache_age_ms is None else _now_ms() - cache_age_ms)
    env = _environment(proxy, python=python, disabled=disabled, switched_on=switched_on, python_bin=python_bin)
    server = launch(node, env, seed=seed)
    try:
        if python and python_bin is None:
            _wait_for_python(server)
        exchanges = _ask(server, steps)
        # A download that failed in the background has hung up on the proxy by now; give its log line a moment.
        time.sleep(0.3)
        served = _served(server) if python and python_bin is None else None
        return Run(exchanges, sorted(proxy.lines), served)
    finally:
        server.stop()
        server.remove()


def _check(node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer, name: str, **options: object) -> Run:
    steps = options.pop("steps")
    assert isinstance(steps, list)
    ts = _run(node, proxy, steps, python=False, **options)  # type: ignore[arg-type]
    py = _run(node, proxy, steps, python=True, **options)  # type: ignore[arg-type]
    assert py.exchanges == ts.exchanges, "Python mode answered differently from TS mode"
    assert py.connects == ts.connects, "the runtimes tried the download differently"
    golden(f"announcements-{name}", {"exchanges": normalizer.value(ts.exchanges), "connects": ts.connects})
    return py


def test_a_fresh_cache_is_served_without_a_download(
    node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer
) -> None:
    py = _check(node, proxy, golden, normalizer, "fresh-cache", steps=EVERY_METHOD, cache_age_ms=1_000)
    assert py.served == FORWARDED_IN_EVERY_METHOD, "the Python app did not answer the forwarded requests"


def test_a_stale_cache_is_kept_when_the_network_is_down(
    node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer
) -> None:
    py = _check(node, proxy, golden, normalizer, "stale-cache-offline", steps=ASK_TWICE, cache_age_ms=2 * 3_600_000)
    assert py.served == 2
    assert py.connects == ["CONNECT raw.githubusercontent.com:443 HTTP/1.1"], "one try, then the back-off"


def test_with_no_copy_and_no_network_the_bundled_cards_are_served(
    node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer
) -> None:
    py = _check(node, proxy, golden, normalizer, "no-cache-offline", steps=ASK_TWICE, cache_age_ms=None)
    assert py.served == 2
    assert py.connects == ["CONNECT raw.githubusercontent.com:443 HTTP/1.1"]


def test_switched_off_there_are_no_cards_and_no_download(
    node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer
) -> None:
    # No saved copy: a server that were on would have to connect.
    py = _check(node, proxy, golden, normalizer, "disabled", steps=ASK_TWICE, cache_age_ms=None, disabled=True)
    assert py.served == 2
    assert py.connects == []


def test_not_switched_on_there_are_no_cards_and_no_download(
    node: str, proxy: StandInProxy, golden: Golden, normalizer: Normalizer
) -> None:
    py = _check(node, proxy, golden, normalizer, "disabled", steps=ASK_TWICE, cache_age_ms=None, switched_on=False)
    assert py.served == 2
    assert py.connects == []


def test_node_answers_as_before_while_the_python_app_is_down(
    node: str, proxy: StandInProxy, normalizer: Normalizer
) -> None:
    """The group falls back: with no interpreter the app never starts, and every reply is the TS mode's."""
    ts = _run(node, proxy, EVERY_METHOD, python=False, cache_age_ms=1_000)
    down = _run(node, proxy, EVERY_METHOD, python=True, cache_age_ms=1_000, python_bin="/nonexistent/python3")
    assert down.exchanges == ts.exchanges
