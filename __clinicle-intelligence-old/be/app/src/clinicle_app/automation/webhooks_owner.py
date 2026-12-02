"""`POST /internal/auto-hook/<op>`: the app as the only writer of webhooks.json (Slice 7e), called by
be/ai/server/python-app/webhooks-owner.ts, which sends one operation at a time, in the server's own order.

Single writer, as the waits' owner (waits_owner.py):
- Refused, before anything is read, unless the launch line made this app the owner (`webhooksOwner: "app"`) and the
  principal is the one the server signs for its own calls (`s1.`).
- An exclusive flock on `DATA_DIR/python-app/webhooks-owner.lock`, taken before the file is first read and held for the
  process's life. While another process holds it, this one reads and writes nothing (503).
- Every rename asks first that the server is still there, that the lease is held and that the request is still open.
- One operation at a time, first come first served.

The file is read once, at this process's first operation (always `load`); a later `load`, which follows an operation
the server got no answer to, writes what memory holds. Every reply holds the webhooks, whether the file was unreadable,
and the operation's frames; the attempts too on a load and after a failure. An operation that ends
as TypeScript's would throw answers `failed` (with `question` when the server's own step threw). The questions go over
the host socket, for this request: `/v1/auto-hook-<call>`. A question the server does not answer ends the operation
(500): nothing is guessed. `webhook-key` is never read here.
"""

from __future__ import annotations

import asyncio
import errno
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

import anyio.to_thread
from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse
from ..core.jscompat import JsonSyntaxError, js_json_loads
from ..core.principal import Principal, is_server_call
from ..knowledgebase.write_routes import WriterLease
from ..knowledgebase.writer import NotCommitted, write_atomic
from .webhooks import Failed
from .webhooks_store import (
    Ask,
    QuestionThrew,
    Row,
    State,
    WebhooksStore,
    error_message,
    file_text,
    read_state,
)

WEBHOOKS_PATH: Final = "/internal/auto-hook/{op}"
# Each operation's body: its keys and their JSON types.
_NOW: Final = (int, float)
OPS: Final[dict[str, dict[str, type | tuple[type, ...]]]] = {
    "load": {"now": _NOW},
    "create": {"record": dict},
    "adopt": {},
    "update": {"patch": dict},
    "remove": {"id": str, "now": _NOW},
    "restore": {"id": str, "now": _NOW},
    "rotate": {"id": str, "secretHash": str, "sealedSecret": str, "now": _NOW},
    "remove-bot": {"botId": str},
    "deliver": {
        "id": str,
        "endpointId": str,
        "byPerson": bool,
        "requested": str,
        "freshId": str,
        "now": _NOW,
        "event": dict,
    },
    "room-done": {
        "id": str,
        "endpointId": str,
        "deliveryId": str,
        "at": _NOW,
        "now": _NOW,
        "event": dict,
        "ok": bool,
        "snapshot": dict,
    },
    "unauthorized": {"id": str, "count": int, "event": dict, "now": _NOW},
    "rejected": {"id": str, "status": int, "reason": str, "event": dict, "now": _NOW},
}
LEASE_WAIT_S: Final = 5.0
# The largest operation the server sends: one webhook's record, far smaller.
BODY_MAX: Final = 8 * 1024 * 1024
NOT_OWNER: Final = {"error": "this app is not the webhooks' owner"}
NO_LEASE: Final = {"error": "another process still owns the webhooks"}


class _Refused(Exception):
    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status


def _stderr(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def _checked(op: str, body: Row) -> Row:
    for key, kind in OPS[op].items():
        value = body.get(key)
        if not isinstance(value, kind) or (isinstance(value, bool) and kind is not bool):
            raise _Refused(400, f"{key} is not what this operation takes")
    return body


def _asking(host: HostClient, rid: str) -> Ask:
    async def ask(call: str, question: Row) -> Row:
        answer = await host.ask(rid, f"/v1/auto-hook-{call}", question)
        threw = answer.get("threw")
        if isinstance(threw, dict):
            told = cast(Row, threw)
            status = told.get("status")
            raise QuestionThrew(str(told.get("message")), status if isinstance(status, int) else None)
        return answer

    return ask


async def _run(store: WebhooksStore, op: str, body: Row, ask: Ask) -> object:
    text = body.__getitem__
    match op:
        case "load":
            return None
        case "create":
            return await store.create(cast(Row, text("record")))
        case "adopt":
            if "record" in body:
                return await store.create(cast(Row, body["record"]))
            return await store.patch(cast(Row, body.get("patch")), ask)
        case "update":
            return await store.patch(cast(Row, text("patch")), ask)
        case "remove":
            return await store.remove(cast(str, text("id")), cast(float, text("now")), ask)
        case "restore":
            return await store.restore(cast(str, text("id")), cast(float, text("now")), ask)
        case "rotate":
            return await store.rotate(
                cast(str, text("id")),
                cast(str, text("secretHash")),
                cast(str, text("sealedSecret")),
                cast(float, text("now")),
            )
        case "remove-bot":
            await store.remove_for_bot(cast(str, text("botId")), ask)
            return None
        case "deliver":
            return await store.deliver(body, ask)
        case "room-done":
            return await store.room_done(body)
        case "unauthorized":
            store.record_unauthorized(
                cast(str, text("id")), cast(int, text("count")), cast(Row, text("event")), cast(float, text("now"))
            )
            return None
        case _:  # rejected
            await store.record_rejected(
                text("id"),
                text("status"),
                cast(str, text("reason")),
                cast(Row, text("event")),
                cast(float, text("now")),
            )
            return None


@dataclass
class WebhooksOwnerEndpoint:
    """An ASGI app for `/internal/auto-hook/{op}`."""

    data_dir: Path
    host: HostClient | None
    # The launch line made this app the webhooks' owner; fixed for its life.
    owner: bool
    # Set once the server's end of stdin closed: nothing is renamed after that.
    parent_gone: threading.Event = field(default_factory=threading.Event)
    log: Callable[[str], None] = _stderr
    lease: WriterLease | None = None
    _store: WebhooksStore | None = None
    _lock: asyncio.Lock | None = None
    _request: Request | None = None

    def __post_init__(self) -> None:
        if self.lease is None:
            self.lease = WriterLease(self.data_dir / "python-app" / "webhooks-owner.lock")

    @property
    def path(self) -> Path:
        return self.data_dir / "webhooks.json"

    def alive(self) -> bool:
        """Whether this process may still rename: its server is there, and it holds the owner's lease."""
        return not self.parent_gone.is_set() and self.lease is not None and self.lease.held()

    async def _save(self, state: State) -> None:
        request = self._request
        if request is not None and await request.is_disconnected():
            raise NotCommitted("the server stopped waiting for this operation")

        # The text too is made off the loop: a full log of attempts is megabytes. Nothing changes the state meanwhile.
        def write() -> None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_atomic(self.path, file_text(state).encode("utf-8", "replace"), may_commit=self.alive)

        await anyio.to_thread.run_sync(write)

    async def _leased(self) -> bool:
        lease = cast(WriterLease, self.lease)
        if lease.held():
            return True
        deadline = asyncio.get_running_loop().time() + LEASE_WAIT_S
        while not await anyio.to_thread.run_sync(lease.take):
            if asyncio.get_running_loop().time() >= deadline:
                return False
            await asyncio.sleep(0.1)
        return True

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)

    async def respond(self, request: Request) -> JsJSONResponse:
        if not self.owner or self.host is None:
            return JsJSONResponse(NOT_OWNER, status_code=403)
        if not is_server_call(getattr(request.state, "principal", None)):
            return JsJSONResponse({"error": "only the server changes the webhooks"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        op = cast(str, request.path_params.get("op", ""))
        if op not in OPS:
            return JsJSONResponse({"error": f"no webhooks operation {op}"}, status_code=404)
        try:
            body = _checked(op, await self._body(request))
        except _Refused as refusal:
            return JsJSONResponse({"error": str(refusal)}, status_code=refusal.status)
        rid = cast(Principal, request.state.principal).request_id
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            if self.parent_gone.is_set() or not await self._leased():
                return JsJSONResponse(NO_LEASE, status_code=503)
            # Given up on while it waited: nothing of it is done.
            if await request.is_disconnected():
                return JsJSONResponse({"error": "the server stopped waiting"}, status_code=503)
            self._request = request
            again = op == "load" and self._store is not None
            try:
                if self._store is None:
                    if op != "load":
                        return JsJSONResponse({"error": "load the webhooks first"}, status_code=409)
                    state = await anyio.to_thread.run_sync(read_state, self.path, cast(float, body["now"]))
                    if state.unreadable:
                        self.log("webhooks: ignoring unreadable webhooks.json")
                    self._store = WebhooksStore(state, self._save)
                return await self._answered(self._store, op, body, _asking(self.host, rid), again=again)
            except HostError as error:
                return JsJSONResponse({"error": str(error)}, status_code=500)
            finally:
                self._request = None

    async def _body(self, request: Request) -> Row:
        data = bytearray()
        async for part in request.stream():
            data += part
            if len(data) > BODY_MAX:
                raise _Refused(413, "too large")
        try:
            body = js_json_loads(data.decode("utf-8", "replace"))
        except JsonSyntaxError as error:
            raise _Refused(400, "expected JSON") from error
        if not isinstance(body, dict):
            raise _Refused(400, "expected an object")
        return cast(Row, body)

    async def _answered(
        self, store: WebhooksStore, op: str, body: Row, ask: Ask, *, again: bool = False
    ) -> JsJSONResponse:
        """The operation's answer with the records as it left them, whether it ended or threw."""
        store.frames = []
        extra: Row
        try:
            # Loaded again: an operation got no answer, and may have left a delete, a gone bot's webhooks or a pause in
            # memory only. Written now, as sending that operation again would find nothing left to do.
            if again:
                await store.save()
            extra = {"result": await _run(store, op, body, ask)}
        except Failed as failed:
            extra = {"failed": {"status": failed.status, "message": failed.message}}
        except QuestionThrew as threw:
            status = {} if threw.status is None else {"status": threw.status}
            extra = {"failed": {"message": str(threw), "question": True, **status}}
        except NotCommitted as error:
            extra = {"failed": {"message": str(error), "code": "not-committed"}}
        except OSError as error:
            code = errno.errorcode.get(error.errno or 0, "unknown")
            self.log(f"webhooks {op}: {code} {error}")
            extra = {"failed": {"message": error_message(error), "code": code}}
        reply: Row = {
            "webhooks": store.state.webhooks,
            "unreadable": store.state.unreadable,
            "frames": store.frames,
            **extra,
        }
        if op == "load" or "failed" in extra:
            reply["attempts"] = store.state.attempts
        return JsJSONResponse(reply)
