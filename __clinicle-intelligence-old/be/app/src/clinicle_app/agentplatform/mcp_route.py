"""A turn's governed tool call, the app's end: `POST /internal/platform-mcp` (from
be/ai/server/python-app/platform-mcp.ts), while this app writes agent-platform.db.

The Node server decides who a call is for and whether it may be made (the turn from its verified capability, the
principal proved for it, that the turn is live, the department rule), and says so in the signed claims: `ctx` is
`{turn, principal}`, with `run` for a `start_workflow` call it recorded, the id that run must be given. The body is
`{method, params}`, what the model sent; nothing in it says who the call is for.

Refused, before anything is read, unless the launch line made this app the platform's writer and the principal is the
one the server signs for its own calls (`s1.`), which its forwarding never signs: neither a forwarded request's
principal nor the turn's own capability reaches this. Then, as the writer RPC (write_routes.py), a body is refused past
BODY_MAX by its Content-Length before any of it is read, and the claims and the body are checked as the server's client
builds them.

This app holds no platform runtime yet: a call that passes every check is answered 501, which the server answers its
turn as a call the app did not run.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Final, cast

from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from ..core.js_response import JsJSONResponse
from ..core.principal import Principal, is_server_call
from .write_routes import NOT_WRITER, Refused, json_object, principal_of, read_body

MCP_PATH: Final = "/internal/platform-mcp"
# platform-mcp.ts PLATFORM_MCP_BODY_MAX.
BODY_MAX: Final = 2 * 1024 * 1024
METHODS: Final = ("tools/list", "tools/call")
NOT_BUILT: Final = {"error": "this app does not run the agent platform's tools yet"}
_ID_MAX: Final = 256


@dataclass(frozen=True)
class ToolCall:
    """One call as the Node server vouches for it (`turn`, `principal`, `run`) and as the model sent it (`params`)."""

    bot: str
    thread: str
    generation: str
    principal: dict[str, object]
    method: str
    params: object = None
    run: str | None = None


def _id(value: object) -> str | None:
    return value if isinstance(value, str) and 0 < len(value) <= _ID_MAX else None


def _object(value: object) -> dict[str, object] | None:
    return cast(dict[str, object], value) if isinstance(value, dict) else None


def tool_call(context: Mapping[str, object], asked: dict[str, object]) -> ToolCall:
    """The call the signed claims and the body make, or Refused."""
    keys = set(context)
    if not {"turn", "principal"} <= keys or keys - {"turn", "principal", "run"}:
        raise Refused(400, "the call must name its turn and principal")
    turn = _object(context["turn"])
    if turn is None or set(turn) != {"botId", "threadId", "generation"}:
        raise Refused(400, "turn must be {botId, threadId, generation}")
    bot, thread, generation = _id(turn["botId"]), _id(turn["threadId"]), _id(turn["generation"])
    if bot is None or thread is None or generation is None:
        raise Refused(400, "turn must be {botId, threadId, generation}")
    principal = principal_of(context["principal"])
    method = asked.get("method")
    if set(asked) - {"method", "params"} or not isinstance(method, str) or method not in METHODS:
        raise Refused(400, "expected {method, params} with tools/list or tools/call")
    if method == "tools/list" and "params" in asked:
        raise Refused(400, "tools/list takes no params")
    params = asked.get("params")
    run: str | None = None
    if "run" in context:
        run = _id(context["run"])
        name = (_object(params) or {}).get("name")
        if run is None or method != "tools/call" or name != "start_workflow":
            raise Refused(400, "only a start_workflow call names a run")
    return ToolCall(bot, thread, generation, principal, method, params, run)


@dataclass
class PlatformMcpEndpoint:
    """An ASGI app for MCP_PATH."""

    # The launch line made this app the agent platform's writer (`platformWriter: "app"`); fixed for its life.
    writer: bool

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)

    async def respond(self, request: Request) -> JsJSONResponse:
        if not self.writer:
            return JsJSONResponse(NOT_WRITER, status_code=403)
        principal: object = getattr(request.state, "principal", None)
        if not isinstance(principal, Principal) or not is_server_call(principal):
            return JsJSONResponse({"error": "only the server calls the agent platform's tools"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        try:
            tool_call(principal.context, json_object(await read_body(request, BODY_MAX)))
        except Refused as refusal:
            return JsJSONResponse({"error": refusal.error}, status_code=refusal.status)
        return JsJSONResponse(NOT_BUILT, status_code=501)
