"""`POST /internal/auto-wait/<op>`: the app as the only writer of waits.json (Slice 7d), called by
be/ai/server/python-app/waits-owner.ts, which sends one operation at a time, in the server's own order.

Single writer:
- Refused, before anything is read, unless the launch line made this app the owner (`waitsOwner: "app"`, the one value
  the server works out at start) and the principal is the one the server signs for its own calls (`s1.`).
- The owner's lease: an exclusive flock on `DATA_DIR/python-app/waits-owner.lock`, taken before the file is first read
  and held for the process's life (knowledgebase/write_routes.py WriterLease). While another process holds it (an
  earlier app that outlived its server), this one reads and writes nothing (503).
- Every rename asks first that the server is still there (stdin open), that the lease is held and that the request is
  still open; a write refused so leaves the old file.
- One operation at a time, first come first served: one the server gave up on finishes (its questions then fail)
  before the next begins.

The file is read once, at this process's first operation (an app restarted while the server runs reads it again, and no
TypeScript restart rule applies: waits have none). `boot` names this process's copy: an operation that refers to a
record by its number (`saw`, `tick-settle`) and names another copy is answered `stale` and changes nothing.

Every reply holds `boot`, the records as they are now, and `poke` (a commit happened: the server pokes its timer).
A step the server's own callback threw in (`showCard`) answers `threw`; a save that failed answers `failed`. The
questions go over the host socket, for this request: `/v1/auto-wait-alive`, `-post`, `-follow-up`, `-card`,
`-show-card`. A question the server does not answer ends the operation (500): nothing is guessed.
"""

from __future__ import annotations

import asyncio
import errno
import secrets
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
from .waits_store import (
    UNREADABLE_WAITS,
    Damaged,
    HostThrew,
    InvalidTime,
    Row,
    Unreadable,
    WaitsStore,
    read_waits,
)

WAITS_PATH: Final = "/internal/auto-wait/{op}"
OPS: Final = frozenset(
    {
        "load",
        "limit",
        "create",
        "cancel",
        "remove-bot",
        "note-busy",
        "cancel-bot",
        "switch-off",
        "tick-begin",
        "saw",
        "tick-settle",
    }
)
# How long an operation waits for the owner's lease (an earlier app that is stopping) before the server is told 503.
LEASE_WAIT_S: Final = 5.0
# The largest operation the server sends: a settle's verdicts or one new wait, both far smaller.
BODY_MAX: Final = 8 * 1024 * 1024
NOT_OWNER: Final = {"error": "this app is not the waits' owner"}
NO_LEASE: Final = {"error": "another process still owns the waits"}
UNREADABLE: Final = {"error": "this app cannot read waits.json, so it changes nothing; start without automation-waits"}


class _Refused(Exception):
    def __init__(self, status: int, error: str) -> None:
        super().__init__(error)
        self.status = status


def _stderr(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


def _answer(answer: dict[str, object], path: str, key: str) -> object:
    if key not in answer:
        raise HostError(f"the server answered {path} with no {key}")
    return answer[key]


@dataclass
class _Host:
    """waits_store.WaitHost over the host socket, for request `rid`."""

    host: HostClient
    rid: str

    async def _ask(self, path: str, question: dict[str, object]) -> dict[str, object]:
        return await self.host.ask(self.rid, path, question)

    async def alive(self, waits: list[Row], bots: list[str]) -> tuple[list[bool], dict[str, object]]:
        path = "/v1/auto-wait-alive"
        asked: dict[str, object] = {
            "waits": [{"botId": wait["botId"], "threadId": wait["threadId"]} for wait in waits],
            "bots": bots,
        }
        answer = await self._ask(path, asked)
        if answer.get("threw") is True:
            raise HostThrew("the server could not say which chats are there")
        alive, busy = _answer(answer, path, "alive"), _answer(answer, path, "busy")
        if (
            not isinstance(alive, list)
            or len(cast(list[object], alive)) != len(waits)
            or not all(isinstance(one, bool) for one in cast(list[object], alive))
            or not isinstance(busy, list)
            or len(cast(list[object], busy)) != len(bots)
        ):
            raise HostError(f"the server answered {path} with other chats")
        return cast(list[bool], alive), dict(zip(bots, cast(list[object], busy), strict=True))

    async def post(self, wait: Row, notice: Row) -> bool:
        path = "/v1/auto-wait-post"
        answer = await self._ask(path, {"wait": wait, "notice": notice})
        if answer.get("threw") is True:
            raise HostThrew("the server's post threw")
        posted = _answer(answer, path, "posted")
        if not isinstance(posted, bool):
            raise HostError(f"the server answered {path} with no posted")
        return posted

    async def follow_up(self, wait: Row) -> None:
        await self._ask("/v1/auto-wait-follow-up", {"wait": wait})

    async def settle_card(self, wait: Row, how: str) -> None:
        await self._ask("/v1/auto-wait-card", {"wait": wait, "how": how})

    async def show_card(self, wait: Row) -> str | None:
        path = "/v1/auto-wait-show-card"
        answer = await self._ask(path, {"wait": wait})
        if answer.get("threw") is True:
            raise HostThrew("the server's showCard threw")
        card = answer.get("cardMessageId")
        if card is not None and not isinstance(card, str):
            raise HostError(f"the server answered {path} with no card id")
        return card


def _field(body: Row, key: str, kind: type | tuple[type, ...]) -> object:
    value = body.get(key)
    if isinstance(value, bool) and kind is not bool:
        raise _Refused(400, f"{key} is not what this operation takes")
    if not isinstance(value, kind):
        raise _Refused(400, f"{key} is not what this operation takes")
    return value


def _now(body: Row) -> float:
    return cast(float, _field(body, "now", (int, float)))


def _text(body: Row, key: str) -> str:
    return cast(str, _field(body, key, str))


def _row(body: Row, key: str) -> Row:
    return cast(Row, _field(body, key, dict))


@dataclass
class WaitsOwnerEndpoint:
    """An ASGI app for `/internal/auto-wait/{op}`."""

    data_dir: Path
    host: HostClient | None
    # The launch line made this app the waits' owner; fixed for its life.
    owner: bool
    # Set once the server's end of stdin closed: nothing is renamed after that.
    parent_gone: threading.Event = field(default_factory=threading.Event)
    log: Callable[[str], None] = _stderr
    lease: WriterLease | None = None
    boot: str = field(default_factory=lambda: secrets.token_hex(16))
    _store: WaitsStore | None = None
    _lock: asyncio.Lock | None = None
    _request: Request | None = None

    def __post_init__(self) -> None:
        if self.lease is None:
            self.lease = WriterLease(self.data_dir / "python-app" / "waits-owner.lock")

    @property
    def path(self) -> Path:
        return self.data_dir / "waits.json"

    def alive(self) -> bool:
        """Whether this process may still rename: its server is there, and it holds the owner's lease."""
        return not self.parent_gone.is_set() and self.lease is not None and self.lease.held()

    async def _save(self, text: str) -> None:
        request = self._request
        if request is not None and await request.is_disconnected():
            raise NotCommitted("the server stopped waiting for this operation")

        def write() -> None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_atomic(self.path, text.encode("utf-8"), may_commit=self.alive)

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
            return JsJSONResponse({"error": "only the server changes the waits"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        op = cast(str, request.path_params.get("op", ""))
        if op not in OPS:
            return JsJSONResponse({"error": f"no waits operation {op}"}, status_code=404)
        try:
            body = await self._body(request)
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
            try:
                if self._store is None:
                    self._store = await self._open()
                return await self._answered(self._store, op, body, _Host(self.host, rid))
            except Unreadable:
                return JsJSONResponse(UNREADABLE, status_code=503)
            except _Refused as refusal:
                return JsJSONResponse({"error": str(refusal)}, status_code=refusal.status)
            except HostError as error:
                return JsJSONResponse({"error": str(error)}, status_code=500)
            finally:
                self._request = None

    async def _open(self) -> WaitsStore:
        try:
            records = await anyio.to_thread.run_sync(read_waits, self.path)
        except Damaged as error:
            self.log(f"waits: ignoring unreadable {self.path}: {error}")
            return WaitsStore([], self._save, self.log, damaged=True)
        return WaitsStore(records, self._save, self.log)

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

    async def _answered(self, store: WaitsStore, op: str, body: Row, host: _Host) -> JsJSONResponse:
        """The operation's answer with the records as it left them, whether it ended or a save in it failed."""
        extra: Row
        try:
            extra = await self._run(store, op, body, host)
        except HostThrew:
            extra = {"threw": True}
        except Damaged:
            extra = {"failed": {"message": UNREADABLE_WAITS, "status": 503}}
        except InvalidTime as error:
            extra = {"failed": {"message": str(error)}}
        except NotCommitted as error:
            extra = {"failed": {"message": str(error), "code": "not-committed"}}
        except OSError as error:
            code = errno.errorcode.get(error.errno or 0, "unknown")
            self.log(f"waits {op}: {code} {error}")
            extra = {"failed": {"message": f"{code}: waits.json could not be saved", "code": code}}
        poke, store.poke = store.poke, False
        if store.damaged:
            extra = {"unreadable": True, **extra}
        return JsJSONResponse({"boot": self.boot, "waits": store.records(), "poke": poke, **extra})

    async def _run(self, store: WaitsStore, op: str, body: Row, host: _Host) -> Row:
        match op:
            case "load":
                return {}
            case "limit":
                refusal = store.limit_refusal(_text(body, "botId"), _text(body, "threadId"))
                return {"result": refusal}
            case "create":
                asked, condition, verdict = _row(body, "input"), _row(body, "condition"), _row(body, "verdict")
                for row, key in ((asked, "botId"), (asked, "threadId"), (asked, "label"), (condition, "kind")):
                    _text(row, key)
                return {"result": await store.create(asked, condition, verdict, _now(body), host)}
            case "cancel":
                return {"result": await store.cancel(_text(body, "id"), _text(body, "botId"), host)}
            case "remove-bot":
                return {"result": await store.remove_for_bot(_text(body, "botId"))}
            case "note-busy":
                await store.note_bot_busy(_text(body, "botId"))
                return {}
            case "cancel-bot":
                await store.cancel_for_bot(_text(body, "botId"), host)
                return {}
            case "switch-off":
                keys = body.get("keys")
                if keys is not None and not isinstance(keys, list):
                    raise _Refused(400, "keys is not what this operation takes")
                only = None if keys is None else frozenset(str(key) for key in cast(list[object], keys))
                done, failed = await store.switch_off(only, host)
                return {"result": {"done": done, "failures": failed}}
            case "tick-begin":
                now = _now(body)
                records = store.records()
                bots = list(
                    dict.fromkeys(
                        cast(str, condition["botId"])
                        for condition in (cast(Row, record["condition"]) for record in records)
                        if condition["kind"] == "bot_idle"
                    )
                )
                alive, busy = await host.alive(records, bots)
                return {"now": now, "due": await store.tick_begin(now, alive, busy)}
            case "saw":
                if body.get("boot") != self.boot:
                    return {"stale": True}
                store.saw_text(int(cast(int, _field(body, "serial", int))))
                return {}
            case _:  # tick-settle
                if body.get("boot") != self.boot:
                    return {"stale": True}
                verdicts: dict[int, Row] = {}
                for entry in cast(list[object], _field(body, "verdicts", list)):
                    pair = cast(list[object], entry) if isinstance(entry, list) else []
                    if len(pair) != 2 or not isinstance(pair[0], int) or not isinstance(pair[1], dict):
                        raise _Refused(400, "verdicts is not what this operation takes")
                    verdicts[pair[0]] = cast(Row, pair[1])
                await store.settle(_now(body), verdicts, host)
                return {}
