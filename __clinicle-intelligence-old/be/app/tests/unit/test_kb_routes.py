"""The Knowledge Base read routes over a stand-in host socket: which questions each route asks, in which order, what it
asks Node to read for a file it cannot read, and how it fails when Node's answer is out of reach."""

from __future__ import annotations

import asyncio
import json
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from clinicle_app.core.host import HostClient
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase import routes
from clinicle_app.knowledgebase.routes import KnowledgeEndpoint
from clinicle_app.knowledgebase.store import Stored

BOT = "b-1"
# What a caller is told when the app could not ask the server: nothing of why.
FAILED = {"error": "The Knowledge Base request could not be completed."}
ID = "a" * 64
RIGHTS = {"exists": True, "canEdit": True, "canAsk": True, "canSwitch": False}
READINESS = {
    "readiness": {"answers": {"ready": True}, "meaning": {"ready": False, "model": "m", "reason": "unreachable"}}
}


class Host:
    """Answers each question from `answers` (a callable or a value) and keeps what was asked."""

    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.asked: list[tuple[str, dict[str, object]]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        question = json.loads(request.content)
        self.asked.append((request.url.path, question))
        answer = self.answers.get(request.url.path, {})
        if isinstance(answer, httpx.Response):
            return answer
        return httpx.Response(200, json=answer(question) if callable(answer) else answer)


@dataclass
class Answer:
    status: int
    headers: dict[str, str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body)


def _answer(folder: Path, host: Host, path: str) -> Answer:
    client = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(host))
    endpoint = KnowledgeEndpoint(data_dir=folder, host=client)
    principal = Principal(kind="loopback", scopes=("admin", "client"), request_id="rid-1", issued_at_ms=0)
    scope = {
        "type": "http", "method": "GET", "path": path, "raw_path": path.encode(), "query_string": b"", "headers": [],
        "state": {"principal": principal},
    }  # fmt: skip
    sent: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    asyncio.run(endpoint(scope, receive, send))  # pyright: ignore[reportArgumentType]
    headers = {bytes(name).decode(): bytes(value).decode() for name, value in sent[0]["headers"]}
    return Answer(int(sent[0]["status"]), headers, bytes(sent[1]["body"]))


@pytest.fixture
def folder(tmp_path: Path) -> Path:
    (tmp_path / "knowledge-base").mkdir()
    return tmp_path


def _store(folder: Path, body: bytes) -> None:
    (folder / "knowledge-base" / f"{BOT}.json").write_bytes(body)


def test_the_view_asks_the_rights_then_the_readiness_then_the_vectors_and_reads_the_file_itself(folder: Path) -> None:
    _store(
        folder,
        json.dumps({"version": 1, "documents": [{"id": ID, "name": "a.txt", "passages": ["x"], "text": "x"}]}).encode(),
    )
    host = Host({"/v1/kb-facts": RIGHTS, "/v1/kb-readiness": READINESS})
    response = _answer(folder, host, f"/api/bots/{BOT}/knowledge")
    assert response.status == 200 and response.headers["cache-control"] == "private, no-store"
    assert response.json() == {
        "canEdit": True, "canAsk": True, "enabled": True, "canSwitch": False,
        "documents": [{"id": ID, "name": "a.txt", "passages": 1, "editable": True}], **READINESS,
    }  # fmt: skip
    assert host.asked == [
        ("/v1/kb-facts", {"bot": BOT, "dataRoom": True}),
        ("/v1/kb-readiness", {"bot": BOT}),
        ("/v1/kb-prepare-vectors", {"bot": BOT}),
    ]


_DAMAGED = {"copies": 1, "latestAt": "2026-01-01T00:00:00.000Z"}
_SUMMARY = {
    "botId": BOT, "name": "One", "section": "", "enabled": True, "canEdit": True, "canSwitch": True,
    "documents": 0, "passages": 0,
}  # fmt: skip


def _view(can_edit: bool, can_ask: bool, **rest: object) -> dict[str, object]:
    """bot-knowledge.ts viewOf's body for an empty Knowledge Base that is on, in its key order."""
    return {"canEdit": can_edit, "canAsk": can_ask, "enabled": True, "canSwitch": False, "documents": [], **rest}


@pytest.mark.parametrize(
    ("path", "rights", "want", "status", "body"),
    [
        (
            f"/api/bots/{BOT}/knowledge",
            RIGHTS,
            ["list", "damaged", "enabled"],
            200,
            _view(True, True, damaged=_DAMAGED, **READINESS),
        ),
        (
            f"/api/bots/{BOT}/knowledge",
            {**RIGHTS, "canEdit": False},
            ["list", "enabled"],
            200,
            _view(False, True, **READINESS),
        ),
        (
            f"/api/bots/{BOT}/knowledge",
            {**RIGHTS, "canEdit": False, "canAsk": False},
            ["enabled"],
            200,
            _view(False, False),
        ),
        (f"/api/bots/{BOT}/knowledge/{ID}", RIGHTS, ["list"], 404, routes.SOURCE_REMOVED),
        ("/api/knowledge-bases", RIGHTS, ["list", "enabled"], 200, {"knowledgeBases": [_SUMMARY]}),
    ],
)
def test_a_file_it_cannot_read_is_read_by_node_with_the_reads_the_route_makes(
    folder: Path, path: str, rights: dict[str, object], want: list[str], status: int, body: object
) -> None:
    _store(folder, b"\xef\xbb\xbf{}")
    bots = {"bots": [{"botId": BOT, "name": "One", "section": "", "canEdit": True, "canSwitch": True}]}
    node = {"documents": [], "damaged": _DAMAGED, "enabled": True}
    host = Host({"/v1/kb-facts": rights, "/v1/kb-bots": bots, "/v1/kb-store": node, "/v1/kb-readiness": READINESS})
    response = _answer(folder, host, path)
    assert ("/v1/kb-store", {"bot": BOT, "want": want}) in host.asked
    assert (response.status, response.json()) == (status, body)
    assert list(response.json()) == list(cast(dict[str, object], body)), "the keys in the route's order"
    assert response.headers["cache-control"] == "private, no-store"


def test_node_refusals_and_a_version_python_reads_itself_answer_as_the_route_does(folder: Path) -> None:
    for refused, status in (("newer", 409), ("unavailable", 503)):
        _store(folder, b"{ torn")
        host = Host({"/v1/kb-facts": RIGHTS, "/v1/kb-store": {"refused": refused}})
        response = _answer(folder, host, f"/api/bots/{BOT}/knowledge")
        assert response.status == status and response.headers["cache-control"] == "private, no-store"
    _store(folder, b'{"version":3}')
    host = Host({"/v1/kb-facts": RIGHTS})
    response = _answer(folder, host, f"/api/bots/{BOT}/knowledge/{ID}")
    assert response.status == 409 and response.json()["code"] == "knowledge_store_newer"
    assert [path for path, _ in host.asked] == ["/v1/kb-facts"], "a newer store is refused without asking Node"


def test_a_missing_agent_a_reader_who_cannot_edit_and_a_host_failure(folder: Path) -> None:
    gone = _answer(folder, Host({"/v1/kb-facts": {"exists": False}}), f"/api/bots/{BOT}/knowledge/{ID}")
    assert (gone.status, gone.json()) == (404, {"error": "No such agent."})
    assert gone.headers["cache-control"] == "private, no-store"
    reader = _answer(folder, Host({"/v1/kb-facts": {**RIGHTS, "canEdit": False}}), f"/api/bots/{BOT}/knowledge/{ID}")
    assert (reader.status, json.loads(reader.body)) == (
        403,
        {"error": "You cannot edit this agent\u2019s Knowledge Base."},
    )


def _unreachable(_: object) -> object:
    raise httpx.ConnectError("synthetic-host-words")


@pytest.mark.parametrize(
    ("answers", "path", "why"),
    [
        (
            {"/v1/kb-facts": httpx.Response(500, content=b'{"error":"host: synthetic-host-words"}')},
            f"/api/bots/{BOT}/knowledge",
            'the server refused /v1/kb-facts: 500 {"error":"host: synthetic-host-words"}',
        ),
        (
            {"/v1/kb-facts": httpx.Response(200, content=b"synthetic-host-words")},
            f"/api/bots/{BOT}/knowledge/{ID}",
            "the server answered /v1/kb-facts with no JSON",
        ),
        (
            {"/v1/kb-facts": {"exists": True}},
            f"/api/bots/{BOT}/knowledge",
            "the server answered /v1/kb-facts with no rights",
        ),
        ({"/v1/kb-bots": _unreachable}, "/api/knowledge-bases", "the server did not answer /v1/kb-bots"),
    ],
)
def test_a_host_failure_tells_the_caller_nothing_of_it_and_the_log_why(
    folder: Path, capsys: pytest.CaptureFixture[str], answers: dict[str, object], path: str, why: str
) -> None:
    failed = _answer(folder, Host(answers), path)
    assert (failed.status, failed.json()) == (500, FAILED)
    assert failed.headers["cache-control"] == "private, no-store"
    logged = json.loads(capsys.readouterr().err)
    assert logged == {"service": "clinicle-app", "event": "knowledge-failed", "path": path, "error": why}


@pytest.mark.parametrize(
    ("thrown", "status"),
    [
        ({"message": "Invalid bot id"}, 500),
        ({"message": "Invalid bot id", "status": 413}, 413),
        # A status the error handler could not send is answered 500.
        ({"message": "Invalid bot id", "status": 999}, 500),
        ({"message": "Invalid bot id", "status": 413.5}, 500),
    ],
)
def test_what_nodes_own_step_threw_is_answered_as_the_servers_error_handler_answers_the_route(
    folder: Path, thrown: dict[str, object], status: int
) -> None:
    # An overview agent whose id the store refuses: this port asks Node's read, which throws as the route would.
    bots = {"bots": [{"botId": "b.odd", "name": "Odd", "section": "", "canEdit": True, "canSwitch": True}]}
    threw = httpx.Response(500, json={"error": "host: Invalid bot id", "thrown": thrown})
    response = _answer(folder, Host({"/v1/kb-bots": bots, "/v1/kb-store": threw}), "/api/knowledge-bases")
    assert (response.status, response.body) == (status, b'{"error":"Invalid bot id"}')
    assert response.headers["cache-control"] == "private, no-store"


def test_the_store_is_read_off_the_event_loop(folder: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    threads: list[threading.Thread] = []

    def read_store(data_dir: Path, bot: str) -> Stored:
        threads.append(threading.current_thread())
        return Stored([], False)

    monkeypatch.setattr(routes, "read_store", read_store)
    loop_thread: list[threading.Thread] = []
    real_answer = routes.KnowledgeEndpoint.respond

    async def respond(self: KnowledgeEndpoint, request: Any) -> Any:
        loop_thread.append(threading.current_thread())
        return await real_answer(self, request)

    monkeypatch.setattr(routes.KnowledgeEndpoint, "respond", respond)
    response = _answer(
        folder, Host({"/v1/kb-facts": RIGHTS, "/v1/kb-readiness": READINESS}), f"/api/bots/{BOT}/knowledge"
    )
    assert response.status == 200
    assert len(threads) == 1 and threads[0] is not loop_thread[0], "a slow disk would hold up every other request"


def test_the_view_still_answers_when_node_cannot_start_the_vectors(folder: Path) -> None:
    host = Host({"/v1/kb-facts": RIGHTS, "/v1/kb-readiness": READINESS, "/v1/kb-prepare-vectors": httpx.Response(500)})
    response = _answer(folder, host, f"/api/bots/{BOT}/knowledge")
    assert response.status == 200 and response.json()["documents"] == []
