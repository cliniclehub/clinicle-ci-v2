"""The app events' owner (automation/app_events_owner.py, app_events_store.py) over a stand-in host socket: refused
unless the app was launched as the owner and the server asks; loaded first; the owner's lease; nothing written once the
server is gone; the cursor moved only once the batch is saved; the questions; a batch cut short; and the file read as
TypeScript reads it. Byte parity with TypeScript's manager is tests/crosslang/test_app_events_parity.py."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

import pytest
from starlette.requests import Request

from clinicle_app.automation import app_events_owner
from clinicle_app.automation.app_events_owner import NO_LEASE, NOT_OWNER, AppEventsOwnerEndpoint
from clinicle_app.automation.app_events_store import DEPTH_MAX, parse_state, read_state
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
POLLER = "poller-of-the-server"


def trigger(ident: str = "t1", **over: object) -> dict[str, object]:
    return {
        "id": ident,
        "name": "n",
        "prompt": "p",
        "botId": "b1",
        "runOn": "maus",
        "enabled": True,
        "app": "slack",
        "appName": "Slack",
        "event": "SLACK_MESSAGE",
        "eventName": "New message",
        "delivery": "instant",
        "accountId": "ca_1",
        "config": {},
        "remote": {"triggerId": f"ti_{ident}", "state": "active"},
        "received": 0,
        "filtered": 0,
        "createdAt": NOW,
        "updatedAt": NOW,
        **over,
    }


def seed(folder: Path, *triggers: dict[str, object], **over: object) -> Path:
    path = folder / "app-triggers.json"
    whole = {"version": 1, "pollerId": "poller-1", "cursor": 3, "triggers": list(triggers), **over}
    path.write_text(json.dumps(whole, indent=2))
    return path


class Host(HostClient):
    """The server's answers by question; a callable is called with the question."""

    def __init__(self, **answers: object) -> None:
        super().__init__("/nowhere", b"")
        self.answers = {f"/v1/auto-app-{key.replace('_', '-')}": value for key, value in answers.items()}
        self.asked: list[tuple[str, dict[str, object]]] = []

    async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        self.asked.append((path.removeprefix("/v1/auto-app-"), json.loads(json.dumps(question))))
        answer = self.answers.get(path)
        if callable(answer):
            answer = cast(Callable[[dict[str, object]], object], answer)(question)
        if answer is None:
            raise HostError(f"the server did not answer {path}")
        return cast("dict[str, object]", answer)


RUN: dict[str, object] = {
    "bot_state": {"state": "ready"},
    "receipt": {"run": None},
    "merge": {"run": None},
    "pending": {"pending": 0},
    "enqueue": {"run": "run-1"},
}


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
        "path": f"/internal/auto-app/{op}",
        "path_params": {"op": op},
        "headers": [],
        "query_string": b"",
        "state": {"principal": principal},
    }
    return Request(scope, receive)


def owner(folder: Path, host: Host | None = None, **over: Any) -> AppEventsOwnerEndpoint:
    return AppEventsOwnerEndpoint(data_dir=folder, host=host or Host(), owner=True, log=lambda _: None, **over)


def call(endpoint: AppEventsOwnerEndpoint, op: str, body: object, **over: Any) -> tuple[int, Any]:
    async def run() -> tuple[int, Any]:
        response = await endpoint.respond(request(op, body, **over))
        return response.status_code, json.loads(bytes(response.body))

    return asyncio.run(run())


LOAD: dict[str, object] = {"now": NOW, "pollerId": POLLER}


def loaded(folder: Path, host: Host | None = None) -> AppEventsOwnerEndpoint:
    endpoint = owner(folder, host)
    assert call(endpoint, "load", LOAD)[0] == 200
    return endpoint


def event(seq: int = 4, **over: object) -> dict[str, object]:
    return {
        "seq": seq,
        "id": f"msg_{seq}",
        "kind": "message",
        "trigger": "ti_t1",
        "receivedAt": NOW,
        "account": None,
        "preview": "From ada",
        **over,
    }


def batch(*events: dict[str, object], ack: int = 0) -> dict[str, object]:
    return {"now": NOW, "ack": ack, "events": list(events) or [event()]}


@pytest.mark.parametrize(
    ("over", "status", "answer"),
    [
        ({"principal": FORWARDED}, 403, {"error": "only the server changes the app events"}),
        ({"principal": None}, 403, {"error": "only the server changes the app events"}),
        ({"method": "GET"}, 405, {"error": "method not allowed"}),
    ],
)
def test_only_the_server_asks(tmp_path: Path, over: dict[str, Any], status: int, answer: object) -> None:
    seed(tmp_path, trigger())
    assert call(owner(tmp_path), "load", LOAD, **over) == (status, answer)
    assert not (tmp_path / "python-app").exists()


def test_an_app_not_launched_as_the_owner_reads_and_writes_nothing(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    before = path.read_bytes()
    for endpoint in (
        AppEventsOwnerEndpoint(data_dir=tmp_path, host=Host(), owner=False),
        AppEventsOwnerEndpoint(data_dir=tmp_path, host=None, owner=True),
    ):
        assert call(endpoint, "load", LOAD) == (403, NOT_OWNER)
    assert path.read_bytes() == before and not (tmp_path / "python-app").exists()


@pytest.mark.parametrize(
    ("op", "body", "status"),
    [
        ("nope", {}, 404),
        ("load", b"not json", 400),
        ("load", b"[" * 100_000, 400),
        ("load", [], 400),
        ("load", {"now": NOW}, 400),
        ("load", {**LOAD, "now": True}, 400),
        ("edit", {"at": 0.5, "id": "t1", "assign": {}, "drop": [], "save": True}, 400),
        ("remove", {"id": "t1", "now": NOW}, 400),
        ("remove", {"id": "t1", "at": 0, "now": NOW}, 409),
        ("receive", batch(), 409),
    ],
)
def test_an_operation_it_cannot_take_changes_nothing(tmp_path: Path, op: str, body: object, status: int) -> None:
    path = seed(tmp_path, trigger())
    before = path.read_bytes()
    assert call(owner(tmp_path), op, body)[0] == status
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    ("op", "body"),
    [
        ("receive", {**batch(), "events": [{**event(), "seq": "4"}]}),
        ("insert", {"record": {"id": "t2"}}),
        ("edit", {"at": 1, "id": "t1", "assign": {}, "drop": [], "save": True}),
        ("edit", {"at": 0, "id": "other", "assign": {}, "drop": [], "save": True}),
        ("edit", {"at": 0, "id": "t1", "assign": {"received": -1}, "drop": [], "save": True}),
        ("edit", {"at": 0, "id": "t1", "assign": {}, "drop": ["remote"], "save": True}),
        ("remove", {"id": "other", "at": 0, "now": NOW}),
        ("restore", {"id": "t1", "at": NOW, "assign": {}, "drop": []}),
    ],
)
def test_a_change_that_does_not_fit_the_records_is_not_saved(tmp_path: Path, op: str, body: dict[str, object]) -> None:
    path = seed(tmp_path, trigger())
    before = path.read_bytes()
    assert call(loaded(tmp_path), op, body)[0] in (400, 500)
    assert path.read_bytes() == before


def test_a_new_record_nested_deeper_than_the_app_walks_is_not_saved(tmp_path: Path) -> None:
    deep: object = {}
    for _ in range(DEPTH_MAX + 1):
        deep = {"a": deep}
    assert call(loaded(tmp_path), "insert", {"record": trigger(config=deep)})[0] == 500
    assert not (tmp_path / "app-triggers.json").exists()


def test_a_load_answers_the_records_as_the_file_holds_them(tmp_path: Path) -> None:
    seed(tmp_path, trigger(extra=1, filter={"to": "x"}))
    status, reply = call(owner(tmp_path), "load", LOAD)
    assert status == 200 and reply["unreadable"] is False and "tooDeep" not in reply
    assert (reply["pollerId"], reply["cursor"], reply["attempts"], reply["deleted"]) == ("poller-1", 3, [], [])
    assert reply["triggers"] == [trigger()]


def test_a_file_not_yet_written_takes_the_servers_poller(tmp_path: Path) -> None:
    reply = call(owner(tmp_path), "load", LOAD)[1]
    assert (reply["pollerId"], reply["cursor"], reply["unreadable"]) == (POLLER, 0, False)
    assert not (tmp_path / "app-triggers.json").exists()


@pytest.mark.parametrize(
    "text",
    [
        "",
        "[]",
        "null",
        "{",
        '{"version":2,"pollerId":"poller-1","cursor":0,"triggers":[]}',
        '{"version":1,"pollerId":"short","cursor":0,"triggers":[]}',
        '{"version":1,"pollerId":"poller-1","cursor":-1,"triggers":[]}',
        '﻿{"version":1,"pollerId":"poller-1","cursor":0,"triggers":[]}',
        "[" * 100_000,
    ],
)
def test_an_unreadable_file_is_never_overwritten(tmp_path: Path, text: str) -> None:
    path = tmp_path / "app-triggers.json"
    path.write_text(text)
    endpoint = owner(tmp_path)
    reply = call(endpoint, "load", LOAD)[1]
    assert (reply["unreadable"], reply["triggers"], reply["pollerId"]) == (True, [], POLLER)
    assert call(endpoint, "receive", batch(ack=9))[1]["cursor"] == 9
    assert call(endpoint, "insert", {"record": trigger()})[0] == 200
    assert call(endpoint, "save", {})[0] == 200
    assert path.read_text() == text


def test_a_file_only_this_app_cannot_walk_says_so(tmp_path: Path) -> None:
    deep: object = {}
    for _ in range(DEPTH_MAX):
        deep = {"a": deep}
    path = seed(tmp_path, trigger(config=deep))
    before = path.read_bytes()
    endpoint = owner(tmp_path)
    reply = call(endpoint, "load", LOAD)[1]
    assert (reply["unreadable"], reply["tooDeep"]) == (True, True)
    call(endpoint, "save", {})
    assert path.read_bytes() == before


def test_a_file_too_deep_for_the_json_reader_says_so_too(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger(config={"deep": "HERE"}))
    path.write_text(path.read_text().replace('"HERE"', '{"a":' * 20_000 + "1" + "}" * 20_000))
    reply = call(owner(tmp_path), "load", LOAD)[1]
    assert (reply["unreadable"], reply["tooDeep"]) == (True, True)


def test_a_folder_where_the_file_should_be_is_unreadable(tmp_path: Path) -> None:
    assert read_state(tmp_path / "app-triggers.json", NOW, POLLER).unreadable is False
    (tmp_path / "app-triggers.json").mkdir()
    assert read_state(tmp_path / "app-triggers.json", NOW, POLLER).unreadable is True
    assert parse_state('{"version":1,"pollerId":"poller-1","cursor":0,"triggers":[]}', NOW, POLLER).unreadable is False


def test_a_run_is_enqueued_before_the_cursor_is_saved(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    seen: list[object] = []

    def enqueue(_: object) -> object:
        seen.append(json.loads(path.read_text())["cursor"])
        return {"run": "run-1"}

    host = Host(**{**RUN, "enqueue": enqueue})
    reply = call(loaded(tmp_path, host), "receive", batch(event(7), ack=9))[1]
    assert seen == [3] and reply["cursor"] == 9
    saved = json.loads(path.read_text())
    assert (saved["cursor"], saved["triggers"][0]["received"], saved["triggers"][0]["lastRunId"]) == (9, 1, "run-1")
    assert [(row["outcome"], row["runId"], row["preview"]) for row in saved["attempts"]] == [
        ("started", "run-1", "From ada")
    ]
    assert [frame["kind"] for frame in reply["frames"]] == ["app-trigger.attempt", "app-trigger"]
    assert path.stat().st_mode & 0o777 == 0o600
    # Each question names its event and automation by their places, and nothing else.
    assert host.asked == [
        (name, {"event": 0, "trigger": 0}) for name in ("bot-state", "receipt", "merge", "pending", "enqueue")
    ]


def test_a_filter_is_asked_about_only_where_there_is_one_to_apply(tmp_path: Path) -> None:
    seed(
        tmp_path,
        trigger(filter={"text": "x"}),
        trigger("t2", app="gmail", filter={"from": "a"}, remote={"triggerId": "ti_t1", "state": "active"}),
    )
    host = Host(**RUN, matches={"matches": False})
    call(loaded(tmp_path, host), "receive", batch())
    assert [ask for ask in host.asked if ask[0] == "matches"] == [("matches", {"event": 0, "trigger": 0})]


def test_an_event_that_keeps_failing_is_given_up_on_and_its_batch_acked(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    threw = {"threw": {"message": "disk full"}}
    endpoint = loaded(tmp_path, Host(**{**RUN, "enqueue": threw}))
    for _ in range(4):
        reply = call(endpoint, "receive", batch())[1]
        assert reply["failed"] == {"message": "disk full", "question": True}
        assert (reply["cursor"], reply["attempts"]) == (3, [])
    reply = call(endpoint, "receive", batch())[1]
    assert "failed" not in reply and reply["cursor"] == 4
    saved = json.loads(path.read_text())
    assert [(row["outcome"], row["reason"]) for row in saved["attempts"]] == [
        ("rejected", "Could not be handled: disk full")
    ]


@pytest.mark.parametrize(
    "answers",
    [
        {},
        {"bot_state": {}},
        {**RUN, "receipt": {}},
        {**RUN, "pending": {"pending": "0"}},
        {**RUN, "enqueue": {"run": None}},
    ],
)
def test_a_batch_the_server_stops_answering_saves_nothing_and_is_read_again(
    tmp_path: Path, answers: dict[str, object]
) -> None:
    path = seed(tmp_path, trigger(), trigger("t2", enabled=False, remote={"triggerId": "ti_t1", "state": "active"}))
    before = path.read_bytes()
    endpoint = loaded(tmp_path, Host(**answers))
    assert call(endpoint, "receive", batch())[0] == 500
    assert path.read_bytes() == before
    # What it had changed in memory is let go: the next operation reads the file again.
    assert call(endpoint, "save", {})[0] == 409
    reply = call(endpoint, "load", LOAD)[1]
    assert reply["attempts"] == [] and [one["received"] for one in reply["triggers"]] == [0, 0]


def test_a_failed_save_says_so_and_leaves_the_cursor(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    endpoint = loaded(tmp_path, Host(**RUN))
    before = path.read_bytes()
    tmp_path.chmod(0o500)
    try:
        reply = call(endpoint, "receive", batch())[1]
    finally:
        tmp_path.chmod(0o700)
    assert reply["failed"] == {"message": "EACCES: app-triggers.json could not be saved", "code": "EACCES"}
    assert reply["cursor"] == 3 and [row["outcome"] for row in reply["attempts"]] == ["started"]
    assert path.read_bytes() == before


def test_the_lease_is_one_processs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(app_events_owner, "LEASE_WAIT_S", 0.3)
    path = seed(tmp_path, trigger())
    before = path.read_bytes()
    other = WriterLease(tmp_path / "python-app" / "app-triggers-owner.lock")
    assert other.take()
    endpoint = owner(tmp_path)
    assert call(endpoint, "load", LOAD) == (503, NO_LEASE)
    other.release()
    assert call(endpoint, "load", LOAD)[0] == 200
    assert path.read_bytes() == before


def test_nothing_is_written_once_the_server_is_gone_or_stopped_waiting(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    before = path.read_bytes()
    gone = threading.Event()

    def answered(_: object) -> object:
        gone.set()
        return {"run": "r"}

    endpoint = owner(tmp_path, Host(**{**RUN, "enqueue": answered}), parent_gone=gone)
    assert call(endpoint, "load", LOAD)[0] == 200
    assert call(endpoint, "receive", batch())[1]["failed"]["code"] == "not-committed"
    assert path.read_bytes() == before
    assert call(endpoint, "load", LOAD) == (503, NO_LEASE)
    assert endpoint.lease is not None
    endpoint.lease.release()
    waiting = loaded(tmp_path)
    assert call(waiting, "insert", {"record": trigger("t2")}, gone=True)[0] == 503
    assert path.read_bytes() == before
    assert sorted(file.name for file in tmp_path.iterdir()) == ["app-triggers.json", "python-app"]


def test_a_removal_the_server_gave_up_on_is_written_at_the_next_load(tmp_path: Path) -> None:
    path = seed(tmp_path, trigger())
    endpoint = loaded(tmp_path)
    before = path.read_bytes()
    asked = request("remove", {"id": "t1", "at": 0, "now": NOW})
    # Still there when the operation starts, gone by the time it saves.
    looked = 0

    async def is_disconnected() -> bool:
        nonlocal looked
        looked += 1
        return looked > 1

    asked.is_disconnected = is_disconnected  # type: ignore[method-assign]
    assert json.loads(bytes(asyncio.run(endpoint.respond(asked)).body))["failed"]["code"] == "not-committed"
    assert path.read_bytes() == before
    assert call(endpoint, "load", LOAD)[1]["triggers"] == []
    assert json.loads(path.read_text())["triggers"] == []


def test_the_launch_line_names_the_owner(tmp_path: Path) -> None:
    line: dict[str, object] = {"v": 1, "key": "00" * 32, "socket": "/s", "host": "/h"}
    assert parse_handshake(json.dumps(line)).app_events_owner == "here"
    with pytest.raises(HandshakeError):
        parse_handshake(json.dumps({**line, "appEventsOwner": "yes"}))
    for sent, owns in (({}, False), ({"appEventsOwner": "app"}, True), ({"groups": ["automation-app-events"]}, False)):
        services = build_services(AppSettings(data_dir=tmp_path), parse_handshake(json.dumps({**line, **sent})))
        assert services.app_events_owner is not None and services.app_events_owner.owner is owns
