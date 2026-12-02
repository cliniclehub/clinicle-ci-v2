"""`/api/decisions`, `/api/decisions.csv`, `/api/admin-activity` and `/api/admin-activity.csv`: ports of the handlers
in be/ai/server/routes/status.ts, with the same parameters, the same 400 messages and the same headers.

The Node server forwards only GET for these paths (groups.ts `records`). What the reader may see and the held-secret
scrub come from the Node server's host socket (core/host.py), the retention window and whether recording is on from
the request's signed principal (`ctx`). Reading the logs and building the reports runs in worker threads, a few
requests at a time (core/reports.py).
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse, csv_response
from ..core.jscompat import UNDEFINED, iso_ms, js_slice, js_string_to_number
from ..core.principal import Principal
from ..core.redact import texts_for_held_scrub
from ..core.reports import ReportSlots, answer_report, still_wanted
from ..core.threads import in_thread
from ..core.urlencoded import parse_search
from .common import DAY_MS, RANGE_ERROR, DateRange, now_ms, parse_usage_range
from .files import Row, read_admin_activity_range, read_decision_range, read_decisions
from .views import (
    WHAT_ERROR,
    JsTypeError,
    Visibility,
    activity_csv,
    activity_entries,
    admin_action_shown,
    decision_row,
    decisions_csv,
    parse_activity_what,
    shows_decision,
)

RECORDS_PATHS: Final = ("/api/decisions", "/api/decisions.csv", "/api/admin-activity", "/api/admin-activity.csv")
_LIMIT_ERROR: Final = "limit must be a positive whole number"
_ACTIVITY_RANGE_ERROR: Final = "from and to must be dates (YYYY-MM-DD), from no later than to, at most a year apart"
_NO_STORE: Final = {"cache-control": "no-store"}


def _whole_positive(text: str) -> int | None:
    """`Number(text)` that `Number.isInteger` accepts and is above 0, or None."""
    value = js_string_to_number(text)
    if not math.isfinite(value) or not value.is_integer() or value <= 0:
        return None
    return int(value)


def _error(status: int, message: str) -> Response:
    return JsJSONResponse({"error": message}, status_code=status)


def _held_texts(rows: Sequence[Row]) -> list[str]:
    return [text for row in rows for text in texts_for_held_scrub(row)]


def _shown_decisions(raw_rows: Sequence[Row], visible: Visibility) -> tuple[list[Row], list[str]]:
    rows = [decision_row(row, visible) for row in raw_rows]
    return rows, _held_texts(rows)


def _shown_activity(
    raw_decisions: Sequence[Row], raw_actions: Sequence[Row], visible: Visibility
) -> tuple[list[Row], list[Row], list[str]]:
    decisions = [decision_row(row, visible) for row in raw_decisions]
    actions = [row for row in raw_actions if admin_action_shown(row, visible)]
    return decisions, actions, _held_texts(decisions)


def _listed_decisions(data_dir: Path, date_range: DateRange, what: str) -> list[Row]:
    """The decisions in the range the activity list for `what` shows (decision_row keeps a row's source)."""
    return [row for row in read_decision_range(data_dir, date_range) if shows_decision(row, what)]


@dataclass
class RecordsEndpoint:
    """An ASGI app for the four paths; Starlette routes each here with every method, and only GET is forwarded."""

    data_dir: Path
    host: HostClient
    now: Callable[[], int] = now_ms
    slots: ReportSlots = field(default_factory=ReportSlots)

    async def _visibility(self, principal: Principal, decisions: Sequence[Row], actions: Sequence[Row]) -> Visibility:
        threads = [cast(str, row["threadId"]) for row in decisions]
        bots = [row["botId"] for row in decisions if isinstance(row.get("botId"), str)]
        for row in actions:
            target = row.get("target")
            if not isinstance(target, dict):
                continue
            target_row = cast(Row, target)
            if target_row.get("kind") == "bot" and isinstance(target_row.get("id"), str):
                bots.append(cast(str, target_row["id"]))
        return await self.host.visibility(principal.request_id, threads, cast(list[str], bots))

    async def _held(self, request: Request, principal: Principal, texts: Sequence[str]) -> Callable[[str], str]:
        scrubbed = await self.host.scrub_held(principal.request_id, texts)
        await still_wanted(request)

        def held(text: str) -> str:
            try:
                return scrubbed[text]
            except KeyError:
                raise HostError("the report needs a text the server was not asked to scrub") from None

        return held

    async def respond(self, request: Request) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        path = request.url.path
        params = parse_search(request.scope.get("query_string", b""))
        if path == "/api/decisions":
            raw = params.get("limit")
            limit = 200
            if raw is not None:
                parsed = _whole_positive(raw)
                if parsed is None:
                    return _error(400, _LIMIT_ERROR)
                limit = parsed
            rows = await in_thread(read_decisions, self.data_dir, limit)
            visible = await self._visibility(principal, rows, [])
            await still_wanted(request)
            return await in_thread(lambda: JsJSONResponse({"decisions": [decision_row(row, visible) for row in rows]}))
        if path == "/api/decisions.csv":
            date_range = parse_usage_range(params.get("from"), params.get("to"), self.now())
            if date_range is None:
                return _error(400, RANGE_ERROR)
            raw_rows = await in_thread(read_decision_range, self.data_dir, date_range)
            visible = await self._visibility(principal, raw_rows, [])
            await still_wanted(request)
            rows, texts = await in_thread(_shown_decisions, raw_rows, visible)
            held = await self._held(request, principal, texts)
            name = f"decisions-{date_range.from_iso[:10]}-{date_range.to_iso[:10]}.csv"
            return csv_response(await in_thread(decisions_csv, rows, held), name)
        # /api/admin-activity and /api/admin-activity.csv
        now = self.now()
        start = params.get("from") or iso_ms(now - 29 * DAY_MS)[:10]
        date_range = parse_usage_range(start, params.get("to"), now)
        if date_range is None:
            return _error(400, _ACTIVITY_RANGE_ERROR)
        what = parse_activity_what(params.get("what"))
        if what is None:
            return _error(400, WHAT_ERROR)
        raw_decisions = await in_thread(_listed_decisions, self.data_dir, date_range, what)
        raw_actions = await in_thread(read_admin_activity_range, self.data_dir, date_range)
        visible = await self._visibility(principal, raw_decisions, raw_actions)
        await still_wanted(request)
        decisions, actions, texts = await in_thread(_shown_activity, raw_decisions, raw_actions, visible)
        held = await self._held(request, principal, texts)
        who = js_slice(params.get("who") or "", 0, 200)
        entries = await in_thread(activity_entries, decisions, actions, what, who, held)
        if path.endswith(".csv"):
            return csv_response(
                await in_thread(activity_csv, entries),
                f"activity-{date_range.from_iso[:10]}-{date_range.to_iso[:10]}.csv",
            )
        raw_limit = params.get("limit")
        limit_value = 500.0 if raw_limit is None else js_string_to_number(raw_limit)
        whole = math.isfinite(limit_value) and limit_value.is_integer() and limit_value > 0
        limit = min(int(limit_value), 5_000) if whole else 500
        context = principal.context
        body = {
            "entries": entries[:limit],
            "total": len(entries),
            "from": date_range.from_iso,
            "to": date_range.to_iso,
            "retentionDays": context.get("retentionDays", UNDEFINED),
            "recording": context.get("recording", UNDEFINED),
        }
        return await in_thread(lambda: JsJSONResponse(body, headers=_NO_STORE))

    async def _answer(self, request: Request) -> Response:
        try:
            return await self.respond(request)
        except JsTypeError as error:
            return JsJSONResponse({"error": str(error)}, status_code=500)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await answer_report(scope, receive, send, self.slots, self._answer)
