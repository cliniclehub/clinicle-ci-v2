"""The launcher's environment keeps every test server off this machine's own model hosts (Ollama at :11434 and the
rest), which other servers and people share. Their addresses are fixed in the server, so the guard is the
environment the launcher builds."""

from __future__ import annotations

import socket
from pathlib import Path

import pytest

from . import launcher
from .launcher import _environment, _free_port_pair, launch

NODE = "/opt/node/bin/node"
PORT = 4100


def test_a_launched_server_skips_the_local_model_probe(tmp_path: Path) -> None:
    env = _environment(NODE, tmp_path, PORT, {})
    assert env["VITEST"] == "true"
    assert "OPENMAUSBOT_PROBE_LOCAL_INJECT" not in env


def test_the_parent_environment_cannot_turn_the_probe_back_on(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VITEST", "false")
    monkeypatch.setenv("OPENMAUSBOT_PROBE_LOCAL_INJECT", "1")
    env = _environment(NODE, tmp_path, PORT, {})
    assert env["VITEST"] == "true"
    assert "OPENMAUSBOT_PROBE_LOCAL_INJECT" not in env


def test_a_test_can_ask_for_the_probe_in_its_own_environment(tmp_path: Path) -> None:
    env = _environment(NODE, tmp_path, PORT, {"VITEST": "false"})
    assert env["VITEST"] == "false"


def test_ports_are_picked_below_every_systems_ephemeral_range() -> None:
    # Linux hands out ephemeral ports from 32768, macOS and Windows from 49152: none can take one of these.
    assert all(20_000 <= _free_port_pair() < 32_000 for _ in range(50))


def test_a_port_taken_between_the_probe_and_the_server_is_tried_again(
    node: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    with socket.socket() as squatter:
        squatter.bind(("127.0.0.1", 0))
        squatter.listen()
        taken = int(squatter.getsockname()[1])
        first = iter([taken])
        monkeypatch.setattr(launcher, "_free_port_pair", lambda: next(first, None) or _free_port_pair())
        server = launch(node)
        try:
            assert server.url != f"http://127.0.0.1:{taken}"
        finally:
            server.stop()
            server.remove()
