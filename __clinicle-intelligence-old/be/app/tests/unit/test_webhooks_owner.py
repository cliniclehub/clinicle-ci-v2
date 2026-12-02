"""The webhooks' owner (automation/webhooks_owner.py, webhooks_store.py) over a stand-in host socket: refused unless the
app was launched as the owner and the server asks; loaded first; the owner's lease; nothing written once the server is
gone; a save that fails; the questions; a room record sent twice; the key file never read; and the file read as
TypeScript reads it. Byte parity with TypeScript's manager is tests/crosslang/test_webhooks_parity.py."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest
from starlette.requests import Request

from clinicle_app.automation import webhooks_owner
from clinicle_app.automation.webhooks_owner import NO_LEASE, NOT_OWNER, WebhooksOwnerEndpoint
from clinicle_app.automation.webhooks_store import UNREADABLE, parse_state, read_state
from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase.write_routes import WriterLease
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import HandshakeError, build_services, parse_handshake

SERVER = Principal(
    kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0, trust="service", internal=True
)
FORWARDED = Principal(kind="loopback", scopes=("admin",), request_id="rid-2", issued_at_ms=0, trust="service")
NOW = 1_700_000_000_000


def hook(ident: str = "w1", **over: object) -> dict[str, object]:
    return {
        "id": ident,
        "endpointId": f"wh_{ident}",
        "name": "n",
        "prompt": "p",
        "botId": "b1",
        "runOn": "maus",
        "enabled": True,
        "createdAt": NOW,
        "updatedAt": NOW,
        "deliveryCount": 0,
        "secretHash": "a" * 64,
        **over,
    }


def seed(folder: Path, *webhooks: dict[str, object], **lists: object) -> Path:
    path = folder / "webhooks.json"
    whole = {"version": 1, "webhooks": list(webhooks), "deliveries": [], **lists}
    path.write_text(json.dumps(whole, indent=2))
    return path


class Host(HostClient):
    """The server's answers by question; a callable is called with the question."""

    def __init__(self, **answers: object) -> None:
        super().__init__("/nowhere", b"")
        self.answers = {f"/v1/auto-hook-{key.replace('_', '-')}": value for key, value in answers.items()}
        self.asked: list[tuple[str, dict[str, object]]] = []

    async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        self.asked.append((path.removeprefix("/v1/auto-hook-"), json.loads(json.dumps(question))))
        answer = self.answers.get(path)
        if callable(answer):
            answer = cast(Callable[[dict[str, object]], object], answer)(question)
        if answer is None:
            raise HostError(f"the server did not answer {path}")
        return cast("dict[str, object]", answer)


RUN = {"bot_state": {"state": "ready"}, "find_run": {"run": None}, "pending_runs": {"pending": 0}}


def request(op: str, body: object, principal: object = SERVER, method: str = "POST", gone: bool = False) -> Request:
    sent = False
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw, "more_body": False}
        if gone:
            return {"type": "http.disconnect"}
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    scope = {
        "type": "http",
        "method": method,
        "path": f"/internal/auto-hook/{op}",
        "path_params": {"op": op},
        "headers": [],
        "query_string": b"",
        "state": {"principal": principal},
    }
    return Request(scope, receive)


def owner(folder: Path, host: Host | None = None, **over: Any) -> WebhooksOwnerEndpoint:
    return WebhooksOwnerEndpoint(data_dir=folder, host=host or Host(), owner=True, log=lambda _: None, **over)


def call(endpoint: WebhooksOwnerEndpoint, op: str, body: object, **over: Any) -> tuple[int, Any]:
    async def run() -> tuple[int, Any]:
        response = await endpoint.respond(request(op, body, **over))
        return response.status_code, json.loads(bytes(response.body))

    return asyncio.run(run())


def loaded(folder: Path, host: Host | None = None) -> WebhooksOwnerEndpoint:
    endpoint = owner(folder, host)
    assert call(endpoint, "load", {"now": NOW})[0] == 200
    return endpoint


def delivery(ident: str = "w1", **over: object) -> dict[str, object]:
    return {
        "id": ident,
        "endpointId": f"wh_{ident}",
        "byPerson": False,
        "again": False,
        "requested": "d1",
        "freshId": "fresh",
        "now": NOW,
        "filter": None,
        "event": {"deliveryId": "d1", "preview": "{}"},
        "canRoom": True,
        "inFlight": False,
        **over,
    }


@pytest.mark.parametrize(
    ("over", "status", "answer"),
    [
        ({"principal": FORWARDED}, 403, {"error": "only the server changes the webhooks"}),
        ({"principal": None}, 403, {"error": "only the server changes the webhooks"}),
        ({"method": "GET"}, 405, {"error": "method not allowed"}),
    ],
)
def test_only_the_server_asks(tmp_path: Path, over: dict[str, Any], status: int, answer: object) -> None:
    seed(tmp_path, hook())
    assert call(owner(tmp_path), "load", {"now": NOW}, **over) == (status, answer)
    assert not (tmp_path / "python-app").exists()


def test_an_app_not_launched_as_the_owner_reads_and_writes_nothing(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    for endpoint in (
        WebhooksOwnerEndpoint(data_dir=tmp_path, host=Host(), owner=False),
        WebhooksOwnerEndpoint(data_dir=tmp_path, host=None, owner=True),
    ):
        assert call(endpoint, "load", {"now": NOW}) == (403, NOT_OWNER)
    assert path.read_bytes() == before and not (tmp_path / "python-app").exists()


@pytest.mark.parametrize(
    ("op", "body", "status"),
    [
        ("nope", {}, 404),
        ("load", b"not json", 400),
        ("load", [], 400),
        ("load", {}, 400),
        ("load", {"now": True}, 400),
        ("deliver", {**delivery(), "byPerson": 1}, 400),
        ("remove", {"id": 1, "now": NOW}, 400),
        ("remove", {"id": "w1", "now": NOW}, 409),
    ],
)
def test_an_operation_it_cannot_take_changes_nothing(tmp_path: Path, op: str, body: object, status: int) -> None:
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    assert call(owner(tmp_path), op, body)[0] == status
    assert path.read_bytes() == before


def test_a_load_answers_the_records_as_the_file_holds_them(tmp_path: Path) -> None:
    seed(tmp_path, hook(maxPendingRuns=99, extra=1))
    status, reply = call(owner(tmp_path), "load", {"now": NOW})
    assert status == 200 and reply["unreadable"] is False and reply["attempts"] == []
    assert reply["webhooks"] == [hook()]


@pytest.mark.parametrize(
    "text",
    [
        "",
        "[]",
        "null",
        "{",
        '{"version":2,"webhooks":[],"deliveries":[]}',
        '{"version":1,"webhooks":[]}',
        "[" * 100_000,
    ],
)
def test_an_unreadable_file_is_never_overwritten(tmp_path: Path, text: str) -> None:
    path = tmp_path / "webhooks.json"
    path.write_text(text)
    endpoint = owner(tmp_path)
    reply = call(endpoint, "load", {"now": NOW})[1]
    assert (reply["unreadable"], reply["webhooks"]) == (True, [])
    refused = call(endpoint, "create", {"record": hook()})[1]
    assert refused["failed"] == {"status": 503, "message": UNREADABLE}
    assert path.read_text() == text


def test_a_missing_file_is_empty_and_a_folder_there_is_unreadable(tmp_path: Path) -> None:
    assert read_state(tmp_path / "webhooks.json", NOW).unreadable is False
    (tmp_path / "webhooks.json").mkdir()
    assert read_state(tmp_path / "webhooks.json", NOW).unreadable is True
    assert parse_state('﻿{"version":1,"webhooks":[],"deliveries":[]}', NOW).unreadable is False


def test_the_file_is_private_and_the_key_is_never_read(tmp_path: Path) -> None:
    # A key nobody may read: an owner that opened it would fail.
    key = tmp_path / "webhook-key"
    key.write_text("k")
    key.chmod(0)
    endpoint = loaded(tmp_path)
    assert call(endpoint, "create", {"record": hook(sealedSecret="sealed")})[0] == 200
    rotated = {"id": "w1", "secretHash": "b" * 64, "sealedSecret": "other", "now": NOW}
    assert call(endpoint, "rotate", rotated)[1]["result"].get("secretHash") is None
    assert (tmp_path / "webhooks.json").stat().st_mode & 0o777 == 0o600
    assert os.stat(key).st_mode & 0o777 == 0


def test_a_record_the_file_cannot_hold_is_not_saved(tmp_path: Path) -> None:
    endpoint = loaded(tmp_path)
    assert call(endpoint, "create", {"record": hook(secretHash="plain-secret")})[0] == 500
    assert not (tmp_path / "webhooks.json").exists()


def test_a_run_is_enqueued_before_its_receipt_is_saved(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    seen: list[object] = []

    def enqueue(_: object) -> object:
        seen.append(json.loads(path.read_text())["deliveries"])
        return {"run": "run-1"}

    endpoint = loaded(tmp_path, Host(**RUN, enqueue=enqueue))
    reply = call(endpoint, "deliver", delivery())[1]
    assert reply["result"] == {"runId": "run-1", "deliveryId": "d1", "duplicate": False}
    assert seen == [[]]
    assert json.loads(path.read_text())["deliveries"] == [{"key": "wh_w1:d1", "runId": "run-1", "at": NOW}]
    assert [frame["kind"] for frame in reply["frames"]] == ["webhook.attempt", "webhook"]


def test_the_questions_carry_no_argument_of_the_apps_but_a_restored_bot(tmp_path: Path) -> None:
    seed(tmp_path, hook())
    host = Host(**RUN, enqueue={"run": "r"}, cancel_queued={})
    endpoint = loaded(tmp_path, host)
    call(endpoint, "deliver", delivery())
    call(endpoint, "remove", {"id": "w1", "now": NOW})
    call(endpoint, "restore", {"id": "w1", "now": NOW})
    assert host.asked == [
        ("bot-state", {}),
        ("find-run", {}),
        ("pending-runs", {}),
        ("enqueue", {}),
        ("cancel-queued", {"webhookId": "w1"}),
        ("bot-state", {"botId": "b1"}),
    ]


def test_a_callback_that_threw_is_recorded_and_answered(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    threw = {"threw": {"message": "The assigned MAUS no longer exists", "status": 410}}
    reply = call(loaded(tmp_path, Host(**RUN, enqueue=threw)), "deliver", delivery())[1]
    assert reply["failed"] == {"message": "The assigned MAUS no longer exists", "status": 410, "question": True}
    saved = json.loads(path.read_text())
    assert [(row["outcome"], row["statusCode"]) for row in saved["attempts"]] == [("rejected", 410)]
    assert saved["deliveries"] == [] and reply["attempts"] == saved["attempts"]


@pytest.mark.parametrize(
    "answers",
    [
        {},
        {"bot_state": {}},
        {**RUN, "pending_runs": {"pending": "0"}},
        {**RUN, "pending_runs": {"pending": True}},
        {**RUN, "find_run": {}},
        {**RUN, "enqueue": {}},
    ],
)
def test_a_question_the_server_does_not_answer_ends_the_operation(tmp_path: Path, answers: dict[str, object]) -> None:
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    assert call(loaded(tmp_path, Host(**answers)), "deliver", delivery())[0] == 500
    assert path.read_bytes() == before


def test_a_delivery_for_another_endpoint_is_refused(tmp_path: Path) -> None:
    seed(tmp_path, hook())
    reply = call(loaded(tmp_path), "deliver", delivery(endpointId="wh_other"))[1]
    assert reply["failed"]["status"] == 401


def test_a_room_record_sent_again_is_recorded_once(tmp_path: Path) -> None:
    path = seed(tmp_path, hook(delivery="post", groupId="g1"))
    done: dict[str, object] = {
        "id": "w1",
        "endpointId": "wh_w1",
        "deliveryId": "d1",
        "at": NOW,
        "now": NOW + 5,
        "event": {},
        "ok": True,
        "snapshot": hook(),
        "threadId": "rt",
        "attachments": 1,
    }
    endpoint = loaded(tmp_path)
    first = call(endpoint, "room-done", done)[1]["result"]
    # A new app, as after one that died before its answer arrived.
    assert endpoint.lease is not None
    endpoint.lease.release()
    again = call(loaded(tmp_path), "room-done", {**done, "now": NOW + 9})[1]
    assert again["result"] == first and again["frames"] == []
    saved = json.loads(path.read_text())
    assert (len(saved["deliveries"]), len(saved["attempts"]), saved["webhooks"][0]["deliveryCount"]) == (1, 1, 1)


def test_a_failed_save_says_so_and_sends_every_attempt(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    endpoint = loaded(tmp_path, Host(**RUN, enqueue={"run": "r"}))
    before = path.read_bytes()
    tmp_path.chmod(0o500)
    try:
        reply = call(endpoint, "deliver", delivery())[1]
    finally:
        tmp_path.chmod(0o700)
    assert reply["failed"] == {"message": "EACCES: webhooks.json could not be saved", "code": "EACCES"}
    # In memory as TypeScript leaves it: the receipt's attempt and the refusal.
    assert [row["outcome"] for row in reply["attempts"]] == ["accepted", "rejected"]
    assert path.read_bytes() == before


def blocked(path: Path) -> Callable[[], None]:
    """A folder where the file goes: no rename can replace it, whoever runs the test. The answer puts the file back."""
    held = path.read_bytes()
    path.unlink()
    path.mkdir()

    def unblock() -> None:
        path.rmdir()
        path.write_bytes(held)

    return unblock


def records(reply: dict[str, Any]) -> str:
    """The webhooks as the reply holds them, each one's key order included."""
    return json.dumps(reply["webhooks"])


def in_use(folder: Path) -> Path:
    """One webhook in use, as one from before secrets were kept, and one deleted that can still be restored."""
    return seed(folder, hook(delivery="post"), deleted=[{"at": NOW, "webhook": hook("w2")}])


def saved_by_the_next(endpoint: WebhooksOwnerEndpoint, path: Path) -> dict[str, Any]:
    """The file as the next save of anything writes it."""
    refusal = {"id": "w1", "status": 400, "reason": "later", "event": {}, "now": NOW + 2}
    assert "failed" not in call(endpoint, "rejected", refusal)[1]
    return json.loads(path.read_text())


PATCH = {"id": "w1", "assign": {"name": "other", "updatedAt": NOW + 1}, "thenDrop": ["delivery"], "cancel": False}
ADOPT = {"id": "w1", "drop": ["delivery"], "assign": {"name": "theirs", "updatedAt": NOW + 1}, "unset": ["groupId"]}
ROTATION = {"id": "w1", "secretHash": "b" * 64, "sealedSecret": "other", "now": NOW + 1}


@pytest.mark.parametrize(
    ("op", "body"),
    [
        ("rotate", ROTATION),
        ("create", {"record": hook("w3")}),
        ("adopt", {"record": hook("w3", enabled=False)}),
        ("adopt", {"patch": ADOPT}),
        ("update", {"patch": PATCH}),
        ("restore", {"id": "w2", "now": NOW + 1}),
    ],
)
def test_a_change_that_cannot_be_saved_is_not_made(tmp_path: Path, op: str, body: dict[str, object]) -> None:
    path = in_use(tmp_path)
    endpoint = loaded(tmp_path, Host(bot_state={"state": "ready"}))
    before = call(endpoint, "load", {"now": NOW})[1]
    unblock = blocked(path)
    reply = call(endpoint, op, body)[1]
    unblock()
    assert "failed" in reply and reply["frames"] == []
    assert records(reply) == records(before)
    written = saved_by_the_next(endpoint, path)
    assert json.dumps(written["webhooks"]) == records(before)
    assert [entry["webhook"]["id"] for entry in written["deleted"]] == ["w2"]


def test_a_change_given_up_while_it_saves_is_not_made(tmp_path: Path) -> None:
    path = in_use(tmp_path)
    before = path.read_bytes()
    gone = threading.Event()

    def answered(_: object) -> object:
        gone.set()
        return {"state": "ready"}

    endpoint = owner(tmp_path, Host(bot_state=answered), parent_gone=gone)
    start = call(endpoint, "load", {"now": NOW})[1]
    reply = call(endpoint, "restore", {"id": "w2", "now": NOW + 1})[1]
    assert reply["failed"]["code"] == "not-committed"
    assert records(reply) == records(start) and path.read_bytes() == before


@pytest.mark.parametrize(
    ("op", "body"),
    [
        ("update", {"patch": {"id": "w1", "assign": {"enabled": False, "updatedAt": NOW + 1}, "cancel": True}}),
        ("remove", {"id": "w1", "now": NOW + 1}),
    ],
)
def test_a_pause_or_a_delete_that_cannot_be_saved_stays(tmp_path: Path, op: str, body: dict[str, object]) -> None:
    path = in_use(tmp_path)
    endpoint = loaded(tmp_path, Host(cancel_queued={}))
    unblock = blocked(path)
    reply = call(endpoint, op, body)[1]
    unblock()
    assert "failed" in reply
    assert [(row["id"], row["enabled"]) for row in reply["webhooks"]] == ([("w1", False)] if op == "update" else [])


def test_the_lease_is_one_processs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(webhooks_owner, "LEASE_WAIT_S", 0.3)
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    other = WriterLease(tmp_path / "python-app" / "webhooks-owner.lock")
    assert other.take()
    endpoint = owner(tmp_path)
    assert call(endpoint, "load", {"now": NOW}) == (503, NO_LEASE)
    other.release()
    assert call(endpoint, "load", {"now": NOW})[0] == 200
    assert path.read_bytes() == before


def test_nothing_is_written_once_the_server_is_gone_or_stopped_waiting(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    gone = threading.Event()

    def answered(_: object) -> object:
        gone.set()
        return {"run": "r"}

    endpoint = owner(tmp_path, Host(**RUN, enqueue=answered), parent_gone=gone)
    assert call(endpoint, "load", {"now": NOW})[0] == 200
    assert call(endpoint, "deliver", delivery())[1]["failed"]["code"] == "not-committed"
    assert path.read_bytes() == before
    assert call(endpoint, "load", {"now": NOW}) == (503, NO_LEASE)
    assert endpoint.lease is not None
    endpoint.lease.release()
    waiting = loaded(tmp_path)
    assert call(waiting, "create", {"record": hook("w2")}, gone=True)[0] == 503
    assert path.read_bytes() == before
    assert sorted(file.name for file in tmp_path.iterdir()) == ["python-app", "webhooks.json"]


def given_up(endpoint: WebhooksOwnerEndpoint, op: str, body: object, when: threading.Event) -> int:
    """An operation whose request the server gives up on once `when` is set, part way through it."""
    asked = request(op, body)
    first = asked.receive
    sent = False

    async def receive() -> Any:
        nonlocal sent
        if sent and when.is_set():
            return {"type": "http.disconnect"}
        sent = True
        return await first()

    return asyncio.run(endpoint.respond(Request(asked.scope, receive))).status_code


TAKEN_AWAY = [
    ("remove-bot", {"botId": "b1"}, lambda saved: saved["webhooks"] == []),
    ("remove", {"id": "w1", "now": NOW}, lambda saved: saved["webhooks"] == []),
    (
        "update",
        {"patch": {"id": "w1", "assign": {"enabled": False}, "cancel": True}},
        lambda saved: saved["webhooks"][0]["enabled"] is False,
    ),
]


@pytest.mark.parametrize("lost", ["unanswered", "given up"])
@pytest.mark.parametrize(("op", "body", "taken"), TAKEN_AWAY, ids=[one[0] for one in TAKEN_AWAY])
def test_what_a_lost_operation_took_away_is_written_at_the_next_load(
    tmp_path: Path, op: str, body: dict[str, object], taken: Callable[[Any], bool], lost: str
) -> None:
    path = seed(tmp_path, hook())
    before = path.read_bytes()
    asked = threading.Event()

    def cancel(_: object) -> object:
        asked.set()
        return None if lost == "unanswered" else {}

    endpoint = loaded(tmp_path, Host(cancel_queued=cancel))
    assert path.read_bytes() == before
    if lost == "unanswered":
        assert call(endpoint, op, body)[0] == 500
    else:
        given_up(endpoint, op, body, asked)
    assert path.read_bytes() == before
    # The server reads the records again, then sends a kept operation again, which finds nothing left to do.
    assert call(endpoint, "load", {"now": NOW})[0] == 200
    if op == "remove-bot":
        assert call(endpoint, op, body)[1]["result"] is None
    assert taken(json.loads(path.read_text()))


def test_a_later_load_that_cannot_be_saved_still_hands_over_the_records(tmp_path: Path) -> None:
    path = seed(tmp_path, hook())
    endpoint = loaded(tmp_path)
    before = path.read_bytes()
    tmp_path.chmod(0o500)
    try:
        status, reply = call(endpoint, "load", {"now": NOW})
    finally:
        tmp_path.chmod(0o700)
    assert status == 200 and reply["webhooks"] == [hook()] and reply["attempts"] == []
    assert reply["failed"]["code"] == "EACCES" and path.read_bytes() == before


def test_the_launch_line_names_the_owner(tmp_path: Path) -> None:
    line: dict[str, object] = {"v": 1, "key": "00" * 32, "socket": "/s", "host": "/h"}
    assert parse_handshake(json.dumps(line)).webhooks_owner == "here"
    with pytest.raises(HandshakeError):
        parse_handshake(json.dumps({**line, "webhooksOwner": "yes"}))
    for sent, owns in (({}, False), ({"webhooksOwner": "app"}, True), ({"groups": ["automation-webhooks"]}, False)):
        services = build_services(AppSettings(data_dir=tmp_path), parse_handshake(json.dumps({**line, **sent})))
        assert services.webhooks_owner is not None and services.webhooks_owner.owner is owns
