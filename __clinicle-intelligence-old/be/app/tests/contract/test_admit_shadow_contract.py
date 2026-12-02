"""End-to-end checks of the admit shadow (webhook admission, app-event batches, wait settling).

Driver level: admit_shadow_driver.ts starts the real Python app through the server's python-app module, installs the
server's own shadow client for `admit` over its sidecar, and runs the server's own managers over seeded states
(../crosslang/admit_states.ts). Every comparison must agree, and the app's count must be the client's.

The real server: started with OMB_PYTHON_SHADOW=admit, a fake engine whose turns hang, and the connected-apps service's
own code with a fake Composio on loopback (admit_broker.ts). Webhooks are made over HTTP and delivered to its receiver
on its own port (duplicates, filters, event types, a paused one, the pending limit, the rate limit, a wrong secret, a
too-large body, secrets in a payload and a header); app-event automations are made over HTTP and Composio deliveries
reach them through the service; waits are written while the server is stopped and settle once it is up (fired, gone,
expired, a program running, a follow-up). Every comparison agrees, the server counts none it failed, and its log holds
no secret, token, name, prompt or label.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .launcher import REPO, TsServer, launch, relaunch
from .test_records_contract import APP_DIR, _wait_for_python  # pyright: ignore[reportPrivateUsage]

pytestmark = pytest.mark.contract

DRIVER: Final = Path(__file__).with_name("admit_shadow_driver.ts")
BROKER: Final = Path(__file__).with_name("admit_broker.ts")
NAMES: Final = ("Admit contract alpha", "Admit contract beta", "Admit contract gamma")
PROMPT: Final = "Read the synthetic admit ledger"
LABELS: Final = (
    "Admit wait flag",
    "Admit wait gone",
    "Admit wait never",
    "Admit wait program",
    "Admit wait late",
    "Admit wait peer",
)
HOUR: Final = 3_600_000


def test_every_decision_the_servers_managers_make_is_compared_over_the_socket(node: str) -> None:
    with tempfile.TemporaryDirectory(prefix="omb-ad-", dir="/tmp") as data:
        env = {
            "HOME": data, "PATH": str(Path(node).parent), "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
        }  # fmt: skip
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps({"dataDir": data, "seed": 11, "counts": {"webhook": 60, "app": 120, "wait": 120}}),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=900, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    answer = cast(dict[str, Any], json.loads(result.stdout))
    server, app = answer["counts"]["admit"], answer["appCounts"]["admit"]
    print(
        f"\ndriver-level admit shadow: {answer['states']} states in {answer['seconds']:.1f} s; "
        f"server {server}; app {app}"
    )
    assert server["compared"] >= 2_000 and server["differed"] == 0 and server["failed"] == 0, server
    assert server["dropped"] == 0, server
    assert server["skipped"] <= server["compared"] // 20, server
    assert app == {"compared": server["compared"], "differed": 0}, (app, server)
    assert "differed" not in "\n".join(answer["logs"])


class Broker:
    def __init__(self, node: str) -> None:
        self.process = subprocess.Popen(
            [node, "--experimental-strip-types", "--no-warnings", str(BROKER)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=REPO,
        )  # fmt: skip
        self.ready = self._answer()

    def _answer(self) -> dict[str, Any]:
        stdout = cast(Any, self.process.stdout)
        while True:
            line = cast(str, stdout.readline())
            if not line:
                raise RuntimeError("the connected-apps service stopped")
            if line.startswith("@admit "):
                return cast(dict[str, Any], json.loads(line.removeprefix("@admit ")))

    def deliver(self, trigger_id: str, data: dict[str, Any], event_id: str) -> int:
        stdin = cast(Any, self.process.stdin)
        stdin.write(json.dumps({"deliver": [trigger_id, data, event_id]}) + "\n")
        stdin.flush()
        return cast(int, self._answer()["status"])

    def close(self) -> None:
        if self.process.poll() is None:
            cast(Any, self.process.stdin).write(json.dumps({"close": True}) + "\n")
            cast(Any, self.process.stdin).flush()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()


def _admit_counts(server: TsServer) -> dict[str, int]:
    with server.client() as client:
        return cast(dict[str, int], client.get("/api/python/health").json()["shadow"]["admit"])


def _settled(server: TsServer, least: int, timeout: float = 150, still: float = 7) -> dict[str, int]:
    """The app's admit counts once they have not moved for `still` seconds (longer than a wait check's 5 s)."""
    deadline = time.monotonic() + timeout
    last: dict[str, int] | None = None
    since = time.monotonic()
    while time.monotonic() < deadline:
        counts = _admit_counts(server)
        if counts != last:
            last, since = counts, time.monotonic()
        elif counts["compared"] >= least and time.monotonic() - since >= still:
            return counts
        time.sleep(0.5)
    pytest.fail(f"the app's admit counts did not settle: {last}")


def _waits_until(server: TsServer, left: set[str], timeout: float = 90) -> None:
    deadline = time.monotonic() + timeout
    labels: set[str] = set()
    while time.monotonic() < deadline:
        waits = json.loads((server.data_dir / "waits.json").read_text())["waits"]
        labels = {cast(str, one["label"]) for one in cast(list[dict[str, Any]], waits)}
        if labels == left:
            return
        time.sleep(0.5)
    pytest.fail(f"the waits left are {labels}, not {left}:\n{server.log_tail()}")


def _thread(bot: dict[str, Any]) -> str:
    for key in ("activeTaskId", "threadId"):
        if isinstance(bot.get(key), str):
            return cast(str, bot[key])
    return cast(str, cast(list[dict[str, Any]], bot["tasks"])[0]["threadId"])


def _waits(bot: str, thread: str, data: Path, now: int) -> dict[str, Any]:
    def wait(slot: int, condition: dict[str, Any], **more: Any) -> dict[str, Any]:
        return {
            "id": f"admit-wait-{slot}", "botId": bot, "threadId": thread, "label": LABELS[slot], "condition": condition,
            "createdAt": now - HOUR, "expiresAt": now + 2 * HOUR, "nextCheckAt": now, "errors": 0, **more,
        }  # fmt: skip

    return {"version": 1, "waits": [
        wait(0, {"kind": "file_exists", "path": str(data / "admit-flag")}, followUp="Tell the synthetic flag"),
        wait(1, {"kind": "file_missing", "path": str(data / "admit-gone")}),
        wait(2, {"kind": "file_exists", "path": str(data / "admit-never")}, expiresAt=now + 25_000),
        wait(3, {"kind": "process_running", "process": "node"}, expiresAt=now + 20_000),
        wait(4, {"kind": "file_exists", "path": str(data / "never")}, expiresAt=now - 1, nextCheckAt=now + HOUR),
        wait(5, {"kind": "bot_idle", "botId": bot, "botName": "Synthetic", "sawBusy": False}, expiresAt=now + 30_000),
    ]}  # fmt: skip


def _hook(server: TsServer, endpoint: str, secret: str, body: Any, **headers: str) -> int:
    port = int(server.url.rsplit(":", 1)[1]) + 1
    content = body if isinstance(body, bytes) else json.dumps(body).encode()
    response = httpx.post(
        f"http://127.0.0.1:{port}/hooks/{endpoint}", content=content, timeout=20,
        headers={"content-type": "application/json", "authorization": f"Bearer {secret}", **headers},
    )  # fmt: skip
    return response.status_code


def test_the_real_servers_webhooks_app_events_and_waits_are_compared_black_box(node: str) -> None:
    broker = Broker(node)
    server = launch(node, {
        "OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR),
        "OMB_PYTHON_SHADOW": "admit", "FAKE_CLAUDE_MODE": "hang", "VITEST": "true",
        "OMB_COMPOSIO_BROKER_URL": broker.ready["url"], "OMB_COMPOSIO_BROKER_TOKEN": broker.ready["token"],
    })  # fmt: skip
    secrets: list[str] = []
    statuses: list[int] = []
    attempts: list[dict[str, Any]] = []
    try:
        with server.client() as client:
            bot = next(
                one
                for one in cast(list[dict[str, Any]], client.get("/api/bots").json()["bots"])
                if not one.get("hidden")
            )
        server.stop()
        (server.data_dir / "admit-gone").write_text("synthetic")
        now = int(time.time() * 1000)
        (server.data_dir / "waits.json").write_text(json.dumps(_waits(bot["id"], _thread(bot), server.data_dir, now)))
        server = relaunch(server, node)
        _wait_for_python(server)
        (server.data_dir / "admit-gone").unlink()
        # The flag's follow-up run starts a turn in the bot's own chat that never ends, so no later notice could post.
        _waits_until(server, {LABELS[0]})
        (server.data_dir / "admit-flag").write_text("synthetic")
        _waits_until(server, set())
        with server.client() as client:
            made = []
            for index, extra in enumerate((
                {
                    "payloadFilter": {"action": "opened", "repository.name": "Synthetic-Repo"},
                    "eventTypes": ["push", "ping"],
                    "maxPendingRuns": 2,
                },
                {},
                {"delivery": "post"},
            )):  # fmt: skip
                response = client.post(
                    "/api/webhooks", json={"name": NAMES[index], "prompt": PROMPT, "botId": bot["id"], **extra}
                )
                assert response.status_code == 201, response.text
                made.append((response.json()["webhook"], response.json()["credential"]["secret"]))
                secrets.append(response.json()["credential"]["secret"])
            (filtered, filtered_secret), (plain, plain_secret), (posted, posted_secret) = made
            for index in range(40):
                action = ("opened", "closed", "OPENED ")[index % 3]
                event = ("push", "ping", "issues", "")[index % 4]
                body = {"action": action, "repository": {"name": "synthetic-repo" if index % 5 else "other"}}
                if index == 7:
                    body["note"] = filtered_secret.upper()
                headers = {
                    "x-github-event": event,
                    **({"x-github-delivery": f"admit-delivery-{index % 9}"} if index % 4 else {}),
                }
                statuses.append(_hook(server, filtered["endpointId"], filtered_secret, body, **headers))
            for index in range(12):
                statuses.append(
                    _hook(
                        server,
                        plain["endpointId"],
                        plain_secret,
                        {"index": index},
                        **{"idempotency-key": f"admit-plain-{index % 4}"},
                    )
                )
            for index in range(14):
                statuses.append(_hook(server, posted["endpointId"], posted_secret, {"text": f"Synthetic post {index}"}))
            statuses.append(_hook(server, plain["endpointId"], "whsec_wrong", {"index": 0}))
            statuses.append(_hook(server, plain["endpointId"], plain_secret, b"x" * (300 * 1024)))
            assert client.patch(f"/api/webhooks/{plain['id']}", json={"enabled": False}).status_code == 200
            statuses.append(_hook(server, plain["endpointId"], plain_secret, {"index": 99}))
            triggers = []
            for index, (app, event, filter) in enumerate((
                ("slack", "SLACK_CHANNEL_MESSAGE_RECEIVED", {"from": "acme", "text": "invoice"}),
                ("slack", "SLACK_CHANNEL_MESSAGE_RECEIVED", None),
                ("gmail", "GMAIL_NEW_GMAIL_MESSAGE", {"from": "acme.com"}),
            )):  # fmt: skip
                response = client.post("/api/app-triggers", json={
                    "botId": bot["id"], "name": f"Admit automation {app}", "prompt": f"{PROMPT} {index}", "app": app,
                    "event": event, **({"filter": filter} if filter else {}),
                })  # fmt: skip
                assert response.status_code == 201, response.text
                triggers.append(response.json()["trigger"])
            remotes = [trigger["remote"]["triggerId"] for trigger in triggers]
            for index in range(18):
                data = {
                    "user": "Ada <ada@ACME.com>" if index % 2 else "bo@example.org",
                    "text": "the Invoice is late" if index % 3 else "hello",
                }
                if index == 5:
                    data["text"] = f"see {plain_secret}"
                assert broker.deliver(remotes[index % 3], data, f"admit-event-{index % 12}") == 200
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                attempts = client.get("/api/app-triggers").json()["attempts"]
                if len(attempts) >= 12:
                    break
                time.sleep(1)
            counts = _settled(server, 60)
            waits_left = json.loads((server.data_dir / "waits.json").read_text())["waits"]
        log = server.log_tail(5_000_000)
    finally:
        server.stop()
        server.remove()
        broker.close()
    missed = re.findall(r"shadow admit not compared \(skipped (\d+), dropped (\d+), failed (\d+) so far\)", log)
    skipped, dropped, failed = (int(count) for count in missed[-1]) if missed else (0, 0, 0)
    print(
        f"\nthe real server's admit shadow: {counts}; "
        f"not compared: skipped {skipped}, dropped {dropped}, failed {failed}"
    )
    print(
        f"webhook statuses: {sorted(set(statuses))}; app attempts: {len(attempts)}; "
        f"waits left: {[one['label'] for one in waits_left]}"
    )
    assert counts["compared"] >= 60 and counts["differed"] == 0, counts
    assert failed == 0, log[-3000:]
    assert "shadow admit differed" not in log, log[-3000:]
    assert {202, 401, 409, 413, 429} <= set(statuses), statuses
    assert {attempt["outcome"] for attempt in attempts} >= {"started", "filtered"}, attempts
    assert not [one for one in waits_left if one["label"] in LABELS[:5]], waits_left
    for hidden in (*secrets, broker.ready["token"], "whsec_"):
        assert hidden.lower() not in log.lower(), hidden[:12]
    shadow_lines = [line for line in log.splitlines() if "python-app" in line or "shadow" in line]
    assert shadow_lines
    named = (*NAMES, PROMPT, *LABELS, "Admit automation", "admit-delivery", "admit-event", "Synthetic-Repo", "ACME")
    assert not [line for line in shadow_lines if any(text in line for text in named)]
