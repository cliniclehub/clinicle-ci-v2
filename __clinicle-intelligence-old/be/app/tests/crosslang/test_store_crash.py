"""Slice 9a, T5 as far as it goes without an owner: kill -9 the Node server at every write boundary of an operation
(before BEGIN, between the statements of a transaction, before and after COMMIT, around a registry rename, and after the
last write before anything is answered), then read the folder and open a Store on it, as a starting server does (no
server is started here).

Pinned: which states a kill can leave, in order. Most operations are all or nothing. Five are not today, and an owner
may leave no other state than these: a task or a room-thread deletion between the registry rename and the COMMIT, a new
bot between its record and its greeting, a fork between its rows and its record, and a legacy import between its COMMIT
and the rename of the file. A kill just before a registry rename leaves its one temporary file behind; no other does.
"""

from __future__ import annotations

import json
import shutil
import signal
import subprocess
import tempfile
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, cast

import pytest

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("store_crash_driver.ts")

#: The states, in the order a later kill finds them: "before", any torn state by name, "after".
EXPECTED: dict[str, list[str]] = {
    "append": ["before", "after"],
    "patch": ["before", "after"],
    "command": ["before", "after"],
    "followup": ["before", "after"],
    "settle": ["before", "after"],
    "notify": ["before", "after"],
    "markRead": ["before", "after"],
    "share": ["before", "after"],
    "createTask": ["before", "after"],
    "deleteTasks": ["before", "torn", "after"],
    "deleteGroupTasks": ["before", "torn", "after"],
    "createBot": ["before", "torn", "after"],
    "forkTask": ["before", "torn", "after"],
    "legacyImport": ["before", "torn", "after"],
}


@pytest.fixture(scope="module")
def node() -> str:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    return binary


@pytest.fixture(scope="module")
def pool() -> Iterator[ThreadPoolExecutor]:
    with ThreadPoolExecutor(max_workers=4) as executor:
        yield executor


def _run(node: str, folder: Path, *args: str, kill_at: int = 0) -> subprocess.CompletedProcess[str]:
    env = {"HOME": str(folder), "OMB_DATA_DIR": str(folder), "PATH": str(Path(node).parent), "TZ": "UTC"}
    if kill_at:
        env["KILL_AT"] = str(kill_at)
    return subprocess.run(
        [node, "--experimental-strip-types", "--no-warnings", str(DRIVER), *args],
        capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=60, check=False,
    )  # fmt: skip


def _ok(result: subprocess.CompletedProcess[str]) -> Any:
    assert result.returncode == 0, result.stderr[-3000:]
    return json.loads(result.stdout) if result.stdout else None


def _killed_at(node: str, start: Path, root: Path, operation: str, kill_at: int) -> dict[str, Any]:
    folder = root / f"k{kill_at}"
    shutil.copytree(start, folder)
    killed = _run(node, folder, "act", operation, kill_at=kill_at)
    assert killed.returncode == -signal.SIGKILL, (kill_at, killed.returncode, killed.stderr[-2000:])
    return cast(dict[str, Any], _ok(_run(node, folder, "state")))


@pytest.mark.parametrize("operation", list(EXPECTED))
def test_a_kill_at_any_write_boundary_leaves_a_known_state(node: str, pool: ThreadPoolExecutor, operation: str) -> None:
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary).resolve()
        start = root / "start"
        start.mkdir()
        _ok(_run(node, start, "setup", operation))
        control = root / "control"
        shutil.copytree(start, control)
        events = cast(list[str], _ok(_run(node, control, "act", operation)))
        assert events, "the operation wrote nothing"
        before = _ok(_run(node, shutil.copytree(start, root / "before"), "state"))["held"]
        after = _ok(_run(node, control, "state"))["held"]
        assert before != after

        points = range(1, len(events) + 2)
        states = list(pool.map(lambda point: _killed_at(node, start, root, operation, point), points))

        seen: list[str] = []
        torn: list[dict[str, Any]] = []
        for point, state in zip(points, states, strict=True):
            about = (operation, point, events)
            assert state["sound"] == "ok", about
            assert state["opens"], about
            about_to_rename = point <= len(events) and events[point - 1] in ("rename bots.json", "rename groups.json")
            assert state["temporary"] == int(about_to_rename), about
            held = state["held"]
            name = "before" if held == before else "after" if held == after else "torn"
            if name == "torn":
                torn.append(held)
            if not seen or seen[-1] != name:
                seen.append(name)
        assert seen == EXPECTED[operation], (operation, events, seen)
        assert states[0]["held"] == before and states[-1]["held"] == after
        # One torn state, not several: whatever boundary inside the gap the kill fell on.
        assert all(held == torn[0] for held in torn), (operation, events)
        if torn:
            _check_torn(operation, before, torn[0], after)


def _check_torn(operation: str, before: dict[str, Any], torn: dict[str, Any], after: dict[str, Any]) -> None:
    changed = {key for key in torn if torn[key] != before[key]}
    missing = {key for key in torn if torn[key] != after[key]}
    if operation == "deleteTasks":
        # bots.json has dropped the task; its rows, leaf, follow-up and notification are still there.
        assert changed == {"bots"} and torn["bots"] == after["bots"], (changed, missing)
        assert missing == {"messages", "leaves", "followups", "notifications"}, missing
    elif operation == "deleteGroupTasks":
        assert changed == {"groups"} and torn["groups"] == after["groups"], (changed, missing)
        assert missing == {"messages", "leaves", "followups", "notifications"}, missing
    elif operation == "createBot":
        assert changed == {"bots"} and missing == {"messages", "leaves"}, (changed, missing)
    elif operation == "forkTask":
        assert changed == {"messages", "leaves"} and missing == {"bots"}, (changed, missing)
    else:
        assert operation == "legacyImport"
        assert changed == {"messages", "leaves"} and missing == {"legacy"}, (changed, missing)
