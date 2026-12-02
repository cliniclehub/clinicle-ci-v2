"""Fixtures for the black-box contract suite: a launched Node server, and goldens recorded from it.

`uv run pytest tests/contract --record` rewrites the goldens from the TypeScript server; review that diff like an API
change. Without Node 24 and the repository's node_modules every test here is skipped with the reason.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

from .launcher import TsServer, launch, node_24
from .normalize import Normalizer

GOLDENS = Path(__file__).resolve().parent / "goldens"


@pytest.fixture(scope="session")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


@pytest.fixture(scope="session")
def ts_server(node: str) -> Iterator[TsServer]:
    # A fast heartbeat, so the SSE scenarios see a keepalive without waiting the default 15 s.
    server = launch(node, {"OMB_SSE_HEARTBEAT_MS": "300"})
    try:
        yield server
    finally:
        server.stop()
        server.remove()


Golden = Callable[[str, object], None]


@pytest.fixture
def golden(request: pytest.FixtureRequest) -> Golden:
    """Compare (or with --record, write) one normalized transcript under goldens/<name>.json."""
    record = bool(request.config.getoption("--record"))

    def check(name: str, transcript: object) -> None:
        path = GOLDENS / f"{name}.json"
        rendered = json.dumps(transcript, indent=2, ensure_ascii=False, sort_keys=False) + "\n"
        if record:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(rendered, "utf-8")
            return
        if not path.exists():
            pytest.fail(f"no golden {path.name}: record it with --record against the TypeScript server")
        assert json.loads(rendered) == json.loads(path.read_text("utf-8")), f"{name} differs from its golden"

    return check


@pytest.fixture
def normalizer(ts_server: TsServer) -> Normalizer:
    return Normalizer(str(ts_server.data_dir))
