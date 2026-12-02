"""Webhooks answer the same whoever owns webhooks.json (Slice 7e): the real Node server with fake engines, in TypeScript
mode and with the Python app as the owner (`OMB_PYTHON_ROUTES=automation-webhooks`).

Webhooks are made, listed, changed, tested, given new addresses and deleted over the API and by a bot's chat request
(with its Undo); the receiver on the second port takes deliveries of every kind: wrong secrets, bad and oversized
bodies, duplicates, filters, a captured test, chat and room posts, a paused webhook, both limits. The answers, the
messages, the runs and the file are compared, ids, secrets and times masked.

Restarts: TypeScript and the owner take turns over the same data folder, and an address, its secret and a delivery's
receipt hold across them (rollback and back). Owner mode alone: the app killed while the server runs, which then answers
503 and writes nothing until a new app is ready.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import sys
import time
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .launcher import TsServer, launch, relaunch
from .test_records_contract import APP_DIR, _wait_for_python
from .test_waits_owner_contract import until

pytestmark = pytest.mark.contract

GROUP: Final = "automation-webhooks"
UNAVAILABLE: Final = {"error": "The Python app is not running."}
RANDOM: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|wh_[A-Za-z0-9_-]{16}"
    r"|whsec_[A-Za-z0-9_-]{43}|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|(?<=\\\"sealedSecret\\\": \\\")[A-Za-z0-9+/=]+"
)


def _env(owner: bool, gate: Path) -> dict[str, str]:
    env = {"FAKE_CLAUDE_MODE": "slow", "FAKE_CLAUDE_SLOW_FINISH_GATE": str(gate)}
    python = {"OMB_PYTHON_APP": "1", "OMB_PYTHON_BIN": sys.executable, "OMB_PYTHON_APP_DIR": str(APP_DIR)}
    # TypeScript mode keeps the app on with no webhooks group, so only who owns the file differs.
    return {**env, **python, "OMB_PYTHON_ROUTES": GROUP if owner else ""}


class Scene:
    def __init__(self, node: str, folder: Path, owner: bool) -> None:
        self.node = node
        self.folder = folder
        self.gate = folder / "finish"
        self.server: TsServer = launch(node, _env(owner, self.gate))
        self._ready()
        self.record: list[object] = []
        made = self.call("POST", "/api/bots", {"name": "Scout"})[1]["bot"]
        self.bot, self.thread = cast(str, made["id"]), cast(str, made["threadId"])
        self.gate.write_text("finish")

    def call(self, method: str, path: str, body: object = None, token: str | None = None) -> tuple[int, Any]:
        headers = {"origin": self.server.url}
        if token:
            headers["authorization"] = f"Bearer {token}"
        with self.server.client() as client:
            response = client.request(method, path, json=body, headers=headers)
        return response.status_code, response.json()

    def api(self, method: str, path: str, body: object = None, token: str | None = None) -> tuple[int, Any]:
        """A call whose answer is part of what is compared."""
        answer = self.call(method, path, body, token)
        shown = answer[1]
        if path == "/api/webhooks" and method == "GET":
            shown = {key: value for key, value in shown.items() if key != "ingress"}
        self.record.append([method, path, body, answer[0], shown])
        return answer

    def create(self, **webhook: object) -> dict[str, Any]:
        status, answer = self.api("POST", "/api/webhooks", {"botId": self.bot, "prompt": "Handle it", **webhook})
        assert status == 201, answer
        return answer

    def send(
        self, url: str, body: object = None, headers: dict[str, str] | None = None, raw: bytes | None = None
    ) -> tuple[int, Any]:
        with httpx.Client(timeout=30) as client:
            content = raw if raw is not None else json.dumps(body if body is not None else {"item": 1}).encode()
            response = client.post(
                url, content=content, headers={"content-type": "application/json", **(headers or {})}
            )
        answer = (response.status_code, response.json())
        self.record.append(["send", url, len(content), headers, *answer])
        return answer

    def file(self) -> dict[str, Any]:
        path = self.server.data_dir / "webhooks.json"
        return json.loads(path.read_text()) if path.exists() else {"webhooks": [], "attempts": [], "deliveries": []}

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
        self.server.extra_env.update(_env(owner, self.gate))
        self.server = relaunch(self.server, self.node)
        self._ready()

    def _ready(self) -> None:
        """The app is healthy, and its webhooks are loaded: until then the server answers their routes 503."""
        _wait_for_python(self.server)
        until("the webhooks to load", lambda: self.call("GET", "/api/webhooks")[0] == 200)

    def app_pid(self) -> int:
        return cast(int, self.call("GET", "/api/python/health")[1]["pid"])

    def seen(self) -> list[str]:
        """The answers, the webhooks' chat lines, the runs' prompts and the file, random values named by first
        appearance and times masked."""
        path = self.server.data_dir / "webhooks.json"
        runs = sorted(
            (
                {key: run.get(key) for key in ("routineName", "prompt", "deliveryId", "status", "error", "webhookId")}
                for run in self.runs()
            ),
            key=lambda run: (str(run["routineName"]), str(run["prompt"])[-200:]),
        )
        posted: list[object] = []
        bots = self.call("GET", "/api/bots?messages=0")[1]
        threads = [task["threadId"] for bot in bots["bots"] for task in bot.get("tasks", [])]
        threads += [group["threadId"] for group in bots.get("groups", [])]
        for thread in sorted(set(threads)):
            for message in self.call("GET", f"/api/threads/{thread}/messages?limit=200")[1]["messages"]:
                card = message.get("card") or {}
                if message.get("webhookPost") or card.get("webhookRequest"):
                    posted.append([message.get("text"), card.get("title"), card.get("subtitle"), card.get("undone")])
        parts: list[object] = [*self.record, sorted(posted, key=repr), runs, path.read_text()]
        names: dict[str, str] = {}
        shown: list[str] = []
        for part in parts:
            text = json.dumps(part, ensure_ascii=False)
            text = RANDOM.sub(lambda found: names.setdefault(found[0], f"#{len(names)}"), text)
            text = re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", "<time>", text)
            text = re.sub(r"1[7-9]\d{11}(?:\.\d+)?", "<ms>", text)
            text = text.replace(self.server.url.rsplit(":", 1)[1], "<port>")
            shown.append(re.sub(r"127\.0\.0\.1:\d+", "127.0.0.1:<port>", text))
        return shown

    def close(self) -> None:
        self.server.stop()
        self.server.remove()


def _lifecycle(scene: Scene) -> list[str]:
    herald = scene.call("POST", "/api/bots", {"name": "Herald"})[1]["bot"]["id"]
    group = {
        "name": "Morning room",
        "memberIds": [scene.bot, herald],
        "setup": {"bulletin": "", "defaultResponder": {"kind": "member", "botId": scene.bot}},
    }
    room = scene.call("POST", "/api/groups", group)[1]["group"]["id"]

    assert scene.api("POST", "/api/webhooks", {"name": "", "prompt": "", "botId": scene.bot})[0] == 400
    assert scene.api("POST", "/api/webhooks", {"name": "x", "prompt": "", "botId": "nobody"})[0] == 400
    assert scene.api("POST", "/api/webhooks", {"name": "x"})[0] == 400
    plain = scene.create(name="Plain", maxPendingRuns=50)
    url = plain["credential"]["url"]
    assert scene.send(url, {"item": 1}, {"idempotency-key": "one"})[0] == 202
    assert scene.send(url, {"item": 1}, {"idempotency-key": "one"})[1]["duplicate"] is True
    endpoint, secret = plain["credential"]["endpointUrl"], plain["credential"]["secret"]
    assert scene.send(endpoint, {"task": "bearer"}, {"authorization": f"Bearer {secret}"})[0] == 202
    for _ in range(3):
        assert scene.send(f"{endpoint}/whsec_wrong")[0] == 401
    assert scene.send(f"{endpoint.rsplit('/', 1)[0]}/wh_unknown/x")[0] == 401
    assert scene.send(url, raw=b"{not json")[0] == 400
    assert scene.send(url, raw=b"x" * (256 * 1024 + 1))[0] == 413
    form = {"content-type": "application/x-www-form-urlencoded"}
    assert scene.send(url, raw=b"a=1&b=two", headers=form)[0] == 202
    scene.settle()

    filtered = scene.create(name="Filtered", eventTypes=["issues"], payloadFilter={"action": "opened"})
    to = filtered["credential"]["url"]
    assert scene.send(to, {"action": "opened"})[1]["ignored"] is True
    assert scene.send(to, {"action": "closed"}, {"x-github-event": "issues"})[1]["ignored"] is True
    accepted = {"x-github-event": "issues", "x-github-delivery": "g-1"}
    assert "runId" in scene.send(to, {"action": "Opened "}, accepted)[1]
    ident = filtered["webhook"]["id"]
    assert scene.api("POST", f"/api/webhooks/{ident}/test", {"anything": True})[0] == 202
    scene.settle()

    pending = scene.create(name="Capture", enabled=False, verificationPending=True)
    assert scene.send(pending["credential"]["url"], {"sample": 1})[1]["captured"] is True
    assert scene.send(pending["credential"]["url"], {"sample": 2})[0] == 409

    chat = scene.create(name="Chat", delivery="post", prompt="")
    assert scene.send(chat["credential"]["url"], {"text": "posted to chat"})[0] == 202
    assert scene.send(chat["credential"]["url"], {"count": 2})[0] == 202
    spoken = scene.create(name="Room", delivery="post", groupId=room, prompt="")
    first = scene.send(spoken["credential"]["url"], {"text": "to the room"}, {"idempotency-key": "r-1"})
    assert first[0] == 202 and first[1]["duplicate"] is False
    assert scene.send(spoken["credential"]["url"], {"text": "again"}, {"idempotency-key": "r-1"})[1]["duplicate"]
    assert scene.send(spoken["credential"]["url"], {"voiceNote": 7})[0] >= 400
    assert scene.api("POST", f"/api/webhooks/{spoken['webhook']['id']}/test", {})[0] == 400

    # Both limits: the person's chat holds the bot, so runs queue.
    scene.hold_turn("Stay busy")
    narrow = scene.create(name="Narrow", maxPendingRuns=1)
    assert scene.send(narrow["credential"]["url"], {"n": 1})[0] == 202
    assert scene.send(narrow["credential"]["url"], {"n": 2})[0] == 429
    rated = scene.create(name="Rated", maxPendingRuns=50)
    for number in range(10):
        assert scene.send(rated["credential"]["url"], {"n": number})[0] == 202
    assert scene.send(rated["credential"]["url"], {"n": 10})[0] == 429
    # Paused: its queued runs are cancelled, and its deliveries refused.
    narrow_id, rated_id = narrow["webhook"]["id"], rated["webhook"]["id"]
    assert scene.api("PATCH", f"/api/webhooks/{narrow_id}", {"enabled": False})[0] == 200
    assert scene.send(narrow["credential"]["url"], {"n": 3})[0] == 409
    assert scene.api("DELETE", f"/api/webhooks/{rated_id}")[0] == 200
    assert scene.api("DELETE", f"/api/webhooks/{rated_id}")[0] == 404
    assert scene.send(rated["credential"]["url"])[0] == 401
    scene.finish()

    plain_id = plain["webhook"]["id"]
    assert scene.api("GET", f"/api/webhooks/{plain_id}/address")[1]["credential"]["secret"] == secret
    rotated = scene.api("POST", f"/api/webhooks/{plain_id}/rotate")[1]["credential"]
    assert rotated["secret"] != secret and scene.send(url)[0] == 401
    assert scene.send(rotated["url"], {"after": "rotate"})[0] == 202
    assert scene.api("PATCH", f"/api/webhooks/{plain_id}", {"name": "Renamed", "maxPendingRuns": None})[0] == 200
    assert scene.api("PATCH", f"/api/webhooks/{plain_id}", {"maxPendingRuns": 0})[0] == 400
    assert scene.api("PATCH", "/api/webhooks/none", {})[0] == 404
    assert scene.api("GET", "/api/webhooks/none/address")[0] == 404
    scene.settle()

    # A bot's own chat request, its address in the answer, then Undo (and Undo again).
    token = scene.hold_turn("Set up an automation")
    source = {"fromBotId": scene.bot, "fromThreadId": scene.thread}
    asked = {
        **source,
        "action": "create",
        "kind": "webhook",
        "webhook": {"name": "From chat", "instructions": "Read it"},
    }
    status, made = scene.call("POST", "/api/internal/trigger-requests", asked, token)
    assert status == 201 and made["address"]["url"], made
    scene.record.append(["chat create", status, made])
    same = scene.call("POST", "/api/internal/trigger-requests", asked, token)
    assert same[0] == 409
    scene.record.append(["chat duplicate", *same])
    query = f"fromBotId={scene.bot}&fromThreadId={scene.thread}&triggerId={made['resultId']}&includeAddress=1"
    listing = f"/api/internal/triggers?{query}"
    assert scene.call("GET", listing, token=token)[1]["trigger"]["address"] == made["address"]
    pause = {**source, "action": "pause", "triggerId": made["resultId"]}
    paused = scene.call("POST", "/api/internal/trigger-requests", pause, token)
    scene.record.append(["chat pause", *paused])
    assert paused[0] == 201, paused
    for request_id in (paused[1]["requestId"], made["requestId"], made["requestId"]):
        scene.api("POST", f"/api/threads/{scene.thread}/undo", {"requestId": request_id})
    assert all(one["id"] != made["resultId"] for one in scene.file()["webhooks"])
    removal = {**source, "action": "delete", "triggerId": plain_id}
    removed = scene.call("POST", "/api/internal/trigger-requests", removal, token)
    scene.record.append(["chat delete", *removed])
    back = scene.api("POST", f"/api/threads/{scene.thread}/undo", {"requestId": removed[1]["requestId"]})
    assert back[0] == 200, back
    scene.finish()
    assert scene.send(rotated["url"], {"after": "restore"})[0] == 202
    scene.settle()

    # A deleted bot's webhooks go with it.
    assert scene.call("DELETE", f"/api/bots/{herald}")[0] == 200
    gone = scene.api("GET", "/api/webhooks")[1]
    assert {one["name"] for one in gone["webhooks"]} >= {"Renamed", "Filtered"}
    return scene.seen()


def test_webhooks_answer_the_same_in_typescript_and_owner_mode(node: str, tmp_path: Path) -> None:
    seen: list[list[str]] = []
    folder = tmp_path / "scene"
    for owner in (False, True):
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir()
        scene = Scene(node, folder, owner)
        try:
            seen.append(_lifecycle(scene))
            lock = scene.server.data_dir / "python-app" / "webhooks-owner.lock"
            assert lock.exists() is owner, "only the owner takes the lease"
            assert (f'"event": "webhooks-owner", "owner": {json.dumps(owner)}') in scene.server.log_tail(400_000)
            assert (scene.server.data_dir / "webhooks.json").stat().st_mode & 0o777 == 0o600
            assert (scene.server.data_dir / "webhook-key").stat().st_mode & 0o777 == 0o600
        finally:
            scene.close()
    assert len(seen[1]) == len(seen[0])
    for ts, py in zip(seen[0], seen[1], strict=True):
        assert py == ts


def test_an_address_and_its_receipts_hold_across_owners(node: str, tmp_path: Path) -> None:
    scene = Scene(node, tmp_path, False)
    try:
        made: list[tuple[str, str, str]] = []
        for step, owner in enumerate((False, True, False, True, True)):
            if step:
                scene.restart(owner, kill=step % 2 == 0)
            # Every webhook made so far: same secret, and its earlier delivery is a duplicate of the same run.
            for ident, url, run in made:
                assert scene.call("GET", f"/api/webhooks/{ident}/address")[1]["credential"]["url"] == url
                again = scene.send(url, {}, {"idempotency-key": ident})
                assert again == (202, {"accepted": True, "runId": run, "deliveryId": ident, "duplicate": True})
            one = scene.create(name=f"step {step}")
            ident, url = one["webhook"]["id"], one["credential"]["url"]
            first = scene.send(url, {}, {"idempotency-key": ident})
            assert first[0] == 202 and first[1]["duplicate"] is False
            made.append((ident, url, first[1]["runId"]))
            scene.settle()
        assert len(scene.file()["webhooks"]) == 5
        ran = [run["webhookId"] for run in scene.runs() if run.get("webhookId")]
        assert sorted(ran) == sorted(ident for ident, _, _ in made), "one run each, across every owner"
    finally:
        scene.close()


def test_a_killed_app_refuses_webhooks_until_the_next_is_ready(node: str, tmp_path: Path) -> None:
    scene = Scene(node, tmp_path, True)
    try:
        one = scene.create(name="While down")
        url, ident = one["credential"]["url"], one["webhook"]["id"]
        before = (scene.server.data_dir / "webhooks.json").read_bytes()
        pid = scene.app_pid()
        os.kill(pid, signal.SIGKILL)

        def refused() -> bool:
            return scene.send(url, {}, {"idempotency-key": "down"}) == (503, UNAVAILABLE)

        # A delivery that arrived before the server saw the exit may have been accepted by neither: only 503 or 202.
        until("a refusal", refused, 10)
        for call in (
            ("GET", "/api/webhooks", None),
            ("PATCH", f"/api/webhooks/{ident}", {"enabled": False}),
            ("POST", "/api/webhooks", {"name": "n", "prompt": "", "botId": scene.bot}),
        ):
            # Each is checked before the next is sent, so a new app's writes are not blamed on an earlier refusal.
            answer = scene.call(*call)
            assert answer == (503, UNAVAILABLE) or answer[0] < 300, answer
            if answer[0] == 503:
                assert (scene.server.data_dir / "webhooks.json").read_bytes() == before, "nothing writes for the app"
        until("a new app", lambda: scene.app_pid() != pid and scene.call("GET", "/api/webhooks")[0] == 200)
        sent = scene.send(url, {}, {"idempotency-key": "down"})
        assert sent[0] == 202, sent
        scene.settle()
        time.sleep(1)
        assert len([run for run in scene.runs() if run.get("webhookId") == ident]) == 1
    finally:
        scene.close()
