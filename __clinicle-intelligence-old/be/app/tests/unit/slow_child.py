"""A reader's child that never answers, and a client that goes away while it runs: for the KB endpoints' disconnect
tests."""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path

from starlette.types import ASGIApp, Message

_SCRIPT = (
    "import os, subprocess, sys, time\n"
    "grandchild = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
    "with open(sys.argv[1] + '.part', 'w') as out: out.write(f'{os.getpid()} {grandchild.pid}')\n"
    "os.rename(sys.argv[1] + '.part', sys.argv[1])\n"
    "time.sleep(60)\n"
)


def command(pids: Path) -> list[str]:
    """A child that starts a grandchild in its process group, writes both pids to `pids`, then sleeps a minute."""
    return [sys.executable, "-c", _SCRIPT, str(pids)]


@dataclass
class Gone:
    seconds_to_answer: float
    status: int
    pids: list[int]


async def leave_while_reading(endpoint: ASGIApp, query: bytes, pids: Path) -> Gone:
    """Posts to `endpoint`, then goes away once the child is running; how long the endpoint took to answer after."""
    scope = {"type": "http", "method": "POST", "path": "/", "headers": [], "query_string": query, "state": {}}
    sent: list[Message] = []
    left: list[float] = []
    body_sent = False

    async def receive() -> Message:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": b"x", "more_body": False}
        while not pids.exists():
            await asyncio.sleep(0.01)
        left.append(time.monotonic())
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        sent.append(message)

    await asyncio.wait_for(endpoint(scope, receive, send), 30)
    return Gone(time.monotonic() - left[0], int(sent[0]["status"]), [int(pid) for pid in pids.read_text().split()])


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A killed grandchild waits for an init that may never reap it (a container's pid 1 is often no init).
    with contextlib.suppress(OSError):
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    return True


def gone_within(pids: list[int], seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not any(_alive(pid) for pid in pids):
            return True
        time.sleep(0.02)
    return False
