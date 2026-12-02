"""The agent platform's writer RPC and ticks, the app's end (agentplatform/write_routes.py): refused unread unless the
app was launched as the writer and the server itself asks, every body refused by its length before any of it is read,
read as JSON.parse reads it, each write's fields checked as the server's client builds them, and nothing written: this
app holds no platform writer yet."""

from __future__ import annotations

import asyncio
import json
import random
from collections.abc import Awaitable
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.agentplatform import write_routes
from clinicle_app.agentplatform.write_routes import NOT_BUILT, NOT_WRITER, PlatformWriteEndpoint
from clinicle_app.core.principal import Principal
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import HandshakeError, build_services, parse_handshake

SERVER = Principal(
    kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0, trust="service", internal=True
)
FORWARDED_SERVICE = Principal(kind="loopback", scopes=("admin",), request_id="rid-3", issued_at_ms=0, trust="service")
CALLER = Principal(kind="loopback", scopes=("admin", "client"), request_id="rid-2", issued_at_ms=0)
ACTOR = {"workspaceId": "ws_1", "kind": "system", "id": "system:member-left", "email": None, "admin": False}
ADMIN = {"workspaceId": "ws_1", "kind": "person", "id": "p:a@x.test", "email": "a@x.test", "admin": True}
ROW = {
    "at": 1_710_000_000_000,
    "actor": "a@x.test",
    "action": "delegation",
    "targetKind": "bot",
    "targetId": "b-2",
    "outcome": "denied",
    "detail": {"from": "b-1"},
}
WRITES: dict[str, dict[str, object]] = {
    "forget-bot": {"bot": "b-1"},
    "sql-agent-draft": {"bot": "b-1", "config": {"botType": "analytics"}, "actor": ADMIN, "note": "Created"},
    "person-left": {"email": "gone@x.test", "actor": ACTOR},
    "audit": {"row": ROW},
    "save-connector": {
        "connector": "sc_1",
        "input": {"name": "clinic", "host": "db.test"},
        "credentialRef": "v_1",
        "actor": ACTOR,
    },
}
TICKS: dict[str, dict[str, object]] = {
    "start": {"auditRetentionDays": 180},
    "work": {},
    "semantic": {},
    "memory-sweep": {},
    "audit-prune": {"days": 180},
}


async def call(
    app: PlatformWriteEndpoint,
    name: str,
    body: object,
    *,
    tick: bool = False,
    principal: Principal = SERVER,
    method: str = "POST",
    length: str | None = "",
    parts: int = 1,
) -> tuple[int, Any, int]:
    """One request: its status, its JSON and how many times the body was received from (0: never read)."""
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    path = f"/internal/platform-{'tick' if tick else 'write'}/{name}"
    said = str(len(raw)) if length == "" else length
    headers = [] if said is None else [(b"content-length", said.encode())]
    scope = {
        "type": "http", "method": method, "path": path, "raw_path": path.encode(), "query_string": b"",
        "headers": headers, "state": {"principal": principal}, "path_params": {"kind" if tick else "op": name},
    }  # fmt: skip
    pieces = [raw[i * len(raw) // parts : (i + 1) * len(raw) // parts] for i in range(parts)]
    sent: list[dict[str, Any]] = []
    reads = 0

    async def receive() -> dict[str, Any]:
        nonlocal reads
        reads += 1
        if reads <= len(pieces):
            return {"type": "http.request", "body": pieces[reads - 1], "more_body": reads < len(pieces)}
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await app(scope, receive, send)  # pyright: ignore[reportArgumentType]
    return int(sent[0]["status"]), json.loads(bytes(sent[1]["body"])), reads


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(coroutine)  # pyright: ignore[reportArgumentType]


def test_every_write_and_tick_is_refused_unread_unless_the_app_was_launched_as_the_writer() -> None:
    app = PlatformWriteEndpoint(writer=False)
    for op, body in WRITES.items():
        assert run(call(app, op, body)) == (403, NOT_WRITER, 0), op
    for kind, body in TICKS.items():
        assert run(call(app, kind, body, tick=True)) == (403, NOT_WRITER, 0), kind


def test_only_the_server_itself_asks_and_only_for_its_own_writes() -> None:
    app = PlatformWriteEndpoint(writer=True)
    refused = (403, {"error": "only the server writes the agent platform"}, 0)
    for principal in (CALLER, FORWARDED_SERVICE):
        assert run(call(app, "forget-bot", WRITES["forget-bot"], principal=principal)) == refused
        assert run(call(app, "work", {}, tick=True, principal=principal)) == refused
    assert run(call(app, "forget-bot", WRITES["forget-bot"], method="GET")) == (405, {"error": "method not allowed"}, 0)
    assert run(call(app, "add-pdf", {})) == (404, {"error": "no agent platform write add-pdf"}, 0)
    assert run(call(app, "resume", {}, tick=True)) == (404, {"error": "no agent platform tick resume"}, 0)


def test_what_the_servers_client_sends_passes_every_check_and_nothing_is_written() -> None:
    app = PlatformWriteEndpoint(writer=True)
    for op, body in WRITES.items():
        assert run(call(app, op, body)) == (501, NOT_BUILT, 1), op
    for kind, body in TICKS.items():
        assert run(call(app, kind, body, tick=True)) == (501, NOT_BUILT, 1), kind
    # A tick's optional field may be left out, as the server leaves it out when it has nothing to say.
    assert run(call(app, "start", {}, tick=True))[0] == 501
    # A principal's owner flags are only ever `true`.
    owner = ADMIN | {"platformOwner": True, "organizationOwner": True}
    assert run(call(app, "person-left", {"email": "g@x.test", "actor": owner}))[0] == 501


def test_a_body_is_refused_by_its_length_before_any_of_it_is_read() -> None:
    app = PlatformWriteEndpoint(writer=True)
    for odd in (None, "-1", "1e3", " 12", "0x10", "1" * 17):
        assert run(call(app, "forget-bot", WRITES["forget-bot"], length=odd)) == (
            411,
            {"error": "a Content-Length is required"},
            0,
        ), odd
    assert run(call(app, "forget-bot", b"{}", length=str(write_routes.BODY_MAX + 1))) == (
        413,
        {"error": "too large"},
        0,
    )
    assert run(call(app, "work", b"{}", tick=True, length=str(write_routes.TICK_BODY_MAX + 1)))[:2] == (
        413,
        {"error": "too large"},
    )
    longer = run(call(app, "forget-bot", b'{"bot":"b-1"}', length="5"))
    assert longer[:2] == (400, {"error": "the body is longer than its Content-Length"})
    shorter = run(call(app, "forget-bot", b'{"bot":"b-1"}', length="40"))
    assert shorter[:2] == (400, {"error": "the body is shorter than its Content-Length"})


def test_the_largest_body_the_server_sends_is_read_and_one_more_byte_is_not() -> None:
    app = PlatformWriteEndpoint(writer=True)

    def body_of(detail: str) -> bytes:
        return json.dumps({"row": ROW | {"detail": {"n": detail}}}, separators=(",", ":")).encode()

    body = body_of("x" * (write_routes.BODY_MAX - len(body_of(""))))
    assert len(body) == write_routes.BODY_MAX
    assert run(call(app, "audit", body, parts=7)) == (501, NOT_BUILT, 7)
    assert run(call(app, "audit", body + b" "))[:2] == (413, {"error": "too large"})


def test_a_body_is_read_as_json_parse_reads_it() -> None:
    app = PlatformWriteEndpoint(writer=True)
    # The last of two keys wins, as in JSON.parse.
    assert run(call(app, "forget-bot", b'{"bot":"no such id!","bot":"b-1"}'))[0] == 501
    assert run(call(app, "forget-bot", b'{"bot":"b-1","bot":"no such id!"}'))[:2] == (
        400,
        {"error": "bot must be an agent id"},
    )
    for odd in (b"", b"{", b"[]", b'"b-1"', b"null", b"\xff\xfe", b"{}x", b"[" * 5_000 + b"]" * 5_000):
        status, answer, _ = run(call(app, "forget-bot", odd))
        assert status == 400 and answer["error"] in ("expected JSON", "expected an object"), odd


@pytest.mark.parametrize(
    ("op", "body", "error"),
    [
        ("forget-bot", {}, "expected bot"),
        ("forget-bot", {"bot": "b-1", "more": 1}, "expected bot"),
        ("forget-bot", {"bot": "b/1"}, "bot must be an agent id"),
        ("forget-bot", {"bot": "b" * 129}, "bot must be an agent id"),
        ("sql-agent-draft", WRITES["sql-agent-draft"] | {"config": []}, "config must be a capability configuration"),
        ("sql-agent-draft", WRITES["sql-agent-draft"] | {"note": "n" * 501}, "note must be a short text"),
        ("sql-agent-draft", WRITES["sql-agent-draft"] | {"actor": ADMIN | {"admin": 1}}, "actor must be a principal"),
        ("sql-agent-draft", WRITES["sql-agent-draft"] | {"actor": ADMIN | {"kind": "x"}}, "actor must be a principal"),
        ("person-left", {"email": "", "actor": ACTOR}, "email must be an address"),
        ("person-left", {"email": "g@x.test", "actor": ACTOR | {"platformOwner": False}}, "actor must be a principal"),
        ("person-left", {"email": "g@x.test", "actor": ACTOR | {"token": "t"}}, "expected admin, email, id, kind,"),
        ("audit", {"row": ROW | {"outcome": "ok"}}, "row must be an audit row"),
        ("audit", {"row": ROW | {"at": -1}}, "row must be an audit row"),
        ("audit", {"row": ROW | {"at": 2**53}}, "row must be an audit row"),
        ("audit", {"row": ROW | {"detail": []}}, "row must be an audit row"),
        ("audit", {"row": {k: v for k, v in ROW.items() if k != "detail"}}, "expected action, actor, at, detail,"),
        ("save-connector", WRITES["save-connector"] | {"input": []}, "input must be a connection"),
        ("save-connector", WRITES["save-connector"] | {"credentialRef": 7}, "credentialRef must be a Vault reference"),
        ("save-connector", WRITES["save-connector"] | {"connector": "sc 1"}, "connector must be a connection's id"),
        ("save-connector", WRITES["save-connector"] | {"connector": None}, "connector must be a connection's id"),
        (
            "save-connector",
            {k: v for k, v in WRITES["save-connector"].items() if k != "connector"},
            "expected actor, connector, credentialRef, input",
        ),
    ],
)
def test_a_write_is_refused_when_it_is_not_what_the_server_sends(op: str, body: object, error: str) -> None:
    status, answer, _ = run(call(PlatformWriteEndpoint(writer=True), op, body))
    assert status == 400 and answer["error"].startswith(error), answer


def test_a_password_sent_with_a_connection_is_refused_and_kept_nowhere() -> None:
    body = WRITES["save-connector"] | {"input": {"name": "clinic", "password": "Pa55-not-here"}}
    assert run(call(PlatformWriteEndpoint(writer=True), "save-connector", body))[:2] == (
        400,
        {"error": "a connection's password is never sent to this app"},
    )


@pytest.mark.parametrize(
    ("kind", "body"),
    [("work", {"x": 1}), ("audit-prune", {}), ("audit-prune", {"days": "1"}), ("start", {"auditRetentionDays": True})],
)
def test_a_tick_is_refused_when_it_is_not_what_the_server_sends(kind: str, body: object) -> None:
    assert run(call(PlatformWriteEndpoint(writer=True), kind, body, tick=True))[0] == 400


def test_random_bodies_are_refused_or_taken_never_failed() -> None:
    app = PlatformWriteEndpoint(writer=True)
    rng = random.Random(55)
    alphabet = b'{}[]",:0123456789abcdefnulltrue\\ \xff'
    answered: set[int] = set()
    for _ in range(1_500):
        op = rng.choice([*WRITES, *TICKS])
        tick = op in TICKS
        size = rng.randrange(0, 80)
        raw = bytes(rng.choice(alphabet) for _ in range(size))
        if rng.random() < 0.3:
            raw = json.dumps((TICKS if tick else WRITES)[op]).encode()[: rng.randrange(0, 60)]
        length: str | None = rng.choice(["", "", "", None, str(size + 1), str(max(0, size - 1))])
        status, answer, _ = run(call(app, op, raw, tick=tick, length=length, parts=rng.randrange(1, 4)))
        answered.add(status)
        assert status in (400, 411, 413, 501) and isinstance(answer.get("error"), str), (op, raw, length, status)
    assert {400, 411} <= answered


def test_the_launch_line_says_whether_the_app_is_the_platforms_writer_never_the_groups(tmp_path: Path) -> None:
    key = "ab" * 32
    line = {"v": 1, "key": key, "socket": "/tmp/x/app.sock", "host": "/tmp/x/host.sock"}
    assert parse_handshake(json.dumps(line)).platform_writer == "here"
    groups = line | {"groups": ["platform-read", "platform-write"]}
    assert parse_handshake(json.dumps(groups)).platform_writer == "here"
    assert parse_handshake(json.dumps(line | {"platformWriter": "app"})).platform_writer == "app"
    with pytest.raises(HandshakeError):
        parse_handshake(json.dumps(line | {"platformWriter": "python"}))
    settings = AppSettings(data_dir=tmp_path)

    def writes(change: dict[str, object]) -> bool:
        endpoint = build_services(settings, parse_handshake(json.dumps(line | change))).platform_write
        assert endpoint is not None
        return endpoint.writer

    assert writes({"platformWriter": "app"})
    assert not writes({}) and not writes({"groups": ["platform-read", "platform-write"]})
