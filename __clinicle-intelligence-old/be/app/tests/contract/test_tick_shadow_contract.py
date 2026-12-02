"""End-to-end checks of the routine scheduler's shadow (library `tick`).

Driver level, with a controlled clock: tick_shadow_driver.ts starts the real Python app through the server's
python-app module, installs the server's own shadow client for `tick` over its sidecar, and runs the server's own
RoutineManager over seeded scheduling states (../crosslang/tick_states.ts) with an injected clock: every recovery,
startup and tick it decides goes over the app's socket as the server sends it, and the app replays it. Every
comparison must agree, the app's count must be the client's, and nothing a routine holds may reach the log.

The real server, with the real clock: started with OMB_PYTHON_SHADOW=tick and a fake engine whose turns hang, its own
routines are created over HTTP and driven black-box (run now, cancel, the run each start begins, the bot busy behind
it); every tick it makes is compared by the app, none differs, and the log holds no routine name or prompt. Its clock
cannot be moved: the sealed resume clock (testing/resume-clock-hooks.mjs) moves Node's Date.now only, which the app's
principal check then refuses (30 s skew), so the late and missed cases are the driver's, or a restart's: the real
server restarted over a routines.json with a run its last process left running and a routine 13 h late compares its
recovery (made while the Python app is still starting) and its first tick, which marks the late occurrence missed.
When the Python app alone crashes, the ticks made while the server restarts it are compared once it is back.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Final, cast

import pytest

from .launcher import TsServer, launch, relaunch
from .test_records_contract import APP_DIR, _wait_for_python  # pyright: ignore[reportPrivateUsage]

pytestmark = pytest.mark.contract

DRIVER: Final = Path(__file__).with_name("tick_shadow_driver.ts")
ZONES: Final = ("UTC", "America/New_York", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe", "America/Sao_Paulo")
STATES: Final = 150
# What the states' routines and runs hold that must never be logged (tick_states.ts).
SYNTHETIC: Final = (
    "Synthetic routine", "Check the synthetic queue", "Synthetic prompt", "Synthetic failure", "Synthetic event",
)  # fmt: skip


def test_every_decision_the_servers_scheduler_makes_is_compared_over_the_socket(node: str) -> None:
    with tempfile.TemporaryDirectory(prefix="omb-tk-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "seed": 11, "first": 0, "count": STATES, "zones": ZONES}),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=900, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    answer = cast(dict[str, Any], json.loads(result.stdout))
    server, app = answer["counts"]["tick"], answer["appCounts"]["tick"]
    states, seconds = answer["states"], answer["seconds"]
    print(f"\ndriver-level tick shadow: {states} states in {seconds:.1f} s; server {server}; app {app}")
    assert server["compared"] >= 500 and server["differed"] == 0 and server["failed"] == 0, server
    assert server["dropped"] <= server["compared"] // 100, server
    assert server["skipped"] <= server["compared"] // 50, server
    assert app == {"compared": server["compared"], "differed": 0}, (app, server)
    log = "\n".join(answer["logs"])
    assert "differed" not in log, log[-2000:]
    assert not [text for text in SYNTHETIC if text in log], log[-2000:]


# The real server's own routines, made over HTTP. Names and prompts that must never reach the log.
NAMES: Final = ("Tick contract alpha", "Tick contract beta", "Tick contract gamma", "Tick contract delta")
PROMPTS: Final = tuple(f"Read the synthetic ledger {name}" for name in ("alpha", "beta", "gamma", "delta"))
CYCLES: Final = 400


def _app_ticks(server: TsServer) -> dict[str, int]:
    with server.client() as client:
        return cast(dict[str, int], client.get("/api/python/health").json()["shadow"]["tick"])


def _settled(server: TsServer, least: int, timeout: float = 60) -> dict[str, int]:
    """The app's tick counts once they stop moving, with at least `least` compared."""
    deadline = time.monotonic() + timeout
    last: dict[str, int] | None = None
    while time.monotonic() < deadline:
        counts = _app_ticks(server)
        if counts == last and counts["compared"] >= least:
            return counts
        last = counts
        time.sleep(0.3)
    pytest.fail(f"the app's tick counts did not settle: {last}")


def test_the_real_servers_ticks_are_compared_black_box(node: str) -> None:
    server = launch(node, {
        "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "tick", "FAKE_CLAUDE_MODE": "hang",
    })  # fmt: skip
    try:
        _wait_for_python(server)
        with server.client() as client:
            bots = client.get("/api/bots").json()
            bot = next(one for one in cast(list[dict[str, Any]], bots["bots"]) if not one.get("hidden"))
            now = int(time.time() * 1000)
            schedules: list[dict[str, Any]] = [
                {"type": "interval", "everyMinutes": 5, "anchorAt": now - 3_600_000},
                {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
                {"type": "cron", "expression": "*/5 * * * *", "timeZone": "UTC"},
                {"type": "once", "at": now + 3_600_000},
            ]
            made = []
            for index, schedule in enumerate(schedules):
                response = client.post("/api/routines", json={
                    "name": NAMES[index], "prompt": PROMPTS[index], "botId": bot["id"], "schedule": schedule,
                    **({"overlap": "queue"} if index % 2 else {}), "timeoutMinutes": 30,
                })  # fmt: skip
                assert response.status_code == 201, response.text
                made.append(response.json()["routine"]["id"])
            before = _settled(server, 0)["compared"]
            for cycle in range(CYCLES):
                started = client.post(f"/api/routines/{made[cycle % len(made)]}/run")
                assert started.status_code == 201, started.text
                if cycle % 3:  # the first run hangs, holding the bot busy: the rest wait behind it, then are cancelled
                    run = started.json()["run"]["id"]
                    client.post(f"/api/routine-runs/{run}/cancel")
                if cycle % 25 == 24:
                    _settled(server, 0)
            counts = _settled(server, before + 500)
        log = server.log_tail(2_000_000)
    finally:
        server.stop()
        server.remove()
    missed = re.findall(r"shadow tick not compared \(skipped (\d+), dropped (\d+), failed (\d+) so far\)", log)
    skipped, dropped, failed = (int(count) for count in missed[-1]) if missed else (0, 0, 0)
    print(f"\nthe real server's tick shadow: {counts['compared'] - before} ticks compared after its routines; {counts}")
    print(f"the server's last count of those not compared: skipped {skipped}, dropped {dropped}, failed {failed}")
    assert counts["compared"] - before >= 500 and counts["differed"] == 0, counts
    assert failed == 0, log[-3000:]
    assert "shadow tick differed" not in log, log[-3000:]
    # No line of the server's log may hold a routine's name or prompt, the turn log's included.
    named = [line for line in log.splitlines() if any(text in line for text in NAMES + PROMPTS)]
    assert not named, named[:10]
    shadow_lines = [line for line in log.splitlines() if "python-app" in line or "shadow" in line]
    assert shadow_lines


HOUR: Final = 3_600_000
OFFLINE: Final = "This computer was offline for more than 12 hours after the scheduled time"


def _left_running(bot: str, now: int) -> dict[str, Any]:
    """A routines.json as a process stopped mid-run leaves it: one routine's run running, and another routine due
    13 h ago."""
    daily = {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]}
    routines = [
        {
            "id": routine_id, "name": NAMES[index], "prompt": PROMPTS[index], "target": "bot", "botId": bot,
            "runOn": "maus", "enabled": True, "durationMinutes": 30, "createdAt": now - 48 * HOUR,
            "updatedAt": now - 48 * HOUR, "schedule": daily, "nextRunAt": next_run_at,
        }
        for index, (routine_id, next_run_at) in enumerate((("running", now + 12 * HOUR), ("late", now - 13 * HOUR)))
    ]  # fmt: skip
    run = {
        "id": "cut", "routineId": "running", "routineName": NAMES[0], "prompt": PROMPTS[0], "target": "bot",
        "botId": bot, "runOn": "maus", "scheduledFor": now - HOUR, "status": "running", "manual": False,
        "triggerSource": "schedule", "createdAt": now - HOUR, "startedAt": now - HOUR, "threadId": "thread-cut",
    }  # fmt: skip
    return {"version": 1, "routineRequestReceipts": [], "webhookRunReceipts": [], "routines": routines, "runs": [run]}


def test_a_restart_is_compared_from_its_recovery_on(node: str) -> None:
    server = launch(node, {
        "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "tick", "FAKE_CLAUDE_MODE": "hang", "VITEST": "true",
    })  # fmt: skip
    try:
        with server.client() as client:
            bots = cast(list[dict[str, Any]], client.get("/api/bots").json()["bots"])
        bot = next(one for one in bots if not one.get("hidden"))["id"]
        server.stop()
        (server.data_dir / "routines.json").write_text(json.dumps(_left_running(bot, int(time.time() * 1000))))
        server = relaunch(server, node)
        _wait_for_python(server)
        counts = _settled(server, 3, timeout=30)
        log = server.log_tail(2_000_000)
        saved = cast(dict[str, Any], json.loads((server.data_dir / "routines.json").read_text()))
    finally:
        server.stop()
        server.remove()
    restart = log[log.rfind("python-app: shadowing tick") :]
    print(f"\nthe restarted server's tick shadow: {counts}")
    # Recovery, startup runs, first tick: all three compared, and the server counted none it could not send.
    assert counts["compared"] >= 3 and counts["differed"] == 0, counts
    assert "shadow tick not compared" not in restart and "shadow tick differed" not in restart, restart[-3000:]
    runs = cast(list[dict[str, Any]], saved["runs"])
    assert next(run for run in runs if run["id"] == "cut")["retried"] == "restarted"
    assert [(run["routineId"], run["error"]) for run in runs if run["status"] == "missed"] == [("late", OFFLINE)]


def test_the_ticks_made_while_the_app_restarts_after_a_crash_are_compared_once_it_is_back(node: str) -> None:
    server = launch(node, {
        "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "tick", "FAKE_CLAUDE_MODE": "hang", "VITEST": "true",
    })  # fmt: skip
    try:
        _wait_for_python(server)
        with server.client() as client:
            bots = cast(list[dict[str, Any]], client.get("/api/bots").json()["bots"])
            bot = next(one for one in bots if not one.get("hidden"))["id"]
            made = client.post("/api/routines", json={
                "name": NAMES[0], "prompt": PROMPTS[0], "botId": bot,
                "schedule": {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
            })  # fmt: skip
            assert made.status_code == 201, made.text
            _settled(server, 0)
            crashed_at = server.log_path.stat().st_size
            os.kill(cast(int, client.get("/api/python/health").json()["pid"]), signal.SIGKILL)
            deadline = time.monotonic() + 10
            while client.get("/api/python/health").status_code == 200:
                assert time.monotonic() < deadline, "the server did not see the app go"
                time.sleep(0.05)
            started = client.post(f"/api/routines/{made.json()['routine']['id']}/run")
            assert started.status_code == 201, started.text
        _wait_for_python(server)
        counts = _settled(server, 1)
        after = server.log_path.read_bytes()[crashed_at:].decode("utf-8", "replace")
    finally:
        server.stop()
        server.remove()
    print(f"\nafter the app's crash: {counts}")
    assert counts["compared"] >= 1 and counts["differed"] == 0, counts
    assert "shadow tick not compared" not in after and "shadow tick differed" not in after, after[-3000:]
