"""The writer RPC's end (knowledgebase/write_routes.py) over a stand-in host socket: refused unless the app was launched
as the writer, the writer's lease, the PDF's checks under the agent's lock in the TypeScript route's order, the lock
itself (one write of an agent at a time, held to the end even when the request is cancelled, never taken twice), reads
under it through its token, nothing committed once nobody waits, and an agent's deletion."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import secrets
import threading
import tracemalloc
from collections.abc import Awaitable, Callable, Iterator, Sequence
from pathlib import Path
from typing import Any, Literal, cast

import anyio.from_thread
import httpx
import pytest

from clinicle_app.core.host import HostClient
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase import write_routes
from clinicle_app.knowledgebase.routes import CANNOT_EDIT
from clinicle_app.knowledgebase.store import Stored
from clinicle_app.knowledgebase.write_routes import (
    NO_LEASE,
    NOT_WRITER,
    SWITCHED_OFF,
    Held,
    HostNode,
    KnowledgeWriteEndpoint,
    LockMisuse,
    NoLease,
    WriterLease,
)
from clinicle_app.knowledgebase.writer import KnowledgeWriter, NodeQuestions, NotCommitted, Upload
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import HandshakeError, build_services, parse_handshake

BOT = "b-1"
PDF = b"%PDF-1.4 a guide"
REVISION = hashlib.sha256(PDF).hexdigest()
SERVER = Principal(
    kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0, trust="service", internal=True
)
# A forwarded request's principal: loopback with service trust, as a service caller's is, but not the server's own.
FORWARDED_SERVICE = Principal(kind="loopback", scopes=("admin",), request_id="rid-3", issued_at_ms=0, trust="service")
CALLER = Principal(kind="loopback", scopes=("admin", "client"), request_id="rid-2", issued_at_ms=0)
RIGHTS = {"exists": True, "canEdit": True, "canAsk": True, "canSwitch": True}

Answer = Callable[[dict[str, object]], Awaitable[object]] | object


class Host:
    """The Node server's host socket: answers each question from `answers` and keeps what was asked, in order."""

    def __init__(self, answers: dict[str, Answer] | None = None) -> None:
        self.answers: dict[str, Answer] = {"/v1/kb-rights": RIGHTS, "/v1/kb-name-keys": lambda q: _keys(q)} | (
            answers or {}
        )
        self.asked: list[tuple[str, dict[str, object]]] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        question = json.loads(request.content)
        self.asked.append((request.url.path, question))
        answer = self.answers.get(request.url.path, {})
        if callable(answer):
            answer = answer(question)
            if asyncio.iscoroutine(answer):
                answer = await answer
        return httpx.Response(200, json=answer)


def _keys(question: dict[str, object]) -> dict[str, object]:
    return {"keys": [cast(str, name).lower() for name in cast(list[object], question["names"])]}


def frame(header: object, data: bytes) -> bytes:
    """knowledge-writer.ts framedDocument: the header's length (4 bytes, big-endian), the JSON header, the bytes."""
    raw = json.dumps(header).encode()
    return len(raw).to_bytes(4, "big") + raw + data


def frame_raw(header: bytes, data: bytes) -> bytes:
    return len(header).to_bytes(4, "big") + header + data


def _pdf(data: bytes = PDF, **change: object) -> bytes:
    header: dict[str, object] = {"bot": BOT, "name": "Guide.pdf", "passages": ["Wash hands."], "pages": [1]}
    return frame(header | change, data)


# One app process's lease for each folder: endpoints made for one folder in a test are that one process.
_LEASES: dict[Path, WriterLease] = {}


@pytest.fixture(autouse=True)
def _let_leases_go() -> Iterator[None]:
    yield
    for lease in _LEASES.values():
        lease.release()
    _LEASES.clear()


def endpoint(folder: Path, host: Host, *, writer: bool = True, **fields: Any) -> KnowledgeWriteEndpoint:
    client = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(host))
    lease = _LEASES.setdefault(folder, WriterLease(folder / "python-app" / "knowledge-writer.lock"))
    log = fields.pop("log", lambda line: None)
    return KnowledgeWriteEndpoint(data_dir=folder, host=client, writer=writer, log=log, lease=lease, **fields)


async def call(
    app: KnowledgeWriteEndpoint,
    op: str,
    body: object,
    *,
    principal: Principal = SERVER,
    method: str = "POST",
    gone: asyncio.Event | None = None,
    length: str | None = "",
    received: Callable[[int], None] | None = None,
) -> tuple[int, Any, int]:
    """One request: its status, its JSON and whether the body was asked for. Its Content-Length is the body's, as the
    server sends it, unless `length` says another (None: no Content-Length). `received` is told the count of each
    receive (the first gives the body; each later one is a check that the client is still there)."""
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    path = f"/internal/kb-write/{op}"
    said = str(len(raw)) if length == "" else length
    headers = [] if said is None else [(b"content-length", said.encode())]
    scope = {
        "type": "http", "method": method, "path": path, "raw_path": path.encode(), "query_string": b"",
        "headers": headers, "state": {"principal": principal}, "path_params": {"op": op},
    }  # fmt: skip
    sent: list[dict[str, Any]] = []
    reads = 0

    async def receive() -> dict[str, Any]:
        nonlocal reads
        reads += 1
        if received is not None:
            received(reads)
        if reads == 1:
            return {"type": "http.request", "body": raw, "more_body": False}
        # After the body: the client still waits, until it goes away.
        await (gone or asyncio.Event()).wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await app(scope, receive, send)  # pyright: ignore[reportArgumentType]
    return int(sent[0]["status"]), json.loads(bytes(sent[1]["body"])), min(reads, 1)


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(coroutine)  # pyright: ignore[reportArgumentType]


@pytest.fixture
def folder(tmp_path: Path) -> Path:
    (tmp_path / "knowledge-base").mkdir()
    return tmp_path


def _index(folder: Path, bot: str = BOT) -> dict[str, Any]:
    return json.loads((folder / "knowledge-base" / f"{bot}.json").read_bytes())


def test_every_write_is_refused_unread_unless_the_app_was_launched_as_the_writer(folder: Path) -> None:
    host = Host()
    app = endpoint(folder, host, writer=False)
    for op, body in (("add-pdf", _pdf()), ("delete-bot", {"bot": BOT}), ("nothing", {})):
        assert run(call(app, op, body)) == (403, NOT_WRITER, 0)
    # Without a host socket it cannot be the writer either.
    no_host = KnowledgeWriteEndpoint(data_dir=folder, host=None, writer=True)
    assert run(call(no_host, "add-pdf", _pdf())) == (403, NOT_WRITER, 0)
    assert host.asked == []
    assert list((folder / "knowledge-base").iterdir()) == []
    # Refused before the lease is even asked for.
    assert not (folder / "python-app").exists()


def test_only_the_server_itself_asks_and_only_for_the_two_writes(folder: Path) -> None:
    host = Host()
    app = endpoint(folder, host)
    refused = (403, {"error": "only the server writes the Knowledge Base"}, 0)
    for principal in (CALLER, FORWARDED_SERVICE):
        assert run(call(app, "add-pdf", _pdf(), principal=principal)) == refused, principal
        assert run(call(app, "delete-bot", {"bot": BOT}, principal=principal)) == refused, principal
    assert host.asked == []
    assert list((folder / "knowledge-base").iterdir()) == []
    # Refused before the writer's lease is asked for: its folder is never made.
    assert not (folder / "python-app").exists()
    assert run(call(app, "add-pdf", _pdf(), method="GET"))[:2] == (405, {"error": "method not allowed"})
    assert run(call(app, "add-text", {}))[:2] == (404, {"error": "no Knowledge Base write add-text"})


def test_a_pdf_write_is_refused_when_it_is_not_what_the_server_sends(
    folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = endpoint(folder, Host())
    header = {"bot": BOT, "name": "Guide.pdf", "passages": ["Wash hands."], "pages": [1]}
    for body in (
        b"", b"\x00\x00", (99).to_bytes(4, "big") + b"{}", frame([], PDF), (6).to_bytes(4, "big") + b"{ torn" + PDF,
        _pdf(bot="bad id"), _pdf(name=" Guide.pdf"), _pdf(name="Guide.txt"), _pdf(replaces="x"), _pdf(replaces=None),
        _pdf(passages="x"),
        _pdf(pages=[0]), _pdf(pages=[1.5]), _pdf(pages=[True]),
        frame({key: value for key, value in header.items() if key != "pages"}, PDF),
    ):  # fmt: skip
        assert run(call(app, "add-pdf", body))[0] == 400, body[:40]
    monkeypatch.setitem(write_routes.DOCUMENT_LIMITS, "pdf", len(PDF) - 1)
    assert run(call(app, "add-pdf", _pdf()))[:2] == (413, {"error": "too large"})
    monkeypatch.setattr(write_routes, "FILE_MAX", len(PDF) - 1)
    assert run(call(app, "add-pdf", _pdf()))[:2] == (413, {"error": "too large"})
    monkeypatch.setattr(write_routes, "HEADER_MAX", 8)
    assert run(call(app, "add-pdf", _pdf()))[:2] == (413, {"error": "too large"})
    assert list((folder / "knowledge-base").iterdir()) == []


def _document(data: bytes, **change: object) -> bytes:
    header: dict[str, object] = {
        "bot": BOT, "name": "Rota.xlsx", "kind": "xlsx", "passages": ["Ward B: Grace."], "pages": [2],
        "labels": ["", "April"],
    }  # fmt: skip
    return frame({key: value for key, value in (header | change).items() if value is not None}, data)


def test_a_document_of_another_kind_is_written_with_its_kind_and_labels(folder: Path) -> None:
    app = endpoint(folder, Host())
    data = b"PK\x03\x04 rota"
    assert run(call(app, "add-document", _document(data)))[:2] == (200, {"result": "added"})
    stored = json.loads((folder / "knowledge-base" / f"{BOT}.json").read_text())
    revision = hashlib.sha256(data).hexdigest()
    assert stored["version"] == 2
    assert stored["documents"][0] == {
        "id": hashlib.sha256(b"xlsx\0Rota.xlsx\0" + revision.encode()).hexdigest(), "name": "Rota.xlsx",
        "passages": ["Ward B: Grace."], "pages": [2], "revision": revision, "kind": "xlsx", "labels": ["", "April"],
    }  # fmt: skip
    assert (folder / "knowledge-base" / f"{BOT}.originals" / f"{revision}.xlsx").read_bytes() == data
    # A PDF on the document frame is the PDF the old frame writes.
    assert run(
        call(app, "add-document", _document(PDF, name="Guide.pdf", kind="pdf", labels=None, passages=["Masks."]))
    )[:2] == (
        200,
        {"result": "added"},
    )
    assert (folder / "knowledge-base" / f"{BOT}.pdfs" / f"{REVISION}.pdf").read_bytes() == PDF


def test_a_document_write_is_refused_unless_its_kind_name_labels_and_size_agree(folder: Path) -> None:
    app = endpoint(folder, Host())
    for body in (
        _document(b"PK", kind=None), _document(b"PK", kind="doc"), _document(b"PK", kind="docx"),
        _document(b"PK", name="Rota.pdf"), _document(PDF, name="Guide.pdf", kind="pdf"), _document(b"PK", labels="x"),
        _document(b"PK", labels=["x" * 101]), _document(b"PK", labels=[""] * 201), _document(b"PK", labels=[1]),
    ):  # fmt: skip
        assert run(call(app, "add-document", body))[0] == 400, body[:120]
    assert run(call(app, "add-document", _document(b"PK", labels=["\U0001f600" * 100])))[:2] == (
        200,
        {"result": "added"},
    )
    big = b"<" * (write_routes.DOCUMENT_LIMITS["html"] + 1)
    assert run(call(app, "add-document", _document(big, name="Page.html", kind="html", labels=None)))[:2] == (
        413,
        {"error": "too large"},
    )
    assert run(call(app, "add-pdf", _pdf(name="Rota.xlsx")))[0] == 400


def test_a_body_is_refused_by_its_length_before_any_of_it_is_read(folder: Path) -> None:
    host = Host()
    app = endpoint(folder, host)
    too_long = str(4 + write_routes.HEADER_MAX + write_routes.FILE_MAX + 1)
    assert run(call(app, "add-pdf", _pdf(), length=too_long)) == (413, {"error": "too large"}, 0)
    assert run(call(app, "delete-bot", {"bot": BOT}, length="4097")) == (413, {"error": "too large"}, 0)
    for odd in (None, "-1", "1e3", " 12", "x"):
        assert run(call(app, "add-pdf", _pdf(), length=odd)) == (411, {"error": "a Content-Length is required"}, 0)
    # A body that is not the length it said is not taken.
    assert run(call(app, "add-pdf", _pdf(), length="10"))[:2] == (
        400,
        {"error": "the body is longer than its Content-Length"},
    )
    longer = str(len(_pdf()) + 1)
    assert run(call(app, "add-pdf", _pdf(), length=longer))[:2] == (
        400,
        {"error": "the body is shorter than its Content-Length"},
    )
    assert host.asked == []
    assert list((folder / "knowledge-base").iterdir()) == []


def test_the_pdfs_bytes_are_copied_out_of_the_body_so_nothing_holds_it_during_the_write() -> None:
    buffer = bytearray(_pdf())
    body = memoryview(buffer)
    write = write_routes.document_write(body, pdf=True)
    body.release()
    # A buffer that something still views cannot be resized (BufferError).
    buffer.clear()
    assert write.data == PDF


def test_the_header_is_let_go_before_the_write(folder: Path) -> None:
    passages = ["x" * (8 * 1024 * 1024)]
    held: list[int] = []

    def rights(question: dict[str, object]) -> object:
        # The write's first question, under the lock: what is held now is what the write holds.
        held.append(tracemalloc.get_traced_memory()[0])
        return RIGHTS

    app = endpoint(folder, Host({"/v1/kb-rights": rights}))
    body = _pdf(passages=passages)
    tracemalloc.start()
    try:
        assert run(call(app, "add-pdf", body))[:2] == (200, {"result": "added"})
    finally:
        tracemalloc.stop()
    # The passages themselves (8 MiB), not a second copy of the header's bytes beside them.
    assert held and held[0] < 12 * 1024 * 1024, held


def test_the_body_is_held_only_as_it_arrives_never_as_its_length_says(folder: Path) -> None:
    app = endpoint(folder, Host())
    tracemalloc.start()
    try:
        answer = run(call(app, "add-pdf", _pdf(), length=str(64 * 1024 * 1024)))
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert answer[:2] == (400, {"error": "the body is shorter than its Content-Length"})
    assert peak < 8 * 1024 * 1024, peak


def test_a_header_that_is_not_utf8_is_read_as_node_reads_bytes(folder: Path) -> None:
    raw = b'{"bot":"b-1","name":"Guide.pdf","passages":["Wash \xff hands."],"pages":[1]}'
    assert run(call(endpoint(folder, Host()), "add-pdf", frame_raw(raw, PDF)))[:2] == (200, {"result": "added"})
    (document,) = _index(folder)["documents"]
    assert document["passages"] == [f"Wash {chr(0xFFFD)} hands."]


def test_the_bytes_are_the_pdfs_own_and_the_largest_pdf_fits_with_long_passages(folder: Path) -> None:
    data = b"%PDF-1.4 " + secrets.token_bytes(30 * 1024 * 1024 - 9)
    passages = [f"|{'h' * 20_000}|\n{index}" for index in range(930)]
    body = _pdf(data, passages=passages, pages=[1] * len(passages))
    # As base64 in JSON this would be 57.7 MiB, past 48 MiB.
    assert len(body) - len(data) + 4 * len(data) // 3 > 48 * 1024 * 1024
    assert run(call(endpoint(folder, Host()), "add-pdf", body))[:2] == (200, {"result": "added"})
    revision = hashlib.sha256(data).hexdigest()
    assert (folder / "knowledge-base" / f"{BOT}.pdfs" / f"{revision}.pdf").read_bytes() == data


def test_a_pdf_is_added_under_the_lock_after_the_rights_as_the_route_checks_them(folder: Path) -> None:
    host = Host()
    app = endpoint(folder, host)
    assert run(call(app, "add-pdf", _pdf())) == (200, {"result": "added"}, 1)
    # The server is asked before each rename that commits the write: the original's, then the index's.
    assert [path for path, _ in host.asked] == ["/v1/kb-rights", "/v1/kb-name-keys", "/v1/kb-commit", "/v1/kb-commit"]
    assert host.asked[2][1] == {}
    assert host.asked[0][1] == {"bot": BOT, "dataRoom": False}
    (document,) = _index(folder)["documents"]
    assert list(document) == ["id", "name", "passages", "pages", "revision"]
    assert document["revision"] == REVISION
    assert (folder / "knowledge-base" / f"{BOT}.pdfs" / f"{REVISION}.pdf").read_bytes() == PDF
    # The same again: unchanged; another under the same name (by Node's keys): same-name with the first one's id.
    assert run(call(app, "add-pdf", _pdf()))[:2] == (200, {"result": "unchanged"})
    same = run(call(app, "add-pdf", _pdf(b"%PDF-1.4 another", name="GUIDE.pdf")))[:2]
    assert same == (200, {"result": "same-name", "documentId": document["id"]})


def test_the_routes_refusals_and_the_stores_errors_are_answered_for_the_server_to_answer(folder: Path) -> None:
    kb = folder / "knowledge-base"
    gone = run(call(endpoint(folder, Host({"/v1/kb-rights": {"exists": False}})), "add-pdf", _pdf()))
    assert gone[:2] == (200, {"status": 403, "body": CANNOT_EDIT})
    viewer = RIGHTS | {"canEdit": False}
    assert run(call(endpoint(folder, Host({"/v1/kb-rights": viewer})), "add-pdf", _pdf()))[:2] == (
        200,
        {"status": 403, "body": CANNOT_EDIT},
    )
    (kb / f"{BOT}.json").write_text('{"version":1,"off":true,"documents":[]}')
    assert run(call(endpoint(folder, Host()), "add-pdf", _pdf()))[:2] == (200, {"status": 409, "body": SWITCHED_OFF})
    (kb / f"{BOT}.json").write_text('{"version":3,"documents":[]}')
    assert run(call(endpoint(folder, Host()), "add-pdf", _pdf()))[:2] == (200, {"refused": "newer"})
    (kb / f"{BOT}.json").unlink()
    (kb / f"{BOT}.json").mkdir()
    assert run(call(endpoint(folder, Host()), "add-pdf", _pdf()))[:2] == (
        200,
        {"refused": "unavailable", "code": "EISDIR"},
    )
    assert sorted(path.name for path in kb.iterdir()) == [f"{BOT}.json"]


def test_a_damaged_file_is_set_aside_once_node_says_those_bytes_do_not_parse(folder: Path) -> None:
    kb = folder / "knowledge-base"
    (kb / f"{BOT}.json").write_bytes(b"{ torn")
    logged: list[str] = []
    host = Host({"/v1/kb-store": {"damaged": True}})
    assert run(call(endpoint(folder, host, log=logged.append), "add-pdf", _pdf()))[:2] == (200, {"result": "added"})
    assert [path for path, _ in host.asked] == [
        "/v1/kb-rights", "/v1/kb-store", "/v1/kb-commit", "/v1/kb-name-keys", "/v1/kb-commit", "/v1/kb-commit",
    ]  # fmt: skip
    assert host.asked[1][1] == {"bot": BOT, "digest": hashlib.sha256(b"{ torn").hexdigest()}
    assert any(re.fullmatch(rf"{BOT}\.damaged-\d{{15}}-[0-9a-f]{{8}}\.json", path.name) for path in kb.iterdir())
    assert logged == [
        f"knowledge: the Knowledge Base of agent {BOT} was unreadable; it was set aside and an empty one started"
    ]
    # A file Node reads (nested past Python's reader) is written from Node's own read of it, and nothing is set aside.
    deep = {"id": "d" * 64, "name": "Deep.txt", "passages": ["Deep."], "text": "Deep."}
    tail = b',"version":1,"documents":[' + json.dumps(deep).encode() + b"]}"
    (kb / "b-2.json").write_bytes(b'{"x":' + b"[" * 12_000 + b"]" * 12_000 + tail)
    host = Host({"/v1/kb-store": {"documents": [deep], "enabled": True}})
    assert run(call(endpoint(folder, host), "add-pdf", _pdf(bot="b-2")))[:2] == (200, {"result": "added"})
    assert [document["name"] for document in _index(folder, "b-2")["documents"]] == ["Deep.txt", "Guide.pdf"]


def test_nothing_is_committed_once_the_server_stopped_waiting_or_went_away(folder: Path) -> None:
    kb = folder / "knowledge-base"
    gone = asyncio.Event()
    gone.set()
    status, _, _ = run(call(endpoint(folder, Host()), "add-pdf", _pdf(), gone=gone))
    assert status == 500
    # The original went in first and came out again: no file names it.
    assert sorted(path.name for path in kb.iterdir()) == [f"{BOT}.pdfs"]
    assert list((kb / f"{BOT}.pdfs").iterdir()) == []
    parent = threading.Event()
    parent.set()
    assert run(call(endpoint(folder, Host(), parent_gone=parent), "add-pdf", _pdf()))[0] == 500
    assert not (kb / f"{BOT}.json").exists()
    (kb / f"{BOT}.json").write_bytes(b"{}")
    assert run(call(endpoint(folder, Host(), parent_gone=parent), "delete-bot", {"bot": BOT}))[:2] == (
        200,
        {"failed": "not-committed"},
    )
    assert (kb / f"{BOT}.json").exists()


def test_no_write_is_made_while_another_process_holds_the_writers_lease(
    folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(write_routes, "LEASE_WAIT_S", 0.3)
    # Another app (an earlier one that outlived its server) holds the lease: an flock of its own open file.
    other = WriterLease(folder / "python-app" / "knowledge-writer.lock")
    assert other.take()
    app = endpoint(folder, Host())
    assert run(call(app, "add-pdf", _pdf()))[:2] == (503, NO_LEASE)
    assert run(call(app, "delete-bot", {"bot": BOT}))[:2] == (503, NO_LEASE)
    assert list((folder / "knowledge-base").iterdir()) == []
    other.release()
    assert run(call(app, "add-pdf", _pdf()))[:2] == (200, {"result": "added"})
    # Held from then on, for the process's life: the other one cannot take it back.
    assert app.lease is not None and app.lease.held() and not other.take()


class _Node:
    """Node's answers given at once, for a writer called outside a worker thread: every file it is asked about does
    not parse, and a name's key is its lower case."""

    def name_keys(self, names: Sequence[str]) -> list[str]:
        return [name.lower() for name in names]

    def read(self, bot: str, digest: str) -> Literal["damaged"]:
        return "damaged"


def _writer(app: KnowledgeWriteEndpoint, node: NodeQuestions | None = None) -> KnowledgeWriter:
    """A write's writer, as the endpoint makes one: committing only while `alive`."""
    asked = node or HostNode(cast(HostClient, app.host), "rid-1")
    return KnowledgeWriter(app.data_dir, asked, log=lambda line: None, fsync=lambda fd: None, alive=app.alive)


def _damaged(folder: Path) -> list[str]:
    return sorted(path.name for path in (folder / "knowledge-base").iterdir() if ".damaged-" in path.name)


def test_a_read_sets_a_damaged_file_aside_before_the_app_has_written_anything(folder: Path) -> None:
    kb = folder / "knowledge-base"
    (kb / f"{BOT}.json").write_bytes(b"{ torn")
    app = endpoint(folder, Host({"/v1/kb-store": {"damaged": True}}))
    assert app.lease is not None and not app.lease.held()
    assert run(asyncio.wait_for(app.read(_writer(app), BOT), 10)) == Stored([], False)
    assert len(_damaged(folder)) == 1 and not (kb / f"{BOT}.json").exists()
    assert app.lease.held()


def test_nothing_is_read_set_aside_or_written_without_the_writers_lease(
    folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(write_routes, "LEASE_WAIT_S", 0.3)
    kb = folder / "knowledge-base"
    (kb / f"{BOT}.json").write_bytes(b"{ torn")
    other = WriterLease(folder / "python-app" / "knowledge-writer.lock")
    assert other.take()
    app = endpoint(folder, Host({"/v1/kb-store": {"damaged": True}}))
    with pytest.raises(NoLease):
        run(asyncio.wait_for(app.read(_writer(app), BOT), 10))
    # Whatever calls the writer, a process without the lease renames, removes and saves nothing.
    assert not app.alive()
    writer = _writer(app, _Node())
    with pytest.raises(NotCommitted):
        writer.read(BOT)
    (kb / "b-2.json").write_bytes(b'{"version":1,"documents":[]}')
    with pytest.raises(NotCommitted):
        writer.add("b-2", Upload("Notes.txt", "Wash hands."))
    (kb / "b-2.pdfs").mkdir()
    (kb / "b-2.pdfs" / "junk.pdf").write_bytes(b"junk")
    with pytest.raises(NotCommitted):
        writer.delete_for_bot("b-2")
    assert sorted(path.name for path in kb.iterdir()) == ["b-1.json", "b-2.json", "b-2.pdfs"]
    assert (kb / f"{BOT}.json").read_bytes() == b"{ torn"
    assert (kb / "b-2.json").read_bytes() == b'{"version":1,"documents":[]}'
    assert (kb / "b-2.pdfs" / "junk.pdf").exists()
    other.release()


def test_a_write_that_fails_lets_the_agents_lock_go_for_the_next_one(folder: Path) -> None:
    async def scenario() -> None:
        host = Host({"/v1/kb-name-keys": {"keys": None}})
        app = endpoint(folder, host)
        failed = await asyncio.wait_for(call(app, "add-pdf", _pdf()), 10)
        assert failed[:2] == (500, {"error": "the server answered /v1/kb-name-keys with no keys"})
        assert not app.locks.held(BOT)

        def raises(held: Held) -> None:
            raise OSError(5, "Input/output error")

        with pytest.raises(OSError):
            await asyncio.wait_for(app.locked(BOT, raises), 10)
        assert not app.locks.held(BOT)
        host.answers["/v1/kb-name-keys"] = _keys
        assert (await asyncio.wait_for(call(app, "add-pdf", _pdf()), 10))[:2] == (200, {"result": "added"})
        assert not app.locks.held(BOT)

    run(scenario())
    assert [document["name"] for document in _index(folder)["documents"]] == ["Guide.pdf"]


def test_the_lease_is_the_lock_file_itself_not_its_path(folder: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(write_routes, "LEASE_WAIT_S", 0.3)
    lock = folder / "python-app" / "knowledge-writer.lock"
    first = endpoint(folder, Host())
    assert run(call(first, "add-pdf", _pdf()))[:2] == (200, {"result": "added"})
    assert first.lease is not None and first.lease.held()
    # Another file put at the path: not the one this process locked.
    fresh = folder / "python-app" / "fresh.lock"
    fresh.write_bytes(b"")
    os.replace(fresh, lock)
    assert not first.lease.held() and not first.alive()
    # Removed, and another process makes a new one and locks it: the first writes nothing beside it.
    lock.unlink()
    other = WriterLease(lock)
    assert other.take()
    assert not first.lease.held() and not first.alive()
    assert run(call(first, "add-pdf", _pdf(b"%PDF-1.4 second", name="Second.pdf", passages=["Dry hands."])))[:2] == (
        503,
        NO_LEASE,
    )
    assert [document["name"] for document in _index(folder)["documents"]] == ["Guide.pdf"]
    other.release()
    # Once nobody holds the file at the path, the first app takes it.
    assert run(call(first, "add-pdf", _pdf(b"%PDF-1.4 second", name="Second.pdf", passages=["Dry hands."])))[:2] == (
        200,
        {"result": "added"},
    )
    assert first.lease.held()


def test_a_write_cut_off_by_its_servers_end_takes_its_own_pdf_original_back(folder: Path) -> None:
    kb = folder / "knowledge-base"
    parent = threading.Event()

    def leaves(count: int) -> None:
        # The PDF's commit check (the second receive) passes; the server is gone before the index's.
        if count == 2:
            parent.set()

    app = endpoint(folder, Host(), parent_gone=parent)
    assert run(call(app, "add-pdf", _pdf(), received=leaves))[0] == 500
    assert not (kb / f"{BOT}.json").exists()
    assert list((kb / f"{BOT}.pdfs").iterdir()) == []


def test_a_write_that_lost_the_lease_leaves_its_pdf_original_to_the_new_writer(folder: Path) -> None:
    kb = folder / "knowledge-base"
    lock = folder / "python-app" / "knowledge-writer.lock"
    others: list[WriterLease] = []

    def replaced(count: int) -> None:
        # After the PDF's commit check, another process takes a new lock file: this one is no longer the writer.
        if count == 2:
            lock.unlink()
            others.append(WriterLease(lock))
            assert others[0].take()

    app = endpoint(folder, Host())
    assert run(call(app, "add-pdf", _pdf(), received=replaced))[0] == 500
    assert not (kb / f"{BOT}.json").exists()
    assert [path.name for path in (kb / f"{BOT}.pdfs").iterdir()] == [f"{REVISION}.pdf"]
    others[0].release()


def test_one_write_of_an_agent_at_a_time_held_to_its_end_even_when_cancelled(folder: Path) -> None:
    async def scenario() -> list[str]:
        order: list[str] = []
        first_waits, release = asyncio.Event(), asyncio.Event()

        async def rights(question: dict[str, object]) -> object:
            order.append(f"rights {len(order)}")
            if not first_waits.is_set():
                first_waits.set()
                await release.wait()
            return RIGHTS

        app = endpoint(folder, Host({"/v1/kb-rights": rights}))
        first = asyncio.create_task(call(app, "add-pdf", _pdf()))
        await first_waits.wait()
        second = asyncio.create_task(
            call(app, "add-pdf", _pdf(b"%PDF-1.4 second", name="Second.pdf", passages=["Dry hands."]))
        )
        await asyncio.sleep(0.05)
        # The second waits for the agent's lock: it has asked nothing yet. Another agent's write does not wait.
        assert order == ["rights 0"]
        assert app.locks.held(BOT)
        third = await call(app, "add-pdf", _pdf(bot="b-3"))
        assert third[:2] == (200, {"result": "added"})
        # A write that gives up while it waits for the lock holds nothing and is not counted as waiting.
        quitter = asyncio.create_task(app.locked(BOT, lambda held: "never runs"))
        await asyncio.sleep(0.05)
        quitter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await quitter
        first.cancel()
        await asyncio.sleep(0.05)
        assert app.locks.held(BOT), "a cancelled request keeps the lock while its write runs"
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert (await second)[:2] == (200, {"result": "added"})
        assert not app.locks.held(BOT)
        assert app.locks._locks == {}
        return order

    order = run(scenario())
    assert order == ["rights 0", "rights 1", "rights 2"]
    # The cancelled write landed, and the second was made on top of it: no write lost.
    assert [document["name"] for document in _index(folder)["documents"]] == ["Guide.pdf", "Second.pdf"]


def _held_writer(folder: Path, host: Host) -> tuple[KnowledgeWriteEndpoint, KnowledgeWriter]:
    app = endpoint(folder, host)
    assert app.lease is not None and app.lease.take()
    return app, KnowledgeWriter(
        folder, HostNode(cast(HostClient, app.host), "rid-1"), log=lambda line: None, alive=app.alive
    )


def test_what_runs_under_the_lock_reads_through_its_token_as_a_reply_view_after_clearing_the_damaged_copies(
    folder: Path,
) -> None:
    kb = folder / "knowledge-base"
    (kb / f"{BOT}.json").write_bytes(b"{ torn")
    for index in range(2):
        (kb / f"{BOT}.damaged-00160000000000{index}-0000000{index}.json").write_bytes(b"{ older")
    app, writer = _held_writer(folder, Host({"/v1/kb-store": {"damaged": True}}))

    def work(held: Held) -> tuple[int, Stored, list[str]]:
        removed = writer.clear_damaged(BOT)
        # The view after DELETE .../damaged: the damaged index is set aside now, without taking the lock again.
        return removed, app.read_held(writer, held, BOT), writer.damaged_names(BOT)

    removed, stored, names = run(asyncio.wait_for(app.locked(BOT, work), 10))
    assert (removed, stored, len(names)) == (2, Stored([], False), 1)
    assert not app.locks.held(BOT)


def test_the_lock_is_never_taken_twice_it_fails_at_once_instead_of_waiting_for_ever(folder: Path) -> None:
    app, writer = _held_writer(folder, Host())
    stale: list[Held] = []

    def again(held: Held) -> str:
        stale.append(held)
        for take in (lambda: app.read(writer, BOT), lambda: app.locks.acquire("b-2")):
            try:
                anyio.from_thread.run(take)
            except LockMisuse:
                continue
            return "took a lock while holding one"
        try:
            app.read_held(writer, Held("b-2", held.serial), "b-2")
        except LockMisuse:
            return "refused"
        return "read another agent's store under this one's token"

    assert run(asyncio.wait_for(app.locked(BOT, again), 10)) == "refused"
    # A token whose lock was let go reads nothing.
    with pytest.raises(LockMisuse):
        app.read_held(writer, stale[0], BOT)
    # Outside any lock, a read takes the agent's lock for itself.
    assert run(asyncio.wait_for(app.read(writer, BOT), 10)) == Stored([], False)


def test_an_agents_files_are_deleted_under_its_lock(folder: Path) -> None:
    kb = folder / "knowledge-base"
    app = endpoint(folder, Host())
    assert run(call(app, "add-pdf", _pdf()))[:2] == (200, {"result": "added"})
    (kb / f"{BOT}.damaged-001600000000000-00000001.json").write_bytes(b"{ torn")
    (kb / "b-10.json").write_bytes(b"{}")
    assert run(call(app, "delete-bot", {"bot": BOT}))[:2] == (200, {})
    assert sorted(path.name for path in kb.iterdir()) == ["b-10.json"]
    (kb / f"{BOT}.json").mkdir()
    assert run(call(app, "delete-bot", {"bot": BOT}))[:2] == (200, {"failed": "ERR_FS_EISDIR"})
    assert run(call(app, "delete-bot", {"bot": "../x"}))[0] == 400


def test_the_launch_line_says_whether_the_app_is_the_writer_never_the_groups(tmp_path: Path) -> None:
    key = secrets.token_hex(32)
    line = {"v": 1, "key": key, "socket": "/tmp/x/app.sock", "host": "/tmp/x/host.sock"}
    assert parse_handshake(json.dumps(line)).knowledge_writer == "here"
    both = ["python-health", "knowledge-read", "knowledge-write"]
    told = parse_handshake(json.dumps(line | {"groups": both, "knowledgeWriter": "app"}))
    assert (told.groups, told.knowledge_writer) == (tuple(both), "app")
    for bad in ({"groups": "knowledge-write"}, {"groups": [1]}, {"groups": ["Knowledge Write"]}, {"groups": ["x"] * 65},
                {"knowledgeWriter": "python"}, {"knowledgeWriter": True}):  # fmt: skip
        with pytest.raises(HandshakeError):
            parse_handshake(json.dumps(line | bad))
    settings = AppSettings(data_dir=tmp_path)

    def writes(change: dict[str, object]) -> bool:
        endpoint_ = build_services(settings, parse_handshake(json.dumps(line | change))).knowledge_write
        assert endpoint_ is not None
        return endpoint_.writer

    assert writes({"knowledgeWriter": "app"}) and writes({"groups": [], "knowledgeWriter": "app"})
    # Both groups named, but the server did not make it the writer: it is not.
    assert not writes({"groups": both}) and not writes({"groups": both, "knowledgeWriter": "here"})
