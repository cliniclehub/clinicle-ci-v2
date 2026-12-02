"""Launches the real Node server for black-box tests, the way devops/scripts/agent-app/control-omb.ts does.

A throwaway home and data folder, the repository's fake Claude CLI as the only engine, node on PATH and nothing else
from this machine, so a run never touches real user data or a real provider. The suite then talks to it over HTTP
only, so the same scenarios can later run while the server forwards their routes to the Python app.
"""

from __future__ import annotations

import contextlib
import json
import os
import random
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import httpx

REPO = Path(__file__).resolve().parents[4]
SERVER_ENTRY = REPO / "be" / "ai" / "server" / "index.ts"
FAKE_CLAUDE = REPO / "be" / "ai" / "server" / "testing" / "fake-claude-cli.ts"
PLATFORM_KEYS = ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ")
NO_LOCAL_MODEL_PROBE = {"VITEST": "true"}


class LaunchError(RuntimeError):
    pass


def node_24() -> tuple[str | None, str]:
    """A Node 24+ binary (OMB_CONTRACT_NODE, else node on PATH), or None and the reason there is none."""
    candidate = os.environ.get("OMB_CONTRACT_NODE") or shutil.which("node")
    if not candidate:
        return None, "no node on PATH (set OMB_CONTRACT_NODE to a Node 24 binary)"
    try:
        version = subprocess.run(
            [candidate, "--version"], capture_output=True, text=True, timeout=10, check=True
        ).stdout
    except (OSError, subprocess.SubprocessError) as error:
        return None, f"{candidate} did not run: {error}"
    match = re.match(r"v(\d+)\.", version.strip())
    if not match or int(match.group(1)) < 24:
        return None, f"{candidate} is {version.strip()}; the server needs Node 24 (set OMB_CONTRACT_NODE)"
    if not (REPO / "node_modules").is_dir():
        return None, "node_modules is missing: run pnpm install at the repository root"
    return candidate, ""


# Below every system's ephemeral range (Linux from 32768, macOS and Windows from 49152), so that no outgoing connection
# and no stub's bind(0) takes a picked port in the seconds before the server binds it.
_PORTS = range(20_000, 31_999)
_LAUNCH_TRIES = 3


def _free_port_pair() -> int:
    """A port whose successor is free too (the server takes PORT and PORT+1 for webhooks)."""
    for port in random.sample(_PORTS, 50):
        with socket.socket() as first, socket.socket() as second:
            try:
                first.bind(("127.0.0.1", port))
                second.bind(("127.0.0.1", port + 1))
            except OSError:
                continue
        return port
    raise LaunchError("no free port pair on 127.0.0.1")


@dataclass
class TsServer:
    url: str
    data_dir: Path
    log_path: Path
    process: subprocess.Popen[bytes]
    extra_env: dict[str, str] = field(default_factory=dict[str, str])

    def client(self, **kwargs: object) -> httpx.Client:
        return httpx.Client(base_url=self.url, timeout=20, **kwargs)  # pyright: ignore[reportArgumentType]

    def log_tail(self, chars: int = 3_000) -> str:
        try:
            return self.log_path.read_text("utf-8", "replace")[-chars:]
        except OSError:
            return ""

    def stop(self, timeout: float = 20) -> int | None:
        if self.process.poll() is None:
            self.process.send_signal(signal.SIGTERM)
            try:
                self.process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        return self.process.returncode

    def remove(self) -> None:
        shutil.rmtree(self.data_dir, ignore_errors=True)


def driver_env(node: str, folder: Path, **extra: str) -> dict[str, str]:
    """For a script run over the server's modules: nothing of this machine's settings, such as an OMB_ switch."""
    env = {key: value for key, value in os.environ.items() if key.upper() in PLATFORM_KEYS and value}
    env.update(HOME=str(folder), USERPROFILE=str(folder), OMB_DATA_DIR=str(folder), PATH=str(Path(node).parent))
    env.update(TZ="UTC", LANG="en_US.UTF-8", LC_ALL="en_US.UTF-8")
    env.update(extra)
    return env


def _environment(node: str, data_dir: Path, port: int, extra: dict[str, str]) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if key.upper() in PLATFORM_KEYS and value}
    temp = data_dir / "tmp"
    env.update(
        {
            "HOME": str(data_dir),
            "USERPROFILE": str(data_dir),
            "XDG_CONFIG_HOME": str(data_dir / ".config"),
            "XDG_CACHE_HOME": str(data_dir / ".cache"),
            "XDG_DATA_HOME": str(data_dir / ".local" / "share"),
            "TEMP": str(temp),
            "TMP": str(temp),
            "TMPDIR": str(temp),
            "OMB_DATA_DIR": str(data_dir),
            "OMB_PORT": str(port),
            "OMB_WEBHOOK_PORT": str(port + 1),
            "FAKE_CLAUDE_MODE": "happy",
            "FAKE_CLAUDE_DUMP": str(data_dir / "fake-claude-dump.json"),
            # The fake CLI's `#!/usr/bin/env node` resolves through PATH: this Node only.
            "PATH": str(Path(node).parent),
            "OMB_TEST_SEALED_PATH": "1",
            "OMB_DISABLE_ANNOUNCEMENTS": "1",
            "OMB_DISABLE_MODEL_MANIFEST_FETCH": "1",
            "OMB_DISABLE_MODEL_CATALOG_FETCH": "1",
            "OMB_BUG_REPORT_URL": "http://127.0.0.1:9/api/bug-reports",
            "TZ": "UTC",
            **NO_LOCAL_MODEL_PROBE,
        }
    )
    env.update(extra)
    return env


def launch(
    node: str,
    extra_env: dict[str, str] | None = None,
    ready_timeout: float = 45,
    seed: Callable[[Path], None] | None = None,
) -> TsServer:
    """Start the server; `seed` writes files into its data folder first (a cache a scenario starts from).

    Nothing holds a picked port until the server binds it: one that finds it taken starts again, on another port, from a
    new folder."""
    for _ in range(_LAUNCH_TRIES - 1):
        try:
            return _launch_once(node, dict(extra_env or {}), ready_timeout, seed)
        except LaunchError as error:
            if "EADDRINUSE" not in str(error):
                raise
    return _launch_once(node, dict(extra_env or {}), ready_timeout, seed)


def _launch_once(
    node: str, extra: dict[str, str], ready_timeout: float, seed: Callable[[Path], None] | None
) -> TsServer:
    # Short and under /tmp: the Python app's Unix socket lives in the data folder.
    data_dir = Path(tempfile.mkdtemp(prefix="omb-contract-", dir="/tmp" if os.name == "posix" else None))
    (data_dir / "tmp").mkdir()
    (data_dir / "config.json").write_text(
        json.dumps(
            {
                "features": {"smartSetupChoices": False},
                "instances": {
                    "claude": {
                        "driver": "claudeAgent",
                        "displayName": "Verification fixture",
                        "config": {"cli": str(FAKE_CLAUDE)},
                    }
                },
            },
            indent=2,
        )
    )
    if seed is not None:
        seed(data_dir)
    return _start(node, data_dir, _free_port_pair(), extra, ready_timeout)


def relaunch(server: TsServer, node: str, ready_timeout: float = 45) -> TsServer:
    """The server started again, once stopped, over the same data folder, port and settings: a restart."""
    return _start(node, server.data_dir, int(server.url.rsplit(":", 1)[1]), server.extra_env, ready_timeout)


def _start(node: str, data_dir: Path, port: int, extra: dict[str, str], ready_timeout: float) -> TsServer:
    log_path = data_dir / "server.log"
    with log_path.open("ab") as log:
        process = subprocess.Popen(
            [node, "--experimental-strip-types", str(SERVER_ENTRY)],
            cwd=REPO,
            env=_environment(node, data_dir, port, extra),
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
        )
    server = TsServer(
        url=f"http://127.0.0.1:{port}", data_dir=data_dir, log_path=log_path, process=process, extra_env=extra
    )
    deadline = time.monotonic() + ready_timeout
    with httpx.Client(timeout=2) as http:
        while True:
            if process.poll() is not None:
                tail = server.log_tail()
                server.remove()
                raise LaunchError(f"the server exited before it was ready:\n{tail}")
            with contextlib.suppress(httpx.HTTPError, ValueError):
                if http.get(f"{server.url}/api/health").json().get("app") == "openmausbot":
                    return server
            if time.monotonic() > deadline:
                server.stop()
                tail = server.log_tail()
                server.remove()
                raise LaunchError(f"the server was not ready after {ready_timeout} s:\n{tail}")
            time.sleep(0.15)
