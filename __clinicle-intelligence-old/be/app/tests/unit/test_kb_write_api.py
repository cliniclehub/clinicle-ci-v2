"""The Knowledge Base's write routes and the writer's reads (knowledgebase/write_api.py) over a stand-in host socket:
the questions each write asks and in what order, the body read only where the route reads one, the right asked again
under the lock, the commit asked of the server before each rename, a host failure after a write landed, the writer held
still (`quiesce`), reads under the lock that set a damaged file aside, and the sealed tests' pause points."""

from __future__ import annotations

import asyncio
import hashlib
import json
import threading
import time
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any, cast

import httpx
import pytest

from clinicle_app.core.host import HostClient
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase import write_api
from clinicle_app.knowledgebase.routes import CANNOT_EDIT, NO_SUCH_AGENT, KnowledgeEndpoint
from clinicle_app.knowledgebase.store import NodeRead
from clinicle_app.knowledgebase.write_api import CANNOT_SWITCH, KnowledgeWrites, write_op
from clinicle_app.knowledgebase.write_routes import QUIESCED, KnowledgeWriteEndpoint, WriterLease
from clinicle_app.knowledgebase.writer import pause_points

BOT = "b-1"
CALLER = Principal(kind="loopback", scopes=("admin", "client"), request_id="rid-1", issued_at_ms=0)
SERVER = Principal(
    kind="loopback", scopes=("admin",), request_id="rid-9", issued_at_ms=0, trust="service", internal=True
)
RIGHTS = {"exists": True, "canEdit": True, "canAsk": True, "canSwitch": True}
READY = {"readiness": {"answers": {"ready": True}, "meaning": {"ready": True, "model": "m"}}}
Answer = Callable[[dict[str, object]], Awaitable[object] | object] | object


class Host:
    """The Node server's host socket: each question answered from `answers`, what was asked kept in order."""

    def __init__(self, answers: dict[str, Answer] | None = None) -> None:
        self.answers: dict[str, Answer] = {
            "/v1/kb-rights": RIGHTS,
            "/v1/kb-name-keys": lambda q: {"keys": [cast(str, n).lower() for n in cast(list[object], q["names"])]},
            "/v1/kb-readiness": READY,
        } | (answers or {})
        self.asked: list[tuple[str, dict[str, object]]] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        question = json.loads(request.content)
        self.asked.append((request.url.path, question))
        answer = self.answers.get(request.url.path, {})
        if isinstance(answer, httpx.Response):
            return answer
        if callable(answer):
            answer = answer(question)
            if asyncio.iscoroutine(answer):
                answer = await answer
        if isinstance(answer, httpx.Response):
            return answer
        return httpx.Response(200, json=answer)

    def paths(self) -> list[str]:
        return [path for path, _ in self.asked]


_LEASES: dict[Path, WriterLease] = {}


@pytest.fixture(autouse=True)
def _let_leases_go() -> Iterator[None]:
    yield
    for lease in _LEASES.values():
        lease.release()
    _LEASES.clear()


@pytest.fixture
def folder(tmp_path: Path) -> Path:
    (tmp_path / "knowledge-base").mkdir()
    return tmp_path


def _endpoint(folder: Path, host: Host, *, writer: bool = True) -> tuple[KnowledgeEndpoint, KnowledgeWriteEndpoint]:
    client = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(host))
    lease = _LEASES.setdefault(folder, WriterLease(folder / "python-app" / "knowledge-writer.lock"))
    rpc = KnowledgeWriteEndpoint(data_dir=folder, host=client, writer=writer, log=lambda line: None, lease=lease)
    writes = KnowledgeWrites(host=client, endpoint=rpc)
    return KnowledgeEndpoint(data_dir=folder, host=client, writer_reads=writes, writes=writes), rpc


async def _send(
    app: Any, method: str, path: str, body: object = None, *, principal: Principal = CALLER, gone: bool = False
) -> tuple[int, dict[str, str], Any, int]:
    """One request: its status, headers, JSON, and how many times its body was asked for."""
    raw = b"" if body is None else body if isinstance(body, bytes) else json.dumps(body).encode()
    scope = {
        "type": "http", "method": method, "path": path, "raw_path": path.encode(), "query_string": b"",
        "headers": [(b"content-length", str(len(raw)).encode())], "state": {"principal": principal},
        "path_params": {"op": path.rsplit("/", 1)[-1]},
    }  # fmt: skip
    sent: list[dict[str, Any]] = []
    reads = 0

    async def receive() -> dict[str, Any]:
        nonlocal reads
        reads += 1
        if reads == 1 and not gone:
            return {"type": "http.request", "body": raw, "more_body": False}
        if gone:
            return {"type": "http.disconnect"}
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await app(scope, receive, send)
    headers = {bytes(name).decode(): bytes(value).decode() for name, value in sent[0]["headers"]}
    return int(sent[0]["status"]), headers, json.loads(bytes(sent[1]["body"])), reads


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(asyncio.wait_for(coroutine, 20))  # pyright: ignore[reportArgumentType]


def _index(folder: Path) -> dict[str, Any]:
    return json.loads((folder / "knowledge-base" / f"{BOT}.json").read_bytes())


def kb(rest: str = "") -> str:
    return f"/api/bots/{BOT}/knowledge{rest}"


def test_each_write_is_told_apart_as_the_route_does_and_the_pdf_upload_is_not_one() -> None:
    file = "f" * 64
    asked = [("PUT", "enabled"), ("POST", None), ("PATCH", file), ("DELETE", file), ("DELETE", "damaged")]
    assert [write_op(method, target) for method, target in asked] == ["enabled", "upload", "edit", "remove", "damaged"]
    for method, target in [("GET", None), ("POST", "pdf"), ("DELETE", "enabled"), ("PATCH", "damaged"), ("PUT", None)]:
        assert write_op(method, target) is None


def test_an_upload_asks_the_right_again_under_the_lock_then_commits_prepares_and_reads_the_view(folder: Path) -> None:
    host = Host()
    app, _ = _endpoint(folder, host)
    status, headers, body, _ = run(_send(app, "POST", kb(), {"name": "Notes.txt", "text": "Wash hands."}))
    assert (status, headers["cache-control"]) == (200, "private, no-store")
    assert host.paths() == [
        "/v1/kb-rights",
        "/v1/kb-name-keys",
        "/v1/kb-commit",
        "/v1/kb-prepare-vectors",
        "/v1/kb-readiness",
    ]
    assert host.asked[0][1] == {"bot": BOT, "dataRoom": True}
    assert list(body) == ["canEdit", "canAsk", "enabled", "canSwitch", "documents", "readiness"]
    assert [document["name"] for document in body["documents"]] == ["Notes.txt"]
    assert _index(folder)["documents"][0]["text"] == "Wash hands."


def test_a_body_the_schema_refuses_is_refused_before_anything_is_asked(folder: Path) -> None:
    host = Host()
    app, _ = _endpoint(folder, host)
    for method, path, body in [
        ("POST", kb(), {"name": "Notes", "text": "x"}), ("POST", kb(), [1]), ("POST", kb(), b"{ torn"),
        ("PATCH", kb("/" + "a" * 64), {}), ("PUT", kb("/enabled"), {"enabled": "yes"}),
    ]:  # fmt: skip
        status, headers, _, _ = run(_send(app, method, path, body))
        assert (status, headers["cache-control"]) == (400, "private, no-store"), (method, body)
    assert host.asked == []
    assert not (folder / "knowledge-base" / f"{BOT}.json").exists()


def test_an_upload_sets_a_damaged_file_aside_as_the_routes_switch_check_does_whatever_its_body(folder: Path) -> None:
    kb_dir = folder / "knowledge-base"
    host = Host({"/v1/kb-store": {"damaged": True}})
    app, _ = _endpoint(folder, host)
    for body, status in (
        ({"name": "Notes", "text": "x"}, 400),
        ({"name": "Notes.txt", "text": "Kept after the aside."}, 200),
    ):
        (kb_dir / f"{BOT}.json").write_bytes(b"{ torn")
        assert run(_send(app, "POST", kb(), body))[0] == status
        assert host.paths()[:2] == ["/v1/kb-store", "/v1/kb-commit"]
        host.asked.clear()
    assert len([path for path in kb_dir.iterdir() if ".damaged-" in path.name]) == 2
    assert [document["name"] for document in _index(folder)["documents"]] == ["Notes.txt"]


def test_a_delete_never_reads_its_body_and_an_agent_gone_meanwhile_is_404_there_and_403_after_a_body(
    folder: Path,
) -> None:
    host = Host({"/v1/kb-rights": {"exists": False}})
    app, _ = _endpoint(folder, host)
    status, _, body, reads = run(_send(app, "DELETE", kb("/" + "a" * 64), b"{ not json"))
    assert (status, body, reads) == (404, NO_SUCH_AGENT, 0)
    assert run(_send(app, "DELETE", kb("/damaged")))[:3:2] == (404, NO_SUCH_AGENT)
    assert run(_send(app, "POST", kb(), {"name": "a.txt", "text": "x"}))[:3:2] == (403, CANNOT_EDIT)
    assert run(_send(app, "PUT", kb("/enabled"), {"enabled": False}))[:3:2] == (403, CANNOT_SWITCH)
    viewer = Host({"/v1/kb-rights": RIGHTS | {"canEdit": False, "canSwitch": False}})
    app, _ = _endpoint(folder, viewer)
    assert run(_send(app, "DELETE", kb("/damaged")))[:3:2] == (403, CANNOT_EDIT)
    assert run(_send(app, "PUT", kb("/enabled"), {"enabled": False}))[:3:2] == (403, CANNOT_SWITCH)


def test_nothing_is_written_when_the_server_no_longer_waits_for_the_write(folder: Path) -> None:
    host = Host({"/v1/kb-commit": httpx.Response(409, json={"error": "host: no such request in flight"})})
    app, rpc = _endpoint(folder, host)
    status, _, _, _ = run(_send(app, "POST", kb(), {"name": "Late.txt", "text": "Answered 504 already."}))
    assert status == 500
    assert list((folder / "knowledge-base").iterdir()) == []
    assert not rpc.locks.held(BOT)


def test_a_write_whose_question_fails_tells_the_caller_nothing_of_it(folder: Path) -> None:
    refusal = httpx.Response(500, json={"error": "host: synthetic-host-words"})
    app, _ = _endpoint(folder, Host({"/v1/kb-rights": refusal}))
    status, headers, body, _ = run(_send(app, "POST", kb(), {"name": "No.txt", "text": "Not written."}))
    assert (status, headers["cache-control"]) == (500, "private, no-store")
    assert body == {"error": "The Knowledge Base request could not be completed."}
    assert list((folder / "knowledge-base").iterdir()) == []


def test_a_host_failure_after_the_write_landed_does_not_make_it_an_error(folder: Path) -> None:
    failing = httpx.Response(503, json={"error": "gone"})
    host = Host({"/v1/kb-prepare-vectors": failing, "/v1/kb-readiness": failing})
    app, _ = _endpoint(folder, host)
    status, _, body, _ = run(_send(app, "POST", kb(), {"name": "Landed.txt", "text": "It landed."}))
    assert status == 200 and "readiness" not in body
    assert [document["name"] for document in _index(folder)["documents"]] == ["Landed.txt"]


def test_an_edit_names_its_new_id_last_and_prepares_only_while_the_knowledge_base_is_on(folder: Path) -> None:
    host = Host()
    app, _ = _endpoint(folder, host)
    assert run(_send(app, "POST", kb(), {"name": "a.txt", "text": "First words."}))[0] == 200
    first = _index(folder)["documents"][0]["id"]
    assert run(_send(app, "PUT", kb("/enabled"), {"enabled": False}))[0] == 200
    host.asked.clear()
    status, _, body, _ = run(_send(app, "PATCH", kb(f"/{first}"), {"text": "Second words."}))
    assert status == 200 and list(body)[-1] == "editedId" and body["editedId"] != first
    assert "/v1/kb-prepare-vectors" not in host.paths() and "/v1/kb-readiness" not in host.paths()
    status, _, body, _ = run(_send(app, "PATCH", kb(f"/{body['editedId']}"), {"name": "a.txt"}))
    assert status == 200 and body["editedId"] == _index(folder)["documents"][0]["id"]


def test_while_held_still_writes_are_refused_reads_set_nothing_aside_and_the_hold_waits_for_a_running_write(
    folder: Path,
) -> None:
    async def scenario() -> None:
        entered, release = asyncio.Event(), asyncio.Event()

        async def rights(question: dict[str, object]) -> object:
            entered.set()
            await release.wait()
            return RIGHTS

        host = Host({"/v1/kb-rights": rights})
        app, rpc = _endpoint(folder, host)
        running = asyncio.create_task(_send(app, "POST", kb(), {"name": "Running.txt", "text": "Begun first."}))
        await entered.wait()
        hold = asyncio.create_task(_send(rpc, "POST", "/internal/kb-write/quiesce", {"hold": True}, principal=SERVER))
        await asyncio.sleep(0.1)
        assert not hold.done(), "the hold answered while a write still ran"
        release.set()
        assert (await running)[0] == 200
        assert (await hold)[:3:2] == (200, {"quiet": True})
        status, _, body, _ = await _send(app, "POST", kb(), {"name": "Later.txt", "text": "Refused."})
        assert (status, body) == (503, QUIESCED)
        pdf = await _send(rpc, "POST", "/internal/kb-write/delete-bot", {"bot": BOT}, principal=SERVER)
        assert pdf[:3:2] == (200, {"failed": "quiesced"})
        # A damaged file read while held: read as Node's own read reads it, nothing set aside.
        (folder / "knowledge-base" / f"{BOT}.json").write_bytes(b"{ torn")
        host.answers["/v1/kb-facts"] = RIGHTS
        host.answers["/v1/kb-store"] = lambda q: (
            {"damaged": True} if "digest" in q or "list" in cast(list[str], q.get("want", [])) else {"damaged": None}
        )
        status, _, body, _ = await _send(app, "GET", kb())
        assert status == 200 and body["documents"] == [] and body["enabled"] is True
        assert sorted(path.name for path in (folder / "knowledge-base").iterdir()) == [f"{BOT}.json"]
        assert (await _send(rpc, "POST", "/internal/kb-write/quiesce", {"hold": False}, principal=SERVER))[:3:2] == (
            200,
            {"quiet": False},
        )
        assert (await _send(app, "POST", kb(), {"name": "After.txt", "text": "Let go."}))[0] == 200
        # Let go, the next write sets the damaged file aside first, as the store does.
        assert len([path for path in (folder / "knowledge-base").iterdir() if ".damaged-" in path.name]) == 1

    run(scenario())


def test_only_the_server_holds_the_writer_still(folder: Path) -> None:
    _, rpc = _endpoint(folder, Host())
    assert run(_send(rpc, "POST", "/internal/kb-write/quiesce", {"hold": True}))[0] == 403
    assert run(_send(rpc, "POST", "/internal/kb-write/quiesce", {"hold": 1}, principal=SERVER))[0] == 400
    assert not rpc.quiet


def test_a_read_under_the_lock_sets_a_damaged_file_aside_once_node_confirms_those_bytes(folder: Path) -> None:
    kb_dir = folder / "knowledge-base"
    (kb_dir / f"{BOT}.json").write_bytes(b"{ torn")
    host = Host({"/v1/kb-facts": RIGHTS, "/v1/kb-store": {"damaged": True}})
    app, _ = _endpoint(folder, host)
    status, _, body, _ = run(_send(app, "GET", kb()))
    assert status == 200 and body["damaged"]["copies"] == 1 and body["documents"] == []
    store = next(question for path, question in host.asked if path == "/v1/kb-store")
    assert store == {"bot": BOT, "digest": hashlib.sha256(b"{ torn").hexdigest()}
    assert host.paths().index("/v1/kb-commit") > host.paths().index("/v1/kb-store")
    assert not (kb_dir / f"{BOT}.json").exists()


def test_the_app_not_launched_as_the_writer_serves_no_write(folder: Path) -> None:
    host = Host()
    app, _ = _endpoint(folder, host, writer=False)
    status, _, body, _ = run(_send(app, "POST", kb(), {"name": "a.txt", "text": "x"}))
    assert (status, body) == (403, {"error": "this app is not the Knowledge Base's writer"})
    assert host.asked == []


def test_a_sealed_tests_pause_holds_a_write_only_where_it_was_armed(tmp_path: Path) -> None:
    pause = pause_points(tmp_path)
    assert pause("commit") is False and pause("nowhere") is False
    (tmp_path / "kb-write-pause-rename").write_bytes(b"")
    done: list[bool] = []
    worker = threading.Thread(target=lambda: done.append(pause("rename")))
    worker.start()
    deadline = time.monotonic() + 5
    while not (tmp_path / "kb-write-paused-rename").exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert (tmp_path / "kb-write-paused-rename").exists() and not done
    (tmp_path / "kb-write-pause-rename").unlink()
    worker.join(5)
    assert done == [True]


def test_who_may_edit_but_not_ask_gets_the_vectors_prepared_only_where_the_route_prepares_them(folder: Path) -> None:
    # bot-knowledge.ts: an upload prepares for whoever made it; the switch and an edit only for someone who may ask.
    host = Host({"/v1/kb-rights": RIGHTS | {"canAsk": False}})
    app, _ = _endpoint(folder, host)
    assert run(_send(app, "POST", kb(), {"name": "a.txt", "text": "First words."}))[0] == 200
    assert host.paths().count("/v1/kb-prepare-vectors") == 1
    first = _index(folder)["documents"][0]["id"]
    for method, path, body in [
        ("PUT", kb("/enabled"), {"enabled": True}),
        ("PATCH", kb(f"/{first}"), {"name": "a.txt"}),
        ("PATCH", kb(f"/{first}"), {"text": "Second words."}),
    ]:
        host.asked.clear()
        assert run(_send(app, method, path, body))[0] == 200, (method, body)
        assert "/v1/kb-prepare-vectors" not in host.paths(), (method, body)


def test_an_unchanged_edit_prepares_nothing(folder: Path) -> None:
    host = Host()
    app, _ = _endpoint(folder, host)
    assert run(_send(app, "POST", kb(), {"name": "a.txt", "text": "First words."}))[0] == 200
    first = _index(folder)["documents"][0]["id"]
    host.asked.clear()
    status, _, body, _ = run(_send(app, "PATCH", kb(f"/{first}"), {"name": "a.txt"}))
    assert (status, body["editedId"]) == (200, first)
    assert "/v1/kb-prepare-vectors" not in host.paths()


def test_the_switch_right_removed_since_the_prelude_refuses_the_switch_whoever_may_still_edit(folder: Path) -> None:
    app, _ = _endpoint(folder, Host({"/v1/kb-rights": RIGHTS | {"canSwitch": False}}))
    assert run(_send(app, "PUT", kb("/enabled"), {"enabled": False}))[:3:2] == (403, CANNOT_SWITCH)
    assert list((folder / "knowledge-base").iterdir()) == []


def test_the_edit_right_removed_since_the_prelude_leaves_the_damaged_copies(folder: Path) -> None:
    copy = folder / "knowledge-base" / f"{BOT}.damaged-000000000000001-aaaaaaaa.json"
    copy.write_bytes(b"{ torn")
    app, _ = _endpoint(folder, Host({"/v1/kb-rights": RIGHTS | {"canEdit": False}}))
    assert run(_send(app, "DELETE", kb("/damaged")))[:3:2] == (403, CANNOT_EDIT)
    assert copy.read_bytes() == b"{ torn"


def test_a_view_asks_node_for_damaged_copies_it_cannot_read_and_the_landed_write_succeeds(
    folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unreadable(data_dir: Path, bot_id: str) -> None:
        raise NodeRead("a damaged copy's name is not UTF-8")

    monkeypatch.setattr(write_api, "damaged_copies", unreadable)
    copies = {"copies": 2, "latestAt": "2026-01-01T00:00:00.000Z"}
    host = Host({"/v1/kb-store": {"damaged": copies}})
    app, _ = _endpoint(folder, host)
    status, _, body, _ = run(_send(app, "PUT", kb("/enabled"), {"enabled": False}))
    assert (status, body["damaged"]) == (200, copies)
    assert ("/v1/kb-store", {"bot": BOT, "want": ["damaged"]}) in host.asked


def test_a_hold_refuses_new_writes_at_once_while_it_still_waits_for_a_running_one(folder: Path) -> None:
    async def scenario() -> None:
        entered, release = asyncio.Event(), asyncio.Event()

        async def rights(question: dict[str, object]) -> object:
            if question["bot"] == BOT:
                entered.set()
                await release.wait()
            return RIGHTS

        app, rpc = _endpoint(folder, Host({"/v1/kb-rights": rights}))
        running = asyncio.create_task(_send(app, "POST", kb(), {"name": "Running.txt", "text": "Begun first."}))
        await entered.wait()
        hold = asyncio.create_task(_send(rpc, "POST", "/internal/kb-write/quiesce", {"hold": True}, principal=SERVER))
        await asyncio.sleep(0.1)
        assert not hold.done()
        other = await _send(app, "POST", "/api/bots/b-2/knowledge", {"name": "Late.txt", "text": "Another agent's."})
        assert other[:3:2] == (503, QUIESCED)
        release.set()
        assert (await running)[0] == 200
        assert (await hold)[:3:2] == (200, {"quiet": True})
        assert not (folder / "knowledge-base" / "b-2.json").exists()

    run(scenario())
