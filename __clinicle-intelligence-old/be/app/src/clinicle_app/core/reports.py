"""The report routes' shared steps (records, usage and traces): a slot per request, the building in worker threads,
and stopping for a caller who is gone.

The event loop must stay free to answer the Node server's liveness ping (be/ai/server/python-app/sidecar.ts) however
many reports run: a request the server stopped waiting for (504) runs on here, and a busy year's CSV takes seconds to
build. Building holds the interpreter lock, so REPORTS_AT_ONCE requests build at a time, REPORTS_WAITING more wait
their turn, and one more is refused at once (503). The waiting turns go round the callers (report_caller): one
caller's queue of exports never holds another's report back by more than one of them each round.
"""

from __future__ import annotations

import asyncio
import json
import sys
from collections import OrderedDict, deque
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Final

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from .host import HostError
from .js_response import JsJSONResponse
from .principal import Principal

REPORTS_AT_ONCE: Final = 2
REPORTS_WAITING: Final = 16
BUSY: Final = "Too many reports are being built at once. Try again in a moment."
FAILED: Final = "The report could not be built."
STOPPED: Final = "the server stopped waiting"
_WAIT_TICK_S: Final = 0.25
_NO_STORE: Final = {"cache-control": "no-store"}


class Busy(Exception):
    """Every slot is taken and the queue is full."""


class CallerGone(Exception):
    """The request's caller is gone: nothing would read its answer."""


async def still_wanted(request: Request) -> None:
    """Raises CallerGone once the request's caller is gone."""
    if await request.is_disconnected():
        raise CallerGone


def report_caller(principal: Principal) -> str:
    """Who a report is for, as the report queue takes turns: a signed-in person, else the session, else the kind of
    caller (this computer, a companion device)."""
    session = principal.session
    if session is not None:
        return f"user:{session.user_id}" if session.user_id else f"session:{session.id}"
    return f"{principal.kind}:{principal.companion_device or ''}"


class ReportSlots:
    """REPORTS_AT_ONCE requests at a time, the next REPORTS_WAITING in turn; shared by the report routes.

    Waiting turns are kept per caller, and a freed slot goes to the first caller in line, who then goes to the back of
    the line if it still waits. Between two turns of one caller every other waiting caller has at most one, and at
    most REPORTS_WAITING are waiting, so the n-th turn a caller waits for comes within n * REPORTS_WAITING slots.

    When every waiting place is taken, a caller holding fewer places than another by more than one takes that caller's
    newest place, which is refused busy as a full queue refuses; so a caller is refused only while no other holds more
    than one place beyond its own."""

    def __init__(self, at_once: int = REPORTS_AT_ONCE, waiting: int = REPORTS_WAITING) -> None:
        self._free = at_once
        self._waiting = waiting
        self._count = 0
        self._turns: OrderedDict[str, deque[asyncio.Future[None]]] = OrderedDict()

    @asynccontextmanager
    async def held(self, request: Request, caller: str = "") -> AsyncGenerator[None]:
        await self._take(request, caller)
        try:
            yield
        finally:
            self._give()

    async def _take(self, request: Request, caller: str) -> None:
        if self._free and not self._count:
            self._free -= 1
            return
        if self._count >= self._waiting and not self._make_room(caller):
            raise Busy
        turn = self._enqueue(caller)
        try:
            while not turn.done():
                await asyncio.wait({turn}, timeout=_WAIT_TICK_S)
                if not turn.done():
                    await still_wanted(request)
        except BaseException:
            if not turn.done():
                turn.cancel()
                self._withdraw(caller, turn)
            elif not turn.cancelled() and turn.exception() is None:
                self._give()
            raise
        turn.result()

    def _enqueue(self, caller: str) -> asyncio.Future[None]:
        turn: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._turns.setdefault(caller, deque()).append(turn)
        self._count += 1
        return turn

    def _make_room(self, caller: str) -> bool:
        """Refuses the newest turn of the caller holding the most places, if it holds more than one beyond `caller`."""
        if not self._turns:
            return False
        most, queue = max(self._turns.items(), key=lambda item: len(item[1]))
        if len(queue) <= len(self._turns.get(caller, ())) + 1:
            return False
        turn = queue.pop()
        self._count -= 1
        if not queue:
            del self._turns[most]
        turn.set_exception(Busy())
        return True

    def _withdraw(self, caller: str, turn: asyncio.Future[None]) -> None:
        queue = self._turns[caller]
        queue.remove(turn)
        self._count -= 1
        if not queue:
            del self._turns[caller]

    def _give(self) -> None:
        while self._turns:
            caller, queue = next(iter(self._turns.items()))
            turn = queue.popleft()
            self._count -= 1
            if queue:
                self._turns.move_to_end(caller)
            else:
                del self._turns[caller]
            if not turn.done():
                turn.set_result(None)
                return
        self._free += 1


def _log(event: str, **fields: object) -> None:
    print(json.dumps({"service": "clinicle-app", "event": event, **fields}), file=sys.stderr, flush=True)


async def answer_report(
    scope: Scope, receive: Receive, send: Send, slots: ReportSlots, respond: Callable[[Request], Awaitable[Response]]
) -> None:
    """Answers one report request in a slot. The app's own failures say nothing of their cause to the caller: a
    question the Node server would not answer (its error text is its own) is logged here and answered 500."""
    request = Request(scope, receive)
    principal = scope.get("state", {}).get("principal")
    caller = report_caller(principal) if isinstance(principal, Principal) else ""
    try:
        async with slots.held(request, caller):
            response = await respond(request)
    except Busy:
        response = JsJSONResponse({"error": BUSY}, status_code=503, headers=_NO_STORE)
    except CallerGone:
        response = JsJSONResponse({"error": STOPPED}, status_code=503, headers=_NO_STORE)
    except HostError as error:
        _log("report-failed", path=scope.get("path"), reason=str(error))
        response = JsJSONResponse({"error": FAILED}, status_code=500, headers=_NO_STORE)
    await response(scope, receive, send)
