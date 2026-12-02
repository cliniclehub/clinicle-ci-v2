"""Waits answer the same whoever owns waits.json: the real Node server with fake engines, in TypeScript mode and
with the Python app as the owner (`OMB_PYTHON_ROUTES=automation-waits`).

A bot's turn is held open and asks for waits over the internal route with its turn's token: made, already true, refused
(a private address, a limit), listed, cancelled by the tool and by the card; then they fire and expire into the chat,
notify, and continue it. The answers, the chat's wait messages and cards, the notifications, the follow-ups and the file
are compared, ids and times masked.

Restarts: a server killed outright while an ending waits for its chat posts it once and follows it up once in whichever
mode starts next, TypeScript and the owner taking turns over the same data folder (rollback and back). Owner mode alone:
the app killed while the server runs, which then refuses waits (503) and writes nothing until a new app is ready, and
then ends them once; the server told no owner launches an app that refuses to write.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final, cast

import httpx
import pytest

from .launcher import TsServer, launch, relaunch
from .test_records_contract import APP_DIR, _wait_for_python

pytestmark = pytest.mark.contract

GROUP: Final = "automation-waits"
UUID: Final = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
ISO: Final = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z")
UNAVAILABLE: Final = {"error": "The Python app is not running."}


def _env(owner: bool, gate: Path) -> dict[str, str]:
    env = {"FAKE_CLAUDE_MODE": "slow", "FAKE_CLAUDE_SLOW_FINISH_GATE": str(gate)}
    python = {
        "OMB_PYTHON_APP": "1",
        "OMB_PYTHON_BIN": sys.executable,
        "OMB_PYTHON_APP_DIR": str(APP_DIR),
    }
    # TypeScript mode keeps the app on with no waits group, so only who owns the waits differs.
    return {**env, **python, "OMB_PYTHON_ROUTES": GROUP if owner else ""}


def until(what: str, check: Callable[[], Any], timeout: float = 45) -> Any:
    deadline = time.monotonic() + timeout
    last: object = None
    while time.monotonic() < deadline:
        try:
            last = check()
        except (OSError, KeyError, ValueError, httpx.HTTPError) as error:
            last = error
        else:
            if last:
                return last
        time.sleep(0.15)
    pytest.fail(f"timed out waiting for {what}: {last!r}")


class Scene:
    def __init__(self, node: str, folder: Path, owner: bool) -> None:
        self.node = node
        self.folder = folder
        self.gate = folder / "finish"
        self.server: TsServer = launch(node, _env(owner, self.gate))
        self.owner = owner
        _wait_for_python(self.server)
        made = self.call("POST", "/api/bots", {"name": "Scout"})
        self.bot = cast(str, made[1]["bot"]["id"])
        self.thread = cast(str, made[1]["bot"]["threadId"])
        self.record: list[object] = []

    def call(self, method: str, path: str, body: object = None, token: str | None = None) -> tuple[int, Any]:
        headers = {"origin": self.server.url}
        if token:
            headers["authorization"] = f"Bearer {token}"
        with self.server.client() as client:
            response = client.request(method, path, json=body, headers=headers)
        return response.status_code, response.json()

    def waits(self, body: object = None, token: str = "", path: str = "") -> tuple[int, Any]:
        answer = self.call("GET" if body is None else "POST", f"/api/internal/waits{path}", body, token)
        self.record.append([path or "waits", body, answer])
        return answer

    def busy(self) -> bool:
        bots = self.call("GET", "/api/bots?messages=0")[1]["bots"]
        return next(bot for bot in bots if bot["id"] == self.bot).get("busy") is True

    def hold_turn(self, text: str) -> str:
        """A turn that stays open until `finish`, and its token."""
        self.gate.unlink(missing_ok=True)
        dump = self.server.data_dir / "fake-claude-dump.json"
        dump.unlink(missing_ok=True)
        assert self.call("POST", f"/api/bots/{self.bot}/messages", {"text": text, "threadId": self.thread})[0] < 300

        def token() -> str:
            return json.loads(dump.read_text())["mcpConfig"]["mcpServers"]["agents"]["env"]["OMB_COMMS_TOKEN"]

        got = cast(str, until("the turn's token", token))
        # The app can be healthy before its waits are loaded, and until then the server answers 503. Not recorded.
        until("the waits to load", lambda: self.call("GET", "/api/internal/waits", token=got)[0] == 200)
        return got

    def finish(self) -> None:
        self.gate.write_text("finish")
        until("the turn to end", lambda: not self.busy())

    def messages(self) -> list[dict[str, Any]]:
        return self.call("GET", f"/api/threads/{self.thread}/messages?limit=100")[1]["messages"]

    def notices(self) -> list[dict[str, Any]]:
        return [message for message in self.messages() if message.get("wait")]

    def follow_ups(self, label: str) -> int:
        return sum(
            1
            for message in self.messages()
            if message.get("role") == "user" and f"[Wait finished: {label}]" in message.get("text", "")
        )

    def file(self) -> list[dict[str, Any]]:
        path = self.server.data_dir / "waits.json"
        return json.loads(path.read_text())["waits"] if path.exists() else []

    def restart(self, owner: bool, kill: bool = True) -> None:
        if kill:
            self.server.process.kill()
            self.server.process.wait()
        else:
            self.server.stop()
        self.server.extra_env.update(_env(owner, self.gate))
        self.server = relaunch(self.server, self.node)
        self.owner = owner
        _wait_for_python(self.server)

    def app_pid(self) -> int:
        return cast(int, self.call("GET", "/api/python/health")[1]["pid"])

    def seen(self) -> object:
        """What the person and the bot saw of the waits, ids and times named by first appearance."""
        shown = [
            {
                **{key: message.get(key) for key in ("role", "text", "textCode", "textParams", "wait")},
                "card": {
                    key: (message.get("card") or {}).get(key)
                    for key in ("title", "subtitle", "undone", "waitRequest", "requestId")
                },
            }
            for message in self.messages()
            if message.get("wait") or (message.get("card") or {}).get("waitRequest")
        ]
        notified = [
            {key: row.get(key) for key in ("kind", "title", "body")}
            for row in self.call("GET", "/api/notifications")[1]["notifications"]
            if row.get("kind") == "wait"
        ]
        path = self.server.data_dir / "waits.json"
        text = path.read_text() if path.exists() else None
        whole = json.dumps([self.record, shown, notified, text], ensure_ascii=False, sort_keys=True)
        names: dict[str, str] = {}
        whole = UUID.sub(lambda found: names.setdefault(found[0], f"#{len(names)}"), whole)
        whole = ISO.sub("<time>", whole.replace(str(self.folder), "<folder>"))
        whole = re.sub(r"1[7-9]\d{11}(?:\.\d+)?", "<ms>", whole)
        return json.loads(whole)

    def close(self) -> None:
        self.server.stop()
        self.server.remove()


def _lifecycle(scene: Scene) -> object:
    folder = scene.folder
    report, present, other, vanish = (folder / name for name in ("report.txt", "present.txt", "other.txt", "gone.txt"))
    present.write_text("x")
    vanish.write_text("x")
    token = scene.hold_turn("Tell me when the report is ready")

    def wait(label: str, kind: str, **more: object) -> tuple[int, Any]:
        return scene.waits({"label": label, "kind": kind, **more}, token)

    assert scene.waits(token=token)[0] == 200
    assert wait("the report", "file_exists", path=str(report), follow_up="Say the report is ready.")[0] == 201
    assert wait("present", "file_exists", path=str(present))[0] == 200
    assert wait("the other file", "file_exists", path=str(other), follow_up="Never.")[0] == 201
    assert wait("the old file", "file_missing", path=str(vanish), hours=1)[0] == 201
    assert wait("a change", "file_changed", path=str(present))[0] == 201
    assert wait("a private page", "url_contains", url="http://127.0.0.1:9/x", text="ready")[0] == 400
    # The sealed run's PATH has no `ps`: refused alike by both.
    assert wait("a program", "process_running", process="clinicle-no-such-program")[0] == 400
    assert wait("cancelled", "file_exists", path=str(folder / "never"))[0] == 201
    assert wait("me", "bot_idle", bot="Scout")[0] == 400
    assert wait("bad", "file_exists")[0] == 400
    listed = scene.waits(token=token)[1]["text"]
    program = re.search(r"- (\S+) · cancelled", listed)
    assert program
    assert scene.waits({"id": "none"}, token, "/cancel")[0] == 404
    assert scene.waits({"id": program[1]}, token, "/cancel")[0] == 200
    assert scene.waits({"id": program[1]}, token, "/cancel")[0] == 404
    for number in range(6):
        assert wait(f"filler {number}", "file_exists", path=str(folder / f"never-{number}"))[0] == 201
    assert wait("one too many", "file_exists", path=str(other))[0] == 409
    for found in re.findall(r"- (\S+) · filler", scene.waits(token=token)[1]["text"]):
        assert scene.waits({"id": found}, token, "/cancel")[0] == 200

    cards = [message for message in scene.messages() if (message.get("card") or {}).get("waitRequest")]
    assert [card["card"]["title"] for card in cards] == ["Waiting: the report", "Waiting: the other file"]
    undone = scene.call("POST", f"/api/threads/{scene.thread}/undo", {"requestId": cards[1]["card"]["requestId"]})
    scene.record.append(["undo", undone])
    again = scene.call("POST", f"/api/threads/{scene.thread}/undo", {"requestId": cards[1]["card"]["requestId"]})
    scene.record.append(["undo again", again])
    assert undone[0] == 200

    # While the chat is busy, an ending is saved and not posted.
    vanish.unlink()
    until("the ending saved", lambda: any(one.get("ending") for one in scene.file()))
    assert scene.notices() == []
    scene.finish()
    until("the notice", lambda: len(scene.notices()) == 1)
    report.write_text("done")
    other.write_text("x")
    until("the follow-up", lambda: scene.follow_ups("the report") == 1)
    until("the follow-up's turn to end", lambda: not scene.busy())
    ended = scene.call("POST", f"/api/threads/{scene.thread}/undo", {"requestId": cards[0]["card"]["requestId"]})
    scene.record.append(["undo the ended", ended])
    assert ended[0] == 409
    present.write_text("xx")
    until("the change", lambda: len(scene.notices()) == 3)
    until("the file to settle", lambda: scene.file() == [])
    time.sleep(6)
    assert len(scene.notices()) == 3
    assert scene.follow_ups("the report") == 1
    return scene.seen()


def test_waits_answer_the_same_in_typescript_and_owner_mode(node: str, tmp_path: Path) -> None:
    seen: list[object] = []
    # The same folder for both: a notification cuts its text, path and all, at a fixed length.
    folder = tmp_path / "scene"
    for owner in (False, True):
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir()
        scene = Scene(node, folder, owner)
        try:
            seen.append(_lifecycle(scene))
            lock = scene.server.data_dir / "python-app" / "waits-owner.lock"
            assert lock.exists() is owner, "only the owner takes the lease"
            assert (f'"event": "waits-owner", "owner": {json.dumps(owner)}') in scene.server.log_tail(200_000)
            assert (scene.server.data_dir / "waits.json").stat().st_mode & 0o777 == 0o600
        finally:
            scene.close()
    assert seen[1] == seen[0]


def _ends_once(scene: Scene, label: str, notices: int, before: str) -> None:
    """The ending saved before a kill: posted and followed up once by whatever started next."""
    until("the notice", lambda: len(scene.notices()) == notices)
    until("the follow-up", lambda: scene.follow_ups(label) == 1)
    assert [one["label"] for one in json.loads(before)["waits"] if one.get("ending")] == [label]
    assert [one["label"] for one in scene.file()] == [f"{label} later"]


def _ends_the_later_once(scene: Scene, label: str, notices: int) -> None:
    until("the later notice", lambda: len(scene.notices()) == notices)
    until("the later follow-up", lambda: scene.follow_ups(label) == 1)
    until("no turn", lambda: not scene.busy() and scene.file() == [])


@pytest.mark.parametrize("modes", [(False, True, False, True), (True, True, False, True)], ids=["ts-py", "py-py"])
def test_a_killed_server_ends_each_wait_once_across_owners(
    node: str, tmp_path: Path, modes: tuple[bool, bool, bool, bool]
) -> None:
    scene = Scene(node, tmp_path, modes[0])
    try:
        for step, owner in enumerate(modes[1:]):
            label = f"restart {step}"
            ready = tmp_path / f"ready-{step}"
            later = tmp_path / f"later-{step}"
            token = scene.hold_turn(f"Watch {step}")
            for name, path in ((label, ready), (f"{label} later", later)):
                body = {"label": name, "kind": "file_exists", "path": str(path), "follow_up": "Go on."}
                assert scene.waits(body, token)[0] == 201
            ready.write_text("x")
            until("the ending saved", lambda: any(one.get("ending") for one in scene.file()))
            assert len(scene.notices()) == 2 * step
            before = (scene.server.data_dir / "waits.json").read_text()
            scene.gate.write_text("finish")
            # Killed with the ending saved: whether it was posted just before or not, it is posted once in all.
            scene.restart(owner)
            _ends_once(scene, label, 2 * step + 1, before)
            # The one still open fires in the new owner, once.
            later.write_text("x")
            _ends_the_later_once(scene, f"{label} later", 2 * step + 2)
        time.sleep(6)
        assert len(scene.notices()) == 2 * (len(modes) - 1)
        for step in range(len(modes) - 1):
            assert (scene.follow_ups(f"restart {step}"), scene.follow_ups(f"restart {step} later")) == (1, 1)
        cards = [m["card"] for m in scene.messages() if (m.get("card") or {}).get("waitRequest")]
        assert {card["waitRequest"].get("settled") for card in cards} == {"fired"}
    finally:
        scene.close()


def test_a_killed_app_pauses_the_waits_and_ends_them_once(node: str, tmp_path: Path) -> None:
    scene = Scene(node, tmp_path, True)
    try:
        ready = tmp_path / "ready"
        token = scene.hold_turn("Watch the file")
        body = {"label": "the file", "kind": "file_exists", "path": str(ready), "follow_up": "Go on."}
        assert scene.waits(body, token)[0] == 201
        before = (scene.server.data_dir / "waits.json").read_bytes()
        pid = scene.app_pid()
        os.kill(pid, signal.SIGKILL)
        refused = until("a refusal", lambda: (answer := scene.waits(token=token))[0] == 503 and answer)
        assert refused[1] == UNAVAILABLE
        another = scene.waits({**body, "label": "another"}, token)
        assert another == (503, UNAVAILABLE) or another[0] == 201, another
        if another[0] == 503:
            assert (scene.server.data_dir / "waits.json").read_bytes() == before, "nothing writes in the app's place"
        until("a new app", lambda: scene.app_pid() != pid and scene.waits(token=token)[0] == 200)
        scene.finish()
        ready.write_text("x")
        until("the follow-up", lambda: scene.follow_ups("the file") == 1)
        until("the file", lambda: all(one["label"] != "the file" for one in scene.file()))
        time.sleep(6)
        assert scene.follow_ups("the file") == 1
        assert len([m for m in scene.notices() if m["text"].startswith("the file:")]) == 1
    finally:
        scene.close()
