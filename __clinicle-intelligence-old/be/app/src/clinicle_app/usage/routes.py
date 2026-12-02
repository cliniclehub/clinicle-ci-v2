"""`/api/usage` and `/api/usage.csv`: a port of the usage handler in be/ai/server/routes/usage.ts, with the same
parameters, the same 400 messages and the same headers. The traces under `/api/usage/traces` stay with Node (2c).

The Node server forwards only GET for these paths (groups.ts `usage`), after flushing its pending ledger writes. What
the reader may see, the operator's prices, the budget and the currency come from its host socket (core/host.py), read
in the handler's order: the rows and the reader's view, the prices, and after the groups the budget and the currency.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse, csv_response
from ..core.jscompat import UNDEFINED, js_truthy
from ..core.principal import Principal
from ..core.reports import ReportSlots, answer_report, still_wanted
from ..core.threads import in_thread
from ..core.urlencoded import parse_search
from ..records.common import RANGE_ERROR, now_ms, parse_usage_range
from ..records.files import Row
from ..records.views import JsTypeError, Visibility, usage_row
from .ledger import read_report_rows
from .summary import GROUP_BY_ERROR, USAGE_GROUPINGS, summarize_usage, usage_csv

USAGE_PATHS: Final = ("/api/usage", "/api/usage.csv")
_NO_STORE: Final = {"cache-control": "no-store"}


def _error(status: int, message: str) -> Response:
    return JsJSONResponse({"error": message}, status_code=status)


def usage_ask(rows: Sequence[Row]) -> dict[str, list[object]]:
    """What a reader's view of these rows needs the host to answer (private-records.ts usageRow): each thread id as
    the row holds it, each bot, and each routine a routine row names."""
    threads: list[object] = []
    odd: list[object] = []
    bots: list[object] = []
    routines: list[object] = []
    for row in rows:
        thread_id = row.get("threadId", UNDEFINED)
        (threads if isinstance(thread_id, str) else odd).append(thread_id)
        bots.append(row["botId"])
        trigger = cast(Row, row["trigger"])
        routine_id = trigger.get("routineId", UNDEFINED)
        if trigger["kind"] == "routine" and isinstance(routine_id, str) and js_truthy(routine_id):
            routines.append(routine_id)
    return {"threads": threads, "bots": bots, "routines": routines, "odd": odd}


def _prices(facts: dict[str, object]) -> dict[str, object] | None:
    prices = facts.get("prices")
    if prices is not None and not isinstance(prices, dict):
        raise HostError("the server answered prices that are not a price list")
    return cast(dict[str, object] | None, prices)


@dataclass
class UsageEndpoint:
    """An ASGI app for the two paths; Starlette routes each here with every method, and only GET is forwarded."""

    data_dir: Path
    host: HostClient
    now: Callable[[], int] = now_ms
    slots: ReportSlots = field(default_factory=ReportSlots)

    async def _view(self, principal: Principal, rows: Sequence[Row]) -> Visibility:
        ask = usage_ask(rows)
        return await self.host.visibility(
            principal.request_id,
            cast(list[str], ask["threads"]),
            cast(list[str], ask["bots"]),
            cast(list[str], ask["routines"]),
            ask["odd"],
        )

    async def respond(self, request: Request) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        params = parse_search(request.scope.get("query_string", b""))
        date_range = parse_usage_range(params.get("from"), params.get("to"), self.now())
        if date_range is None:
            return _error(400, RANGE_ERROR)
        raw_rows = await in_thread(read_report_rows, self.data_dir, date_range)
        visible = await self._view(principal, raw_rows)
        await still_wanted(request)
        rows = await in_thread(lambda: [usage_row(row, visible) for row in raw_rows])
        prices = _prices(await self.host.usage_facts(principal.request_id, ["prices"]))
        await still_wanted(request)
        if request.url.path == "/api/usage.csv":
            name = f"usage-{date_range.from_iso[:10]}-{date_range.to_iso[:10]}.csv"
            return csv_response(await in_thread(usage_csv, rows, prices), name)
        requested = params.get("groupBy")
        group_by = "bot" if requested is None else requested
        if group_by not in USAGE_GROUPINGS:
            return _error(400, GROUP_BY_ERROR)
        try:
            summary = await in_thread(summarize_usage, rows, group_by, prices)
        except JsTypeError as error:
            # The Node handler sets no-store before it groups the rows, so the 500 a corrupt row causes carries it.
            return JsJSONResponse({"error": str(error)}, status_code=500, headers=_NO_STORE)
        later = await self.host.usage_facts(
            principal.request_id, ["budget", "currency"] if prices is not None else ["budget"]
        )
        await still_wanted(request)
        body = {
            "from": date_range.from_iso,
            "to": date_range.to_iso,
            "groupBy": group_by,
            **summary,
            "budget": later.get("budget"),
            "billing": {"currency": later.get("currency", UNDEFINED)} if prices is not None else None,
        }
        return JsJSONResponse(body, headers=_NO_STORE)

    async def _answer(self, request: Request) -> Response:
        try:
            return await self.respond(request)
        except JsTypeError as error:
            return JsJSONResponse({"error": str(error)}, status_code=500)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await answer_report(scope, receive, send, self.slots, self._answer)
