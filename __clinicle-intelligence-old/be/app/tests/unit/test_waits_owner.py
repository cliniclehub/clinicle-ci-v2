"""The waits' owner (automation/waits_owner.py, waits_store.py) over a stand-in host socket: refused unless the app was
launched as the owner and the server asks; the owner's lease; one operation at a time; nothing written once the server
is gone or nobody waits; a restarted owner's numbers; the crash points of a save; and the file read as TypeScript reads
it. Byte parity with TypeScript's manager is tests/crosslang/test_waits_parity.py."""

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

from clinicle_app.automation import waits_owner
from clinicle_app.automation.waits_owner import NO_LEASE, NOT_OWNER, UNREADABLE, WaitsOwnerEndpoint
from clinicle_app.automation.waits_store import (
    UNREADABLE_WAITS,
    Damaged,
    Unreadable,
    WaitsStore,
    parse_waits,
    read_waits,
)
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


def wait(ident: str = "w1", **over: object) -> dict[str, object]:
    return {
        "id": ident,
        "botId": "b1",
        "threadId": "t1",
        "label": "the report",
        "condition": {"kind": "file_exists", "path": "/f"},
        "createdAt": NOW,
        "expiresAt": NOW + 3_600_000,
        "nextCheckAt": NOW + 5_000,
        "errors": 0,
        **over,
    }


def seed(folder: Path, *waits: dict[str, object]) -> Path:
    path = folder / "waits.json"
    path.write_text(json.dumps({"version": 1, "waits": list(waits)}, indent=2))
    return path


class Host(HostClient):
    """The server's answers by path; a callable is called with the question."""

    def __init__(self, **answers: object) -> None:
        super().__init__("/nowhere", b"")
        self.answers = {f"/v1/auto-wait-{key.replace('_', '-')}": value for key, value in answers.items()}
        self.asked: list[tuple[str, dict[str, object]]] = []

    async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        self.asked.append((path, json.loads(json.dumps(question))))
        answer = self.answers.get(path)
        if callable(answer):
            answer = cast(Callable[[dict[str, object]], object], answer)(question)
        if answer is None:
            raise HostError(f"the server did not answer {path}")
        return cast("dict[str, object]", answer)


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
        "path": f"/internal/auto-wait/{op}",
        "path_params": {"op": op},
        "headers": [],
        "query_string": b"",
        "state": {"principal": principal},
    }
    return Request(scope, receive)


def call(endpoint: WaitsOwnerEndpoint, op: str, body: object = None, **over: Any) -> tuple[int, dict[str, Any]]:
    async def run() -> tuple[int, dict[str, Any]]:
        response = await endpoint.respond(request(op, {} if body is None else body, **over))
        return response.status_code, json.loads(bytes(response.body))

    return asyncio.run(run())


def owner(folder: Path, host: HostClient | None = None, **over: Any) -> WaitsOwnerEndpoint:
    return WaitsOwnerEndpoint(data_dir=folder, host=host or Host(), log=lambda _: None, **{"owner": True, **over})


# ---- Who may ask ----


def test_refused_unless_launched_as_the_owner(tmp_path: Path) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    for endpoint in (owner(tmp_path, owner=False), WaitsOwnerEndpoint(data_dir=tmp_path, host=None, owner=True)):
        assert call(endpoint, "remove-bot", {"botId": "b1"}) == (403, NOT_OWNER)
    assert path.read_bytes() == before
    assert not (tmp_path / "python-app").exists()


@pytest.mark.parametrize("principal", [FORWARDED, None, Principal("loopback", ("admin",), "r", 0)])
def test_only_the_server_itself(tmp_path: Path, principal: object) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    status, _ = call(owner(tmp_path), "remove-bot", {"botId": "b1"}, principal=principal)
    assert status == 403
    assert path.read_bytes() == before


def test_only_post_and_known_operations_with_their_fields(tmp_path: Path) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    endpoint = owner(tmp_path)
    assert call(endpoint, "load", method="GET")[0] == 405
    assert call(endpoint, "drop-all")[0] == 404
    assert call(endpoint, "remove-bot", b"[1]")[0] == 400
    assert call(endpoint, "remove-bot", b"nope")[0] == 400
    assert call(endpoint, "remove-bot", {"botId": 1})[0] == 400
    assert call(endpoint, "tick-begin", {"now": True})[0] == 400
    assert call(endpoint, "remove-bot", b"x" * (waits_owner.BODY_MAX + 1))[0] == 413
    assert path.read_bytes() == before


# ---- The lease and the server ----


def test_nothing_read_or_written_while_another_process_owns_the_waits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(waits_owner, "LEASE_WAIT_S", 0.2)
    path = seed(tmp_path, wait())
    earlier = WriterLease(tmp_path / "python-app" / "waits-owner.lock")
    assert earlier.take()
    endpoint = owner(tmp_path)
    assert call(endpoint, "remove-bot", {"botId": "b1"}) == (503, NO_LEASE)
    assert "w1" in path.read_text()
    earlier.release()
    assert call(endpoint, "remove-bot", {"botId": "b1"})[1]["waits"] == []


def test_a_lease_lost_while_writing_commits_nothing(tmp_path: Path) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    endpoint = owner(tmp_path)
    assert call(endpoint, "load")[0] == 200
    assert endpoint.lease is not None
    lock = endpoint.lease.path
    # The lock file replaced under this process: no lease any more, so the rename is refused.
    real = endpoint.alive

    def replaced() -> bool:
        lock.unlink(missing_ok=True)
        lock.write_text("")
        return real()

    endpoint.alive = replaced  # type: ignore[method-assign]
    status, reply = call(endpoint, "remove-bot", {"botId": "b1"})
    assert status == 200
    assert reply["failed"]["code"] == "not-committed"
    assert [one["id"] for one in reply["waits"]] == ["w1"], "a failed commit restores the list"
    assert path.read_bytes() == before
    assert sorted(p.name for p in tmp_path.iterdir()) == ["python-app", "waits.json"], "no temp file left"


def test_nothing_is_renamed_once_the_server_is_gone(tmp_path: Path) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    gone = threading.Event()
    endpoint = owner(tmp_path, parent_gone=gone)
    assert call(endpoint, "load")[0] == 200
    gone.set()
    assert call(endpoint, "remove-bot", {"botId": "b1"})[0] == 503
    assert path.read_bytes() == before


def test_the_server_leaving_mid_commit_leaves_the_old_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    gone = threading.Event()
    endpoint = owner(tmp_path, parent_gone=gone)
    real = waits_owner.write_atomic

    def stdin_closes(target: Path, data: bytes, *, may_commit: Callable[[], bool]) -> None:
        def asked() -> bool:
            gone.set()
            return may_commit()

        real(target, data, may_commit=asked)

    monkeypatch.setattr(waits_owner, "write_atomic", stdin_closes)
    reply = call(endpoint, "remove-bot", {"botId": "b1"})[1]
    assert reply["failed"]["code"] == "not-committed"
    assert path.read_bytes() == before


def test_an_operation_nobody_waits_for_does_nothing(tmp_path: Path) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()
    assert call(owner(tmp_path), "remove-bot", {"botId": "b1"}, gone=True)[0] == 503
    assert path.read_bytes() == before


def test_a_crash_before_the_rename_keeps_the_old_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = seed(tmp_path, wait())
    before = path.read_bytes()

    def killed(*_: object, **__: object) -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr("clinicle_app.knowledgebase.writer.rename_with_retry", killed)
    died = owner(tmp_path)
    with pytest.raises(KeyboardInterrupt):
        call(died, "remove-bot", {"botId": "b1"})
    assert path.read_bytes() == before
    monkeypatch.undo()
    assert died.lease is not None
    died.lease.release()  # as the process's end would
    assert call(owner(tmp_path), "load")[1]["waits"][0]["id"] == "w1"


def test_the_file_is_written_at_0600_as_typescript_writes_it(tmp_path: Path) -> None:
    host = Host(alive={"alive": [True, True], "busy": []})
    seed(tmp_path, wait("a"), wait("b"))
    endpoint = owner(tmp_path, host)
    assert call(endpoint, "remove-bot", {"botId": "none"})[1]["result"] == 0
    assert call(endpoint, "cancel", {"id": "a", "botId": "b1"})[0] == 200
    path = tmp_path / "waits.json"
    assert os.stat(path).st_mode & 0o777 == 0o600
    assert path.read_text().startswith('{\n  "version": 1,\n  "waits": [\n    {\n      "id": "b",')
    assert not path.read_text().endswith("\n")


# ---- One at a time, and the numbers a restart forgets ----


def test_one_operation_at_a_time_in_order(tmp_path: Path) -> None:
    seed(tmp_path, wait("a", ending={"status": "fired", "text": "x"}))
    order: list[str] = []

    class Slow(Host):
        async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
            order.append("post starts")
            await asyncio.sleep(0.1)
            order.append("post ends")
            return {"posted": False}

    endpoint = owner(tmp_path, Slow())

    async def run() -> None:
        settle = endpoint.respond(request("tick-settle", {"boot": endpoint.boot, "now": NOW, "verdicts": []}))
        first = asyncio.ensure_future(settle)
        await asyncio.sleep(0.02)
        second = await endpoint.respond(request("remove-bot", {"botId": "b1"}))
        order.append(f"removed {second.status_code}")
        await first

    asyncio.run(run())
    assert order == ["post starts", "post ends", "removed 200"]


def test_a_restarted_owner_ignores_another_ones_numbers(tmp_path: Path) -> None:
    path = seed(tmp_path, wait(condition={"kind": "url_missing", "url": "u", "text": "t", "sawText": False}))
    before = path.read_bytes()
    first, second = owner(tmp_path), owner(tmp_path)
    assert first.boot != second.boot
    assert call(second, "saw", {"boot": first.boot, "serial": 1})[1]["stale"] is True
    settled = {"boot": first.boot, "now": NOW + 9_000_000, "verdicts": [[1, {"met": True}]]}
    assert call(second, "tick-settle", settled)[1]["stale"] is True
    assert path.read_bytes() == before


# ---- A settle's order: the ending saved, posted, followed up, removed, then the card ----


def test_the_ending_order_on_disk(tmp_path: Path) -> None:
    path = seed(tmp_path, wait(followUp="go", cardMessageId="c1"))
    seen: list[tuple[str, object]] = []

    def look(name: str, answer: dict[str, object]) -> Callable[[dict[str, object]], dict[str, object]]:
        def ask(_: dict[str, object]) -> dict[str, object]:
            waits = json.loads(path.read_text())["waits"]
            seen.append((name, [one.get("ending", {}).get("status") for one in waits]))
            return answer

        return ask

    host = Host(post=look("post", {"posted": True}), follow_up=look("follow-up", {}), card=look("card", {}))
    endpoint = owner(tmp_path, host)
    verdicts = {"boot": endpoint.boot, "now": NOW + 5_000, "verdicts": [[1, {"met": True}]]}
    assert call(endpoint, "tick-settle", verdicts)[1]["waits"] == []
    assert seen == [("post", ["fired"]), ("follow-up", ["fired"]), ("card", [])]


def test_a_server_that_stops_answering_ends_the_settle_where_it_is(tmp_path: Path) -> None:
    ended = wait("a", ending={"status": "fired", "text": "x"})
    path = seed(tmp_path, ended, wait("b", followUp="go", nextCheckAt=NOW + 9_000_000))
    endpoint = owner(tmp_path, Host())
    status, _ = call(endpoint, "tick-settle", {"boot": endpoint.boot, "now": NOW + 5_000_000, "verdicts": []})
    assert status == 500
    on_disk = json.loads(path.read_text())["waits"]
    assert [one["ending"]["status"] for one in on_disk] == ["fired", "expired"], "endings saved, none removed"


# ---- The file ----


@pytest.mark.parametrize(
    "text",
    [
        '{"version":1,"waits":[{"id":',
        '{"version":2,"waits":[]}',
        '{"version":1,"waits":[{"id":"w1"}]}',
        "[]",
        "",
    ],
)
def test_a_damaged_file_is_kept_and_never_written_over(tmp_path: Path, text: str) -> None:
    path = tmp_path / "waits.json"
    path.write_text(text)
    with pytest.raises(Damaged):
        read_waits(path)
    endpoint = owner(tmp_path, Host(alive={"alive": [], "busy": []}))
    status, loaded = call(endpoint, "load")
    assert (status, loaded["waits"], loaded["unreadable"]) == (200, [], True)
    made = {
        "input": {"botId": "b1", "threadId": "t1", "label": "l", "hours": 1},
        "condition": {"kind": "file_exists", "path": "/f"},
        "verdict": {"met": False},
        "now": NOW,
    }
    refused = call(endpoint, "create", made)[1]
    assert refused["failed"] == {"message": UNREADABLE_WAITS, "status": 503}
    assert refused["waits"] == []
    for op, body in (
        ("remove-bot", {"botId": "b1"}),
        ("note-busy", {"botId": "b1"}),
        ("cancel-bot", {"botId": "b1"}),
        ("cancel", {"id": "w1", "botId": "b1"}),
        ("switch-off", {"keys": None}),
        ("tick-begin", {"now": NOW}),
        ("tick-settle", {"boot": endpoint.boot, "now": NOW, "verdicts": []}),
    ):
        status, reply = call(endpoint, op, body)
        assert (status, reply.get("failed")) == (200, None), op
    assert path.read_text() == text


def test_a_file_only_this_runtime_cannot_read_is_never_overwritten(tmp_path: Path) -> None:
    path = tmp_path / "waits.json"
    deep = "[" * 200_000 + "]" * 200_000
    text = f'{{"version":1,"waits":[],"extra":{deep}}}'
    path.write_text(text)
    with pytest.raises(Unreadable):
        parse_waits(text)
    endpoint = owner(tmp_path)
    for op, body in (("load", {}), ("remove-bot", {"botId": "b1"})):
        assert call(endpoint, op, body) == (503, UNREADABLE)
    assert path.read_text() == text


def test_a_missing_file_and_a_folder_in_its_place(tmp_path: Path) -> None:
    assert read_waits(tmp_path / "waits.json") == []
    (tmp_path / "waits.json").mkdir()
    with pytest.raises(Damaged, match="EISDIR"):
        read_waits(tmp_path / "waits.json")


def test_a_failed_save_outside_a_commit_leaves_memory_changed() -> None:
    async def full(_: str) -> None:
        raise OSError(28, "full")

    async def run() -> None:
        store = WaitsStore([wait()], full)
        with pytest.raises(OSError, match="full"):
            await store.tick_begin(NOW, [False], {})
        assert store.records() == []
        store = WaitsStore([wait()], full)
        with pytest.raises(OSError, match="full"):
            await store.remove_for_bot("b1")
        assert [one["id"] for one in store.records()] == ["w1"]

    asyncio.run(run())


# ---- Limits ----


def test_fifty_waits_in_all_those_ended_but_unposted_too() -> None:
    async def save(_: str) -> None:
        return None

    ended = {"status": "fired", "text": "x"}
    held = [wait(f"w{n}", botId=f"b{n}", ending=ended) for n in range(49)]
    store = WaitsStore(held, save)
    assert store.limit_refusal("new", "t1") is None
    store = WaitsStore([*held, wait("last", botId="z")], save)
    refusal = store.limit_refusal("new", "t1")
    assert refusal == {
        "state": "refused",
        "status": 409,
        "error": "This computer already keeps 50 waits, the most it holds. Ask the person which ones to stop.",
    }


# ---- The launch line ----


def test_the_launch_line_names_the_owner(tmp_path: Path) -> None:
    line = {"v": 1, "key": "ab" * 32, "socket": "/tmp/x/app.sock", "host": "/tmp/x/host.sock"}
    assert parse_handshake(json.dumps(line)).waits_owner == "here"
    assert parse_handshake(json.dumps({**line, "waitsOwner": "app"})).waits_owner == "app"
    for bad in (True, "yes", None):
        with pytest.raises(HandshakeError):
            parse_handshake(json.dumps({**line, "waitsOwner": bad}))
    for owned, asked in (
        (False, line),
        (False, {**line, "groups": ["automation-waits"]}),
        (True, {**line, "waitsOwner": "app"}),
    ):
        settings = AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path)})
        services = build_services(settings, parse_handshake(json.dumps(asked)))
        assert services.waits_owner is not None
        assert services.waits_owner.owner is owned
    assert not (tmp_path / "waits.json").exists()
