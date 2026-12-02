"""App-event automations answer the same whoever owns app-triggers.json (Slice 7f): the real Node server with fake
engines against the connected-apps service's own code over a fake Composio (app_events_broker.ts), in TypeScript mode
and with the Python app as the owner (`OMB_PYTHON_ROUTES=automation-app-events`).

Automations are made, listed, changed, tested, reconciled and deleted over the API and by a bot's chat request (with its
Undo); events are delivered through the service's queue and collected by the server's long-poll: matched, filtered,
joined, past the daily limit, and an expired account. The answers, the runs and their prompts, the chat cards, the
service's copies and the file are compared, ids and times masked.

Restarts: TypeScript and the owner take turns over the same data folder; the cursor and each event's one run hold across
them (rollback and back). Owner mode alone: the app killed while the server runs, which then answers 503, writes nothing
and acks nothing until a new app is ready.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Final, cast

import pytest

from .launcher import REPO, TsServer, launch, relaunch
from .test_records_contract import APP_DIR, _wait_for_python
from .test_waits_owner_contract import until

pytestmark = pytest.mark.contract

GROUP: Final = "automation-app-events"
UNAVAILABLE: Final = {"error": "The Python app is not running."}
RANDOM: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    r"|(?<=pollerId\\\": \\\")[A-Za-z0-9_-]{22}"
)
DATA: Final = {"sender": "Ada <ada@acme.com>", "subject": "Where is order #1?", "message_text": "SECRET-BODY-7f"}


class Broker:
    def __init__(self, node: str) -> None:
        self.process = subprocess.Popen(
            [node, "--experimental-strip-types", str(Path(__file__).with_name("app_events_broker.ts"))],
            cwd=REPO,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.info = self._hear()

    def _hear(self) -> dict[str, Any]:
        assert self.process.stdout is not None
        while True:
            line = self.process.stdout.readline()
            assert line, "the broker fake stopped"
            if line.startswith("answer "):
                return json.loads(line.removeprefix("answer "))

    def ask(self, op: str, **fields: object) -> dict[str, Any]:
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps({"op": op, **fields}) + "\n")
        self.process.stdin.flush()
        return self._hear()

    def close(self) -> None:
        if self.process.stdin is not None:
            self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()


@pytest.fixture
def broker(node: str) -> Iterator[Broker]:
    fake = Broker(node)
    yield fake
    fake.close()


class Scene:
    def __init__(self, node: str, broker: Broker, folder: Path, owner: bool) -> None:
        self.node = node
        self.broker = broker
        self.gate = folder / "finish"
        self.server: TsServer = launch(node, self._env(owner))
        self._ready()
        self.record: list[object] = []
        made = self.call("POST", "/api/bots", {"name": "Scout"})[1]["bot"]
        self.bot, self.thread = cast(str, made["id"]), cast(str, made["threadId"])
        self.gate.write_text("finish")

    def _env(self, owner: bool) -> dict[str, str]:
        return {
            "FAKE_CLAUDE_MODE": "slow",
            "FAKE_CLAUDE_SLOW_FINISH_GATE": str(self.gate),
            "OMB_COMPOSIO_BROKER_URL": self.broker.info["url"],
            "OMB_COMPOSIO_BROKER_TOKEN": self.broker.info["token"],
            "OMB_PYTHON_APP": "1",
            "OMB_PYTHON_BIN": sys.executable,
            "OMB_PYTHON_APP_DIR": str(APP_DIR),
            # TypeScript mode keeps the app on with no app-events group, so only who owns the file differs.
            "OMB_PYTHON_ROUTES": GROUP if owner else "",
        }

    def call(self, method: str, path: str, body: object = None, token: str | None = None) -> tuple[int, Any]:
        headers = {"origin": self.server.url}
        if token:
            headers["authorization"] = f"Bearer {token}"
        with self.server.client() as client:
            response = client.request(method, path, json=body, headers=headers)
        return response.status_code, response.json()

    def api(self, method: str, path: str, body: object = None) -> tuple[int, Any]:
        """A call whose answer is part of what is compared."""
        answer = self.call(method, path, body)
        self.record.append([method, path, body, answer[0], answer[1]])
        return answer

    def create(self, **trigger: object) -> dict[str, Any]:
        body = {"botId": self.bot, "prompt": "Handle it", "app": "slack", "event": "SLACK_CHANNEL_MESSAGE_RECEIVED"}
        status, answer = self.api("POST", "/api/app-triggers", {**body, **trigger})
        assert status == 201, answer
        return answer["trigger"]

    def snapshot(self) -> dict[str, Any]:
        status, answer = self.call("GET", "/api/app-triggers")
        assert status == 200, answer
        return answer

    def trigger(self, ident: str) -> dict[str, Any]:
        return next(one for one in self.snapshot()["triggers"] if one["id"] == ident)

    def deliver(self, trigger: dict[str, Any], data: object, ident: str) -> None:
        sent = self.broker.ask("deliver", triggerId=trigger["remote"]["triggerId"], data=data, id=ident)
        assert sent["status"] == 200, sent

    def collected(self) -> None:
        """Every queued event handled and acked."""
        until("the queue to be acked", lambda: self.broker.ask("state")["waiting"] == 0, 70)

    def attempt(self, ident: str) -> dict[str, Any]:
        def found() -> dict[str, Any] | None:
            return next((one for one in self.snapshot()["attempts"] if one["eventId"] == ident), None)

        return cast("dict[str, Any]", until(f"the attempt for {ident}", found, 70))

    def file(self) -> dict[str, Any]:
        return json.loads((self.server.data_dir / "app-triggers.json").read_text())

    def runs(self) -> list[dict[str, Any]]:
        return self.call("GET", "/api/routines")[1]["runs"]

    def busy(self) -> bool:
        bots = self.call("GET", "/api/bots?messages=0")[1]["bots"]
        return next(bot for bot in bots if bot["id"] == self.bot).get("busy") is True

    def settle(self) -> None:
        until(
            "the runs to end",
            lambda: not self.busy() and all(run["status"] not in ("queued", "running") for run in self.runs()),
        )

    def hold_turn(self, text: str) -> str:
        self.gate.unlink(missing_ok=True)
        dump = self.server.data_dir / "fake-claude-dump.json"
        dump.unlink(missing_ok=True)
        assert self.call("POST", f"/api/bots/{self.bot}/messages", {"text": text, "threadId": self.thread})[0] < 300

        def token() -> str:
            return json.loads(dump.read_text())["mcpConfig"]["mcpServers"]["agents"]["env"]["OMB_COMMS_TOKEN"]

        return cast(str, until("the turn's token", token))

    def finish(self) -> None:
        self.gate.write_text("finish")
        self.settle()

    def restart(self, owner: bool, kill: bool = False) -> None:
        if kill:
            self.server.process.kill()
            self.server.process.wait()
        else:
            self.server.stop()
        self.server.extra_env.update(self._env(owner))
        self.server = relaunch(self.server, self.node)
        self._ready()

    def _ready(self) -> None:
        """The app is healthy, and its automations are loaded: until then the server answers their routes 503."""
        _wait_for_python(self.server)
        until("the automations to load", lambda: self.call("GET", "/api/app-triggers")[0] == 200)

    def app_pid(self) -> int:
        return cast(int, self.call("GET", "/api/python/health")[1]["pid"])

    def seen(self) -> list[str]:
        """The answers, the chat cards, the runs and their prompts, the service's copies and the file, random values
        named by first appearance and times masked."""
        runs = sorted(
            (
                {key: run.get(key) for key in ("routineName", "prompt", "deliveryId", "status", "error", "eventSource")}
                for run in self.runs()
            ),
            key=lambda run: (str(run["routineName"]), str(run["deliveryId"]).startswith("test_"), str(run["prompt"])),
        )
        cards: list[object] = []
        for message in self.call("GET", f"/api/threads/{self.thread}/messages?limit=200")[1]["messages"]:
            card = message.get("card") or {}
            if card.get("appTriggerRequest"):
                cards.append([card.get("title"), card.get("subtitle"), card.get("undone"), card["appTriggerRequest"]])
        instances = sorted(self.broker.ask("state")["instances"], key=lambda one: json.dumps(one["config"]))
        text = (self.server.data_dir / "app-triggers.json").read_text()
        parts: list[object] = [*self.record, cards, runs, instances, text]
        names: dict[str, str] = {}
        shown: list[str] = []
        for part in parts:
            text = json.dumps(part, ensure_ascii=False)
            text = RANDOM.sub(lambda found: names.setdefault(found[0], f"#{len(names)}"), text)
            text = re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", "<time>", text)
            text = re.sub(r"1[7-9]\d{11}(?:\.\d+)?", "<ms>", text)
            text = re.sub(r"(bot|task|thread|msg|req)-[0-9a-z]{6,}-[0-9a-z]+", r"\1-<id>", text)
            shown.append(text)
        return shown

    def close(self) -> None:
        self.server.stop()
        self.server.remove()


def _lifecycle(scene: Scene) -> list[str]:
    info = scene.broker.info
    assert scene.api("GET", "/api/app-triggers")[1]["triggers"] == []
    assert scene.api("POST", "/api/app-triggers", {"botId": "nobody"})[0] == 404
    assert scene.api("POST", "/api/app-triggers", {"botId": scene.bot, "app": "slack", "name": " "})[0] == 400
    assert scene.api("PATCH", "/api/app-triggers/none", {})[0] == 404
    gmail = scene.create(
        name="Acme", app="gmail", event="GMAIL_NEW_GMAIL_MESSAGE", filter={"from": "acme.com"}, account="sales"
    )
    assert gmail["accountId"] == info["gmail"] and gmail["remote"]["state"] == "active"
    urgent = scene.create(name="Urgent", filter={"text": "urgent"}, sameConversation=True)
    again = {"botId": scene.bot, "prompt": "Handle it", "app": "slack", "event": "SLACK_CHANNEL_MESSAGE_RECEIVED"}
    assert scene.api("POST", "/api/app-triggers", {**again, "name": "Same", "filter": {"text": "urgent"}})[0] == 409
    assert scene.api("POST", "/api/app-triggers", {**again, "name": "x", "event": "NOPE"})[0] >= 400

    scene.deliver(gmail, DATA, "msg_1")
    scene.collected()
    assert scene.attempt("msg_1")["outcome"] == "started"
    scene.settle()
    scene.deliver(urgent, {"text": "lunch?", "user": "bo"}, "msg_2")
    scene.collected()
    assert scene.attempt("msg_2")["outcome"] == "filtered"

    # The person's chat holds the bot, so runs queue: events join one, and past three more are skipped.
    scene.hold_turn("Stay busy")
    for number in range(3, 7):
        scene.deliver(urgent, {"text": f"urgent {number}", "user": "ada"}, f"msg_{number}")
        scene.collected()
        scene.attempt(f"msg_{number}")
    assert scene.trigger(urgent["id"])["received"] == 4
    assert scene.api("POST", f"/api/app-triggers/{gmail['id']}/test")[0] == 202
    # Paused: its queued run is cancelled, and the service stops keeping its events.
    assert scene.api("PATCH", f"/api/app-triggers/{urgent['id']}", {"enabled": False})[0] == 200
    changes = {"enabled": True, "name": "Urgent now", "filter": {"text": "asap"}}
    assert scene.api("PATCH", f"/api/app-triggers/{urgent['id']}", changes)[0] == 200
    assert scene.api("PATCH", f"/api/app-triggers/{gmail['id']}", {"filter": {"from": "else.org"}})[0] == 200
    scene.finish()

    scene.broker.ask("queued", queued=500)
    scene.deliver(scene.trigger(urgent["id"]), {"text": "asap over the limit"}, "msg_over")
    synced = scene.api("POST", "/api/app-triggers/sync")
    assert synced[0] == 200, synced
    assert scene.trigger(urgent["id"])["skipped"]["dailyLimit"] == 1
    scene.broker.ask("queued", queued=0)

    # A bot's own chat request, then pause, Undo, delete, Undo.
    token = scene.hold_turn("Set up an automation")
    source = {"fromBotId": scene.bot, "fromThreadId": scene.thread}
    wanted = {"name": "From chat", "instructions": "Read it", "app": "slack", "event": "SLACK_CHANNEL_MESSAGE_RECEIVED"}
    asked = {**source, "action": "create", "kind": "app", "trigger": wanted}
    status, made = scene.call("POST", "/api/internal/trigger-requests", asked, token)
    assert status == 201, made
    scene.record.append(["chat create", status, made])
    pause = {**source, "action": "pause", "triggerId": made["resultId"]}
    paused = scene.call("POST", "/api/internal/trigger-requests", pause, token)
    scene.record.append(["chat pause", *paused])
    assert paused[0] == 201, paused
    for request_id in (paused[1]["requestId"], made["requestId"], made["requestId"]):
        scene.api("POST", f"/api/threads/{scene.thread}/undo", {"requestId": request_id})
    assert all(one["id"] != made["resultId"] for one in scene.file()["triggers"])
    removal = {**source, "action": "delete", "triggerId": urgent["id"]}
    removed = scene.call("POST", "/api/internal/trigger-requests", removal, token)
    scene.record.append(["chat delete", *removed])
    back = scene.api("POST", f"/api/threads/{scene.thread}/undo", {"requestId": removed[1]["requestId"]})
    assert back[0] == 200, back
    scene.finish()

    scene.broker.ask("expire", account=info["gmail"])
    until("a reconnect card", lambda: (scene.trigger(gmail["id"]).get("problem") or {}).get("kind") == "reconnect", 70)
    assert scene.api("DELETE", f"/api/app-triggers/{gmail['id']}")[0] == 200
    assert scene.api("DELETE", f"/api/app-triggers/{gmail['id']}")[0] == 404

    # A deleted bot's automations go with it.
    herald = scene.call("POST", "/api/bots", {"name": "Herald"})[1]["bot"]["id"]
    theirs = scene.create(botId=herald, name="Herald's")
    assert scene.call("DELETE", f"/api/bots/{herald}")[0] == 200
    until("the bot's automation to go", lambda: all(t["id"] != theirs["id"] for t in scene.snapshot()["triggers"]))
    until("its copy to go", lambda: len(scene.broker.ask("state")["instances"]) == 1)
    scene.settle()
    scene.collected()
    assert "SECRET-BODY-7f" not in (scene.server.data_dir / "app-triggers.json").read_text()
    return scene.seen()


def test_app_events_answer_the_same_in_typescript_and_owner_mode(node: str, tmp_path: Path) -> None:
    seen: list[list[str]] = []
    folder = tmp_path / "scene"
    for owner in (False, True):
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir()
        # A service of its own for each, so both meet the same one.
        fake = Broker(node)
        scene = Scene(node, fake, folder, owner)
        try:
            seen.append(_lifecycle(scene))
            lock = scene.server.data_dir / "python-app" / "app-triggers-owner.lock"
            assert lock.exists() is owner, "only the owner takes the lease"
            assert (f'"event": "app-events-owner", "owner": {json.dumps(owner)}') in scene.server.log_tail(400_000)
            assert (scene.server.data_dir / "app-triggers.json").stat().st_mode & 0o777 == 0o600
            assert fake.info["token"] not in (scene.server.data_dir / "app-triggers.json").read_text()
        finally:
            scene.close()
            fake.close()
    assert len(seen[1]) == len(seen[0])
    for ts, py in zip(seen[0], seen[1], strict=True):
        assert py == ts


def test_the_cursor_and_each_events_run_hold_across_owners(node: str, broker: Broker, tmp_path: Path) -> None:
    scene = Scene(node, broker, tmp_path, False)
    try:
        made = scene.create(name="Across")
        cursors: list[int] = []
        pollers: set[str] = set()
        for step, owner in enumerate((False, True, False, True, True)):
            if step:
                # Queued while the server is stopped, so the next owner is the one to collect it.
                scene.server.stop()
                scene.deliver(made, {"text": f"between {step}"}, f"between_{step}")
                scene.restart(owner, kill=False)
            scene.deliver(made, {"text": f"step {step}"}, f"step_{step}")
            scene.collected()
            scene.attempt(f"step_{step}")
            scene.settle()
            saved = scene.file()
            cursors.append(saved["cursor"])
            pollers.add(saved["pollerId"])
        assert cursors == sorted(set(cursors)), cursors
        assert len(pollers) == 1, "one poller for the service, whoever owns the file"
        outcomes = scene.file()["attempts"]
        expected = [f"step_{step}" for step in range(5)] + [f"between_{step}" for step in range(1, 5)]
        assert sorted(row["eventId"] for row in outcomes) == sorted(expected)
        assert all(row["outcome"] in ("started", "joined") for row in outcomes), outcomes
        assert scene.trigger(made["id"])["received"] == len(expected)
        prompts = "".join(run["prompt"] for run in scene.runs() if run.get("webhookId") == made["id"])
        for ident in expected:
            assert len(re.findall(rf"Event ID: {ident}\b", prompts)) == 1, "one run carried each event, once"
    finally:
        scene.close()


def test_a_killed_app_refuses_changes_and_acks_nothing_until_the_next_is_ready(
    node: str, broker: Broker, tmp_path: Path
) -> None:
    scene = Scene(node, broker, tmp_path, True)
    try:
        made = scene.create(name="While down")
        ident = made["id"]
        # A new automation is reconciled next, and the app saves that too. This pass runs after that one, and nothing
        # else is written until an event or a change: what is read now is what the app leaves.
        synced = scene.call("POST", "/api/app-triggers/sync")
        assert synced[0] == 200, synced
        before = (scene.server.data_dir / "app-triggers.json").read_bytes()
        pid = scene.app_pid()
        os.kill(pid, signal.SIGKILL)

        def refused() -> bool:
            return scene.call("PATCH", f"/api/app-triggers/{ident}", {"name": "n"}) == (503, UNAVAILABLE)

        until("a refusal", refused, 10)
        for call in (
            ("GET", "/api/app-triggers"),
            ("DELETE", f"/api/app-triggers/{ident}"),
            ("POST", "/api/app-triggers/sync"),
        ):
            # Each is checked before the next is sent. Refused, unless the new app was already there.
            answer = scene.call(*call)
            assert answer == (503, UNAVAILABLE) or answer[0] < 500, answer
            if answer[0] == 503:
                assert (scene.server.data_dir / "app-triggers.json").read_bytes() == before, (
                    "nothing writes for the app"
                )
        scene.deliver(made, {"text": "while down"}, "msg_down")
        until("a new app", lambda: scene.app_pid() != pid and scene.call("GET", "/api/app-triggers")[0] == 200)
        scene.collected()
        scene.settle()
        time.sleep(1)
        assert len([run for run in scene.runs() if run.get("webhookId") == ident]) == 1
        assert [row["eventId"] for row in scene.file()["attempts"]] == ["msg_down"]
    finally:
        scene.close()
