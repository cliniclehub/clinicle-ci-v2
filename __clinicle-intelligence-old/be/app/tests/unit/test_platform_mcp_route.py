"""A turn's governed tool call, the app's end (agentplatform/mcp_route.py): refused unread unless the app was launched
as the platform's writer and the server itself asks, never a forwarded request nor the turn's own capability; the body
refused by its length before any of it is read; the signed claims and the body checked as the server's client builds
them; and nothing run: this app holds no platform runtime yet."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Awaitable
from dataclasses import replace
from typing import Any

import httpx
import pytest

from clinicle_app.agentplatform import mcp_route
from clinicle_app.agentplatform.mcp_route import MCP_PATH, NOT_BUILT, PlatformMcpEndpoint, ToolCall, tool_call
from clinicle_app.agentplatform.write_routes import NOT_WRITER, PlatformWriteEndpoint, Refused
from clinicle_app.app import AppServices, create_app
from clinicle_app.core.principal import Principal, PrincipalVerifier, sign_principal

TURN = {"botId": "orchestrator", "threadId": "t-1", "generation": "g-1"}
ALICE = {"workspaceId": "ws_1", "kind": "person", "id": "p:a@x.test", "email": "a@x.test", "admin": False}
CONTEXT: dict[str, object] = {"turn": TURN, "principal": ALICE}
LIST: dict[str, object] = {"method": "tools/list"}
CALL: dict[str, object] = {"method": "tools/call", "params": {"name": "sql_query", "arguments": {"sql": "SELECT 1"}}}
START: dict[str, object] = {"method": "tools/call", "params": {"name": "start_workflow", "arguments": {}}}
SERVER = Principal(
    kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0, trust="service", internal=True,
    context=CONTEXT,
)  # fmt: skip
ONLY_SERVER = {"error": "only the server calls the agent platform's tools"}


def run(coroutine: Awaitable[Any]) -> Any:
    return asyncio.run(coroutine)  # pyright: ignore[reportArgumentType]


async def call(
    app: PlatformMcpEndpoint,
    body: object,
    *,
    principal: object = SERVER,
    method: str = "POST",
    length: str | None = "",
) -> tuple[int, Any, int]:
    """One request: its status, its JSON and how many times the body was received from (0: never read)."""
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    said = str(len(raw)) if length == "" else length
    headers = [] if said is None else [(b"content-length", said.encode())]
    scope = {
        "type": "http", "method": method, "path": MCP_PATH, "raw_path": MCP_PATH.encode(), "query_string": b"",
        "headers": headers, "state": {} if principal is None else {"principal": principal},
    }  # fmt: skip
    sent: list[dict[str, Any]] = []
    reads = 0

    async def receive() -> dict[str, Any]:
        nonlocal reads
        reads += 1
        if reads == 1:
            return {"type": "http.request", "body": raw, "more_body": False}
        await asyncio.Event().wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await app(scope, receive, send)  # pyright: ignore[reportArgumentType]
    return int(sent[0]["status"]), json.loads(bytes(sent[1]["body"])), reads


def test_every_call_is_refused_unread_unless_the_app_was_launched_as_the_writer() -> None:
    app = PlatformMcpEndpoint(writer=False)
    for body in (LIST, CALL):
        assert run(call(app, body)) == (403, NOT_WRITER, 0)


@pytest.mark.parametrize(
    "principal",
    [
        None,
        # Forwarded requests: the desktop owner, and a loopback service caller whose claims name a turn and a person.
        Principal(kind="loopback", scopes=("admin", "client"), request_id="r", issued_at_ms=0, context=CONTEXT),
        Principal(kind="loopback", scopes=("admin",), request_id="r", issued_at_ms=0, trust="service", context=CONTEXT),
        Principal(kind="session", scopes=("admin",), request_id="r", issued_at_ms=0, context=CONTEXT, internal=True),
        replace(SERVER, trust=None),
        replace(SERVER, kind="session"),
        {"kind": "loopback", "trust": "service", "internal": True},
    ],
)
def test_only_the_servers_own_principal_calls_whatever_another_claims(principal: object) -> None:
    assert run(call(PlatformMcpEndpoint(writer=True), CALL, principal=principal)) == (403, ONLY_SERVER, 0)


def test_what_the_servers_client_sends_passes_every_check_and_nothing_runs() -> None:
    app = PlatformMcpEndpoint(writer=True)
    for body in (LIST, CALL, {"method": "tools/call"}, {"method": "tools/call", "params": None}):
        assert run(call(app, body)) == (501, NOT_BUILT, 1), body
    started = replace(SERVER, context=CONTEXT | {"run": "run_1"})
    assert run(call(app, START, principal=started)) == (501, NOT_BUILT, 1)
    owner = ALICE | {"kind": "owner", "email": None, "platformOwner": True, "organizationOwner": True}
    assert run(call(app, LIST, principal=replace(SERVER, context=CONTEXT | {"principal": owner})))[0] == 501
    assert run(call(app, LIST, method="GET")) == (405, {"error": "method not allowed"}, 0)


def test_the_call_is_the_signed_claims_and_the_models_body_apart() -> None:
    made = tool_call(CONTEXT | {"run": "run_1"}, START)
    assert made == ToolCall("orchestrator", "t-1", "g-1", ALICE, "tools/call", START["params"], "run_1")
    # Nothing the model sends names the turn, the person or the run.
    forged = {"name": "x", "turn": {"botId": "other"}, "principal": ALICE | {"admin": True}, "run": "run_2"}
    made = tool_call(CONTEXT, {"method": "tools/call", "params": forged})
    assert (made.bot, made.principal, made.run, made.params) == ("orchestrator", ALICE, None, forged)


@pytest.mark.parametrize(
    "context",
    [
        {},
        {"turn": TURN},
        {"principal": ALICE},
        CONTEXT | {"auth": {}},
        CONTEXT | {"turn": []},
        CONTEXT | {"turn": TURN | {"token": "t"}},
        CONTEXT | {"turn": {k: v for k, v in TURN.items() if k != "generation"}},
        CONTEXT | {"turn": TURN | {"botId": ""}},
        CONTEXT | {"turn": TURN | {"threadId": 7}},
        CONTEXT | {"turn": TURN | {"generation": "g" * 257}},
        CONTEXT | {"principal": None},
        CONTEXT | {"principal": ALICE | {"admin": "yes"}},
        CONTEXT | {"principal": ALICE | {"kind": "root"}},
        CONTEXT | {"principal": ALICE | {"token": "t"}},
        CONTEXT | {"principal": ALICE | {"platformOwner": False}},
        CONTEXT | {"principal": {k: v for k, v in ALICE.items() if k != "email"}},
        CONTEXT | {"run": ""},
        CONTEXT | {"run": 1},
        CONTEXT | {"run": None},
    ],
)
def test_claims_the_server_never_signs_are_refused(context: dict[str, object]) -> None:
    status, answer, _ = run(call(PlatformMcpEndpoint(writer=True), START, principal=replace(SERVER, context=context)))
    assert status == 400 and isinstance(answer["error"], str), answer


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"method": "resources/list"},
        {"method": ["tools/list"]},
        LIST | {"params": {}},
        LIST | {"params": None},
        CALL | {"principal": ALICE},
        CALL | {"turn": TURN},
        CALL | {"run": "run_1"},
        [],
        "tools/list",
        b"{",
        b"\xff",
        b"[" * 5_000 + b"]" * 5_000,
    ],
)
def test_bodies_the_server_never_sends_are_refused(body: object) -> None:
    status, answer, _ = run(call(PlatformMcpEndpoint(writer=True), body))
    assert status == 400 and isinstance(answer["error"], str), answer


@pytest.mark.parametrize("body", [LIST, CALL, {"method": "tools/call"}, {"method": "tools/call", "params": [1]}])
def test_only_a_start_workflow_call_names_a_run(body: dict[str, object]) -> None:
    principal = replace(SERVER, context=CONTEXT | {"run": "run_1"})
    assert run(call(PlatformMcpEndpoint(writer=True), body, principal=principal))[:2] == (
        400,
        {"error": "only a start_workflow call names a run"},
    )
    with pytest.raises(Refused):
        tool_call(principal.context, body)


def test_a_body_is_refused_by_its_length_before_any_of_it_is_read() -> None:
    app = PlatformMcpEndpoint(writer=True)
    assert run(call(app, LIST, length=None)) == (411, {"error": "a Content-Length is required"}, 0)
    assert run(call(app, LIST, length=str(mcp_route.BODY_MAX + 1))) == (413, {"error": "too large"}, 0)

    def body_of(size: int) -> bytes:
        return json.dumps({"method": "tools/call", "params": {"name": "x" * size}}).encode()

    largest = body_of(mcp_route.BODY_MAX - len(body_of(0)))
    assert len(largest) == mcp_route.BODY_MAX
    assert run(call(app, largest))[0] == 501
    assert run(call(app, largest + b" "))[0] == 413


KEY = bytes(range(32))


def _claims(path: str, rid: str, method: str = "POST") -> dict[str, object]:
    auth = {"kind": "loopback", "scopes": ["admin"], "trust": "service"}
    claims = {"rid": rid, "iat": time.time_ns() // 1_000_000, "method": method, "path": path}
    return claims | {"auth": auth, "ctx": CONTEXT}


async def _ask(services: AppServices, headers: dict[str, str], path: str = MCP_PATH) -> tuple[int, Any]:
    app = create_app(PrincipalVerifier(KEY), services)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://python-app") as client:
        response = await client.post(path, content=json.dumps(LIST), headers=headers)
    return response.status_code, response.json()


def _header(path: str, rid: str, *, internal: bool, key: bytes = KEY) -> dict[str, str]:
    return {"x-clinicle-principal": sign_principal(key, _claims(path, rid), internal=internal)}


def test_through_the_app_only_the_servers_internal_principal_reaches_the_route() -> None:
    writer = AppServices(platform_write=PlatformWriteEndpoint(writer=True))
    assert run(_ask(writer, _header(MCP_PATH, "a", internal=True))) == (501, NOT_BUILT)
    # A forwarded request's principal, even with a service caller's claims and a turn in them.
    status, answer = run(_ask(writer, _header(MCP_PATH, "b", internal=False)))
    assert (status, answer["error"]) == (401, "principal was issued for another request")
    # A forwarded principal relabelled as the server's own does not verify.
    relabelled = "s1" + _header(MCP_PATH, "c", internal=False)["x-clinicle-principal"][2:]
    assert run(_ask(writer, {"x-clinicle-principal": relabelled}))[0] == 401
    assert run(_ask(writer, {}))[0] == 401
    # The turn's capability is nothing here.
    assert run(_ask(writer, {"authorization": "Bearer " + "a" * 48}))[0] == 401
    assert run(_ask(writer, _header(MCP_PATH, "d", internal=True, key=bytes(32))))[0] == 401
    # Signed for another internal path, or for the public one the turns call on the server.
    assert run(_ask(writer, _header("/internal/platform-tick/work", "e", internal=True)))[0] == 401
    public = "/api/internal/platform/mcp"
    assert run(_ask(writer, _header(public, "f", internal=True), public))[0] == 401
    assert run(_ask(writer, _header(public, "g", internal=False), public))[0] == 404
    reader = AppServices(platform_write=PlatformWriteEndpoint(writer=False))
    assert run(_ask(reader, _header(MCP_PATH, "h", internal=True))) == (403, NOT_WRITER)
    # An app built without the platform's endpoints has no such route.
    assert run(_ask(AppServices(), _header(MCP_PATH, "i", internal=True)))[0] == 404


def test_a_principal_is_accepted_once() -> None:
    app = create_app(PrincipalVerifier(KEY), AppServices(platform_write=PlatformWriteEndpoint(writer=True)))
    header = _header(MCP_PATH, "once", internal=True)

    async def twice() -> list[int]:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://python-app") as client:
            return [(await client.post(MCP_PATH, content=json.dumps(LIST), headers=header)).status_code for _ in "ab"]

    assert run(twice()) == [501, 401]
