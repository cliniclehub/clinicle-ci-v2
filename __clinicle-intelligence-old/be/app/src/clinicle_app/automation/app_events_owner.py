"""`POST /internal/auto-app/<op>`: the app as the only writer of app-triggers.json (Slice 7f), called by
be/ai/server/python-app/app-triggers-owner.ts, which sends one operation at a time, in the server's own order.

Single writer, as the webhooks' owner (webhooks_owner.py):
- Refused, before anything is read, unless the launch line made this app the owner (`appEventsOwner: "app"`) and the
  principal is the one the server signs for its own calls (`s1.`).
- An exclusive flock on `DATA_DIR/python-app/app-triggers-owner.lock`, taken before the file is first read and held for
  the process's life. While another process holds it, this one reads and writes nothing (503).
- Every rename asks first that the server is still there, that the lease is held and that the request is still open.
- One operation at a time, first come first served.

The file is read at this process's first operation (always `load`); a later `load`, which follows an operation the
server gave up on, writes what memory holds. Every reply holds the records, the cursor the server
acks with next, whether the file was unreadable, and the operation's frames; the attempts too on a load and after a
failure. An operation that ends as TypeScript's would throw answers `failed` (with `question` when the server's own step
threw). The questions go over the host socket, for this request: `/v1/auto-app-<call>`. A question the server does not
answer ends the operation (500): nothing is saved, what was changed in memory is let go, and the file is read again at
the next `load`, as after a stop in the middle of a batch.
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
from .app_events_store import AppEventsStore, Row, State, file_text, read_state
from .webhooks_store import Ask, QuestionThrew

APP_EVENTS_PATH: Final = "/internal/auto-app/{op}"
_NUMBER: Final = (int, float)
# Each operation's body: its keys and their JSON types.
OPS: Final[dict[str, dict[str, type | tuple[type, ...]]]] = {
    "load": {"now": _NUMBER, "pollerId": str},
    "insert": {"record": dict},
    "edit": {"at": int, "id": str, "assign": dict, "drop": list, "save": bool},
    "restore": {"id": str, "at": _NUMBER, "assign": dict, "drop": list},
    "remove": {"id": str, "at": int, "now": _NUMBER},
    "save": {},
    "receive": {"now": _NUMBER, "ack": _NUMBER, "events": list},
}
_EVENT: Final[dict[str, type | tuple[type, ...]]] = {"seq": _NUMBER, "id": str, "kind": str, "receivedAt": _NUMBER}
LEASE_WAIT_S: Final = 5.0
# The largest operation the server sends: one automation's record, or fifty events' previews.
BODY_MAX: Final = 8 * 1024 * 1024
NOT_OWNER: Final = {"error": "this app is not the app events' owner"}
NO_LEASE: Final = {"error": "another process still owns the app events"}


class _Refused(Exception):
    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status


def _stderr(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def _typed(row: object, shape: dict[str, type | tuple[type, ...]]) -> Row:
    if not isinstance(row, dict):
        raise _Refused(400, "expected an object")
    found = cast(Row, row)
    for key, kind in shape.items():
        value = found.get(key)
        if not isinstance(value, kind) or (isinstance(value, bool) and kind is not bool):
            raise _Refused(400, f"{key} is not what this operation takes")
    return found


def _asking(host: HostClient, rid: str) -> Ask:
    async def ask(call: str, question: Row) -> Row:
        answer = await host.ask(rid, f"/v1/auto-app-{call}", question)
        threw = answer.get("threw")
        if isinstance(threw, dict):
            raise QuestionThrew(str(cast(Row, threw).get("message")), None)
        return answer

    return ask


async def _run(store: AppEventsStore, op: str, body: Row, ask: Ask) -> None:
    text = body.__getitem__
    match op:
        case "load":
            return
        case "insert":
            await store.insert(cast(Row, text("record")))
        case "edit":
            await store.edit(
                cast(int, text("at")),
                cast(str, text("id")),
                cast(Row, text("assign")),
                cast(list[object], text("drop")),
                cast(bool, text("save")),
            )
        case "restore":
            await store.restore(
                cast(str, text("id")),
                cast(float, text("at")),
                cast(Row, text("assign")),
                cast(list[object], text("drop")),
            )
        case "remove":
            await store.remove(cast(str, text("id")), cast(int, text("at")), cast(float, text("now")))
        case "save":
            await store.save()
        case _:  # receive
            events = [_typed(event, _EVENT) for event in cast(list[object], text("events"))]
            await store.receive(events, cast(float, text("ack")), cast(float, text("now")), ask)


@dataclass
class AppEventsOwnerEndpoint:
    """An ASGI app for `/internal/auto-app/{op}`."""

    data_dir: Path
    host: HostClient | None
    # The launch line made this app the app events' owner; fixed for its life.
    owner: bool
    # Set once the server's end of stdin closed: nothing is renamed after that.
    parent_gone: threading.Event = field(default_factory=threading.Event)
    log: Callable[[str], None] = _stderr
    lease: WriterLease | None = None
    _store: AppEventsStore | None = None
    _failures: dict[str, int] = field(default_factory=dict[str, int])
    _lock: asyncio.Lock | None = None
    _request: Request | None = None

    def __post_init__(self) -> None:
        if self.lease is None:
            self.lease = WriterLease(self.data_dir / "python-app" / "app-triggers-owner.lock")

    @property
    def path(self) -> Path:
        return self.data_dir / "app-triggers.json"

    def alive(self) -> bool:
        """Whether this process may still rename: its server is there, and it holds the owner's lease."""
        return not self.parent_gone.is_set() and self.lease is not None and self.lease.held()

    async def _save(self, state: State, cursor: float) -> None:
        request = self._request
        if request is not None and await request.is_disconnected():
            raise NotCommitted("the server stopped waiting for this operation")

        # The text too is made off the loop: a full log of attempts is large. Nothing changes the state meanwhile.
        def write() -> None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_atomic(self.path, file_text(state, cursor).encode("utf-8", "replace"), may_commit=self.alive)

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
            return JsJSONResponse({"error": "only the server changes the app events"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        op = cast(str, request.path_params.get("op", ""))
        if op not in OPS:
            return JsJSONResponse({"error": f"no app events operation {op}"}, status_code=404)
        rid = cast(Principal, request.state.principal).request_id
        try:
            body = _typed(await self._body(request), OPS[op])
            if self._lock is None:
                self._lock = asyncio.Lock()
            async with self._lock:
                return await self._operation(request, op, body, _asking(self.host, rid))
        except _Refused as refusal:
            return JsJSONResponse({"error": str(refusal)}, status_code=refusal.status)

    async def _operation(self, request: Request, op: str, body: Row, ask: Ask) -> JsJSONResponse:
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
                    return JsJSONResponse({"error": "load the app events first"}, status_code=409)
                state = await anyio.to_thread.run_sync(
                    read_state, self.path, cast(float, body["now"]), cast(str, body["pollerId"])
                )
                if state.unreadable:
                    self.log("app events: ignoring unreadable app-triggers.json")
                self._store = AppEventsStore(state, self._save, self._failures)
            return await self._answered(self._store, op, body, ask, again=again)
        except HostError as error:
            self._store = None
            return JsJSONResponse({"error": str(error)}, status_code=500)
        finally:
            self._request = None

    async def _body(self, request: Request) -> object:
        data = bytearray()
        async for part in request.stream():
            data += part
            if len(data) > BODY_MAX:
                raise _Refused(413, "too large")
        try:
            return js_json_loads(data.decode("utf-8", "replace"))
        except JsonSyntaxError as error:
            raise _Refused(400, "expected JSON") from error

    async def _answered(
        self, store: AppEventsStore, op: str, body: Row, ask: Ask, *, again: bool = False
    ) -> JsJSONResponse:
        """The operation's answer with the records as it left them, whether it ended or threw."""
        store.frames = []
        failed: Row | None = None
        try:
            # Loaded again: an operation the server gave up on may have left a removal in memory only. Written now, as
            # the server, which reads it as made, sends it no second time.
            if again:
                await store.save()
            await _run(store, op, body, ask)
        except QuestionThrew as threw:
            failed = {"message": str(threw), "question": True}
        except NotCommitted as error:
            failed = {"message": str(error), "code": "not-committed"}
        except OSError as error:
            code = errno.errorcode.get(error.errno or 0, "unknown")
            self.log(f"app events {op}: {code} {error}")
            failed = {"message": f"{code}: app-triggers.json could not be saved", "code": code}
        state = store.state
        reply: Row = {
            "pollerId": state.poller_id,
            "cursor": state.cursor,
            "unreadable": state.unreadable,
            "triggers": state.triggers,
            "deleted": state.deleted,
            "frames": store.frames,
        }
        if state.too_deep:
            reply["tooDeep"] = True
        if failed is not None:
            reply["failed"] = failed
        if op == "load" or failed is not None:
            reply["attempts"] = state.attempts
        return JsJSONResponse(reply)
