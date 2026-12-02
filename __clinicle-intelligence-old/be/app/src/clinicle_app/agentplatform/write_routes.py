"""The agent platform's writer RPC and its ticks, the app's end: `POST /internal/platform-write/<op>` (from
be/ai/server/python-app/platform-writer.ts) and `POST /internal/platform-tick/<kind>` (platform-ticks.ts).

Refused, before anything is read, unless the launch line made this app the platform's writer (`platformWriter:
"app"`, the one value the Node server works out: sidecar.py) and the principal is the one the server signs for its own
calls (`s1.`), which its forwarding never signs.

A body is JSON its Content-Length gives (411 without one), refused past BODY_MAX (TICK_BODY_MAX for a tick) before
any of it is read, held only as it arrives, and read as `JSON.parse` reads it (a duplicate key's last value wins). Each
op's fields are checked as the server's client builds them; nothing else is taken. No body carries a secret: a SQL
connection's password stays in the server's Vault and only its reference comes here.

This app holds no writer of the platform's store yet: a write or tick that passes every check is answered 501, so the
server keeps it as a write the app did not take.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final, cast

from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from ..core.js_response import JsJSONResponse
from ..core.jscompat import JsonSyntaxError, js_json_loads
from ..core.principal import is_server_call

WRITE_PATH: Final = "/internal/platform-write/{op}"
TICK_PATH: Final = "/internal/platform-tick/{kind}"
# platform-writer.ts PLATFORM_WRITE_BODY_MAX and platform-ticks.ts PLATFORM_TICK_BODY_MAX.
BODY_MAX: Final = 64 * 1024
TICK_BODY_MAX: Final = 4 * 1024
NOT_WRITER: Final = {"error": "this app is not the agent platform's writer"}
NOT_BUILT: Final = {"error": "this app does not write the agent platform's store yet"}
_SAFE_INTEGER_MAX: Final = 2**53 - 1
_LENGTH: Final = re.compile(r"[0-9]{1,16}")
_ID: Final = re.compile(r"[0-9A-Za-z_-]{1,128}")
_OUTCOMES: Final = ("allowed", "denied", "error")
_KINDS: Final = ("owner", "person", "system")
_TEXT_MAX: Final = 1024
_OWNER_FLAGS: Final = frozenset({"platformOwner", "organizationOwner"})


class Refused(Exception):
    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status
        self.error = error


def _text(value: object, *, limit: int = _TEXT_MAX, empty: bool = False) -> bool:
    return isinstance(value, str) and (empty or bool(value)) and len(value) <= limit


def _object(value: object) -> dict[str, object] | None:
    return cast(dict[str, object], value) if isinstance(value, dict) else None


def _exactly(asked: dict[str, object], required: set[str], optional: frozenset[str] = frozenset()) -> None:
    keys = set(asked)
    if not required <= keys or keys - required - optional:
        raise Refused(400, f"expected {', '.join(sorted(required | optional))}")


def principal_of(value: object) -> dict[str, object]:
    """A platform principal (agent-platform/principal.ts Principal) as the server sends one."""
    principal = _object(value)
    if principal is None:
        raise Refused(400, "actor must be a principal")
    _exactly(principal, {"workspaceId", "kind", "id", "email", "admin"}, _OWNER_FLAGS)
    email = principal["email"]
    if (
        not _text(principal["workspaceId"])
        or principal["kind"] not in _KINDS
        or not _text(principal["id"])
        or not (email is None or _text(email, limit=320))
        or not isinstance(principal["admin"], bool)
        or any(principal.get(flag, True) is not True for flag in _OWNER_FLAGS)
    ):
        raise Refused(400, "actor must be a principal")
    return principal


def _bot(value: object) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise Refused(400, "bot must be an agent id")
    return value


def _forget_bot(asked: dict[str, object]) -> None:
    _exactly(asked, {"bot"})
    _bot(asked["bot"])


def _sql_agent_draft(asked: dict[str, object]) -> None:
    _exactly(asked, {"bot", "config", "actor", "note"})
    _bot(asked["bot"])
    if _object(asked["config"]) is None:
        raise Refused(400, "config must be a capability configuration")
    principal_of(asked["actor"])
    if not _text(asked["note"], limit=500, empty=True):
        raise Refused(400, "note must be a short text")


def _person_left(asked: dict[str, object]) -> None:
    _exactly(asked, {"email", "actor"})
    if not _text(asked["email"], limit=320):
        raise Refused(400, "email must be an address")
    principal_of(asked["actor"])


def _safe_integer(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= _SAFE_INTEGER_MAX


def _audit(asked: dict[str, object]) -> None:
    _exactly(asked, {"row"})
    row = _object(asked["row"])
    if row is None:
        raise Refused(400, "row must be an audit row")
    _exactly(row, {"at", "actor", "action", "targetKind", "targetId", "outcome", "detail"})
    if (
        not _safe_integer(row["at"])
        or not _text(row["actor"])
        or not _text(row["action"], limit=200)
        or not _text(row["targetKind"], limit=200)
        or not _text(row["targetId"], limit=_TEXT_MAX, empty=True)
        or row["outcome"] not in _OUTCOMES
        or _object(row["detail"]) is None
    ):
        raise Refused(400, "row must be an audit row")


def _save_connector(asked: dict[str, object]) -> None:
    _exactly(asked, {"connector", "input", "credentialRef", "actor"})
    # The server's id: the Vault entry it kept is bound to the connection under it.
    if not isinstance(asked["connector"], str) or not _ID.fullmatch(asked["connector"]):
        raise Refused(400, "connector must be a connection's id")
    connector = _object(asked["input"])
    if connector is None:
        raise Refused(400, "input must be a connection")
    if "password" in connector:
        # The server keeps every password in its Vault: one sent here is a bug on its side, and never stored.
        raise Refused(400, "a connection's password is never sent to this app")
    reference = asked["credentialRef"]
    if not (reference is None or _text(reference, limit=200)):
        raise Refused(400, "credentialRef must be a Vault reference")
    principal_of(asked["actor"])


def _no_fields(asked: dict[str, object]) -> None:
    _exactly(asked, set())


def _days(field: str, *, required: bool) -> Callable[[dict[str, object]], None]:
    def check(asked: dict[str, object]) -> None:
        _exactly(asked, {field} if required else set(), frozenset() if required else frozenset({field}))
        value = asked.get(field, 1)
        if not isinstance(value, int | float) or isinstance(value, bool):
            raise Refused(400, f"{field} must be a number")

    return check


WRITES: Final[dict[str, Callable[[dict[str, object]], None]]] = {
    "forget-bot": _forget_bot,
    "sql-agent-draft": _sql_agent_draft,
    "person-left": _person_left,
    "audit": _audit,
    "save-connector": _save_connector,
}
TICKS: Final[dict[str, Callable[[dict[str, object]], None]]] = {
    "start": _days("auditRetentionDays", required=False),
    "work": _no_fields,
    "semantic": _no_fields,
    "memory-sweep": _no_fields,
    "audit-prune": _days("days", required=True),
}


async def read_body(request: Request, limit: int) -> bytes:
    """The body its Content-Length gives, refused past `limit` before any of it is read."""
    declared = request.headers.get("content-length", "")
    if not _LENGTH.fullmatch(declared):
        raise Refused(411, "a Content-Length is required")
    size = int(declared)
    if size > limit:
        raise Refused(413, "too large")
    body = bytearray()
    async for part in request.stream():
        if len(part) > size - len(body):
            raise Refused(400, "the body is longer than its Content-Length")
        body += part
    if len(body) != size:
        raise Refused(400, "the body is shorter than its Content-Length")
    return bytes(body)


def json_object(body: bytes) -> dict[str, object]:
    try:
        asked = js_json_loads(body.decode("utf-8", "replace"))
    except (JsonSyntaxError, RecursionError) as error:
        raise Refused(400, "expected JSON") from error
    found = _object(asked)
    if found is None:
        raise Refused(400, "expected an object")
    return found


@dataclass
class PlatformWriteEndpoint:
    """An ASGI app for the writer RPC's and the ticks' paths."""

    # The launch line made this app the agent platform's writer (`platformWriter: "app"`); fixed for its life.
    writer: bool

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)

    async def respond(self, request: Request) -> JsJSONResponse:
        if not self.writer:
            return JsJSONResponse(NOT_WRITER, status_code=403)
        if not is_server_call(getattr(request.state, "principal", None)):
            return JsJSONResponse({"error": "only the server writes the agent platform"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        params = request.path_params
        is_tick = "kind" in params
        name = cast(str, params.get("kind" if is_tick else "op", ""))
        checks = TICKS if is_tick else WRITES
        check = checks.get(name)
        if check is None:
            what = "tick" if is_tick else "write"
            return JsJSONResponse({"error": f"no agent platform {what} {name}"}, status_code=404)
        try:
            check(json_object(await read_body(request, TICK_BODY_MAX if is_tick else BODY_MAX)))
        except Refused as refusal:
            return JsJSONResponse({"error": refusal.error}, status_code=refusal.status)
        return JsJSONResponse(NOT_BUILT, status_code=501)
