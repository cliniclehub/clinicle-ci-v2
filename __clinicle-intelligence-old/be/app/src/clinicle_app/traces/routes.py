"""`/api/usage/traces` and `/api/usage/traces/<id>`: ports of the trace routes in be/ai/server/routes/usage.ts, with
the same parameters, the same 400 and 404 messages and the same headers.

The Node server forwards only GET, on exactly the paths its route answers (groups.ts `traces`), after flushing its
pending ledger writes. The id is read from the raw path, as Node's route reads it, and decoded as
`decodeURIComponent` decodes it. The list sets no-store before it is built, so a list that fails still carries it; one
trace sets it after, so a trace that fails does not.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Final

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient
from ..core.js_response import JsJSONResponse
from ..core.jsvalues import JsTypeError, JsURIError, decode_uri_component
from ..core.principal import Principal
from ..core.reports import ReportSlots, answer_report, still_wanted
from ..core.threads import in_thread
from ..core.urlencoded import parse_search
from ..records.common import RANGE_ERROR, now_ms, parse_usage_range
from .files import NodeReadError
from .service import PAGE_MAX, TitleError, TraceService

TRACES_PATH: Final = "/api/usage/traces"
TRACE_PATH: Final = re.compile(r"^/api/usage/traces/([^/]{1,600})\Z")
_DIGITS: Final = re.compile(r"[0-9]{1,7}")
_AT: Final = re.compile(r"[0-9]{10,14}")
_PAGE_ERROR: Final = f"offset must be a whole number and limit 1 to {PAGE_MAX}"
_NO_STORE: Final = {"cache-control": "no-store"}
# What the TypeScript route fails with too, answered with its message as Node's handler answers it.
_FAILURES: Final = (JsTypeError, JsURIError, NodeReadError, TitleError)


def _error(status: int, message: str, headers: dict[str, str] | None = None) -> Response:
    return JsJSONResponse({"error": message}, status_code=status, headers=headers)


def _whole(raw: str | None, fallback: int, most: int) -> int | None:
    """routes/usage.ts whole: 1 to 7 ASCII digits, no more than `most`."""
    if raw is None:
        return fallback
    return int(raw) if _DIGITS.fullmatch(raw) and int(raw) <= most else None


@dataclass
class TracesEndpoint:
    """An ASGI app for the trace paths; Starlette routes each here with every method, and only GET is forwarded."""

    data_dir: Path
    host: HostClient
    now: Callable[[], int] = now_ms
    slots: ReportSlots = field(default_factory=ReportSlots)
    service: TraceService = field(init=False)

    def __post_init__(self) -> None:
        self.service = TraceService(self.data_dir, self.host, self.now)

    async def _list(self, request: Request, principal: Principal, params: bytes) -> Response:
        search = parse_search(params)
        date_range = parse_usage_range(search.get("from"), search.get("to"), self.now())
        if date_range is None:
            return _error(400, RANGE_ERROR)
        offset = _whole(search.get("offset"), 0, 10_000_000)
        limit = _whole(search.get("limit"), 50, PAGE_MAX)
        if offset is None or not limit:
            return _error(400, _PAGE_ERROR)
        try:
            body = await self.service.list(
                principal.request_id, date_range, offset, limit, partial(still_wanted, request)
            )
        except _FAILURES as error:
            return _error(500, str(error), _NO_STORE)
        return await in_thread(lambda: JsJSONResponse(body, headers=_NO_STORE))

    async def _detail(self, request: Request, principal: Principal, raw_id: str, params: bytes) -> Response:
        try:
            trace_id = decode_uri_component(raw_id)
        except JsURIError:
            return _error(400, "not a trace id")
        around = parse_search(params).get("at")
        if around is not None and not _AT.fullmatch(around):
            return _error(400, "at must be a time in milliseconds")
        try:
            found = await self.service.detail(
                principal.request_id, trace_id, None if around is None else int(around), partial(still_wanted, request)
            )
        except _FAILURES as error:
            return _error(500, str(error))
        if found is None:
            return _error(404, "no such trace", _NO_STORE)
        return await in_thread(lambda: JsJSONResponse(found, headers=_NO_STORE))

    async def respond(self, request: Request) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        query: bytes = request.scope.get("query_string", b"")
        raw_path = request.scope.get("raw_path") or request.url.path.encode("utf-8")
        path = raw_path.decode("latin-1")
        if path == TRACES_PATH:
            return await self._list(request, principal, query)
        trace = TRACE_PATH.search(path)
        if trace is None:
            return _error(404, "not found")
        return await self._detail(request, principal, trace[1], query)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await answer_report(scope, receive, send, self.slots, self.respond)
