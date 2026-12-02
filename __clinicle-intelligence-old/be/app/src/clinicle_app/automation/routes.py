from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Final, cast

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse
from ..core.jscompat import js_json_dumps
from ..core.jsvalues import JsTypeError
from ..core.principal import Principal
from ..core.reports import ReportSlots, answer_report, still_wanted
from ..core.threads import in_thread
from ..core.urlencoded import SearchParams, parse_search
from ..routines._coerce import TooDeep
from .views import Row, Seen, routine_runs_for, routines_body, routines_with_health, wake_body, webhooks_body

ROUTINES_PATH: Final = "/api/routines"
WAKE_PATH: Final = "/api/routines/wake"
WEBHOOKS_PATH: Final = "/api/webhooks"
AUTOMATION_PATHS: Final = (ROUTINES_PATH, WAKE_PATH, WEBHOOKS_PATH)


class ReparsedJSONResponse(Response):
    """A JSON reply the Node server parses and writes again with JSON.stringify before its reader gets it: only the
    values and their key order reach the reader, never json.dumps's spacing, escapes or number spelling. A number
    that is not finite (a hand-edited 1e400) is written null, as JSON.stringify writes it."""

    media_type = "application/json"

    def render(self, content: object) -> bytes:
        try:
            return json.dumps(content, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("ascii")
        except ValueError:
            return cast(str, js_json_dumps(content)).encode("utf-8")


def _missing(key: str) -> HostError:
    return HostError(f"the server's automation state has no {key}")


def _rows(state: Row, key: str) -> list[Row]:
    rows = state.get(key)
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in cast(list[object], rows)):
        raise _missing(key)
    return cast(list[Row], rows)


def _number(state: Row, key: str) -> float:
    value = state.get(key)
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise _missing(key)
    return float(value)


def _flags(seen: Row, key: str, count: int) -> list[bool]:
    flags = seen.get(key)
    if not isinstance(flags, list) or len(cast(list[object], flags)) != count:
        raise _missing(f"view of each of its {key}")
    return [flag is True for flag in cast(list[object], flags)]


def _seen(state: Row) -> Row:
    seen = state.get("seen")
    if not isinstance(seen, dict):
        raise _missing("view")
    return cast(Row, seen)


def _uncloned(state: Row, runs: list[Row]) -> dict[int, str]:
    """What the server threw copying each run it could not copy, by `id(run)`."""
    found = state.get("uncloned", {})
    if not isinstance(found, dict):
        raise _missing("uncloned runs")
    messages: dict[int, str] = {}
    for place, message in cast(dict[str, object], found).items():
        if not (place.isdecimal() and int(place) < len(runs) and isinstance(message, str)):
            raise _missing("uncloned runs")
        messages[id(runs[int(place)])] = message
    return messages


def _routines_answer(state: Row, params: SearchParams) -> Response:
    routines, runs, seen = _rows(state, "routines"), _rows(state, "runs"), _seen(state)
    platform, hidden = state.get("platform"), seen.get("hiddenThreads")
    if not isinstance(platform, str):
        raise _missing("platform")
    if not isinstance(hidden, list) or not all(isinstance(thread, str) for thread in cast(list[object], hidden)):
        raise _missing("hidden threads")
    routine_shown, run_shown = _flags(seen, "routines", len(routines)), _flags(seen, "runs", len(runs))
    uncloned = _uncloned(state, runs)
    try:
        shown = routines_with_health(routines, runs, _number(state, "now"), platform)
        listed = routine_runs_for(runs, params, uncloned)
    except (JsTypeError, TooDeep) as error:
        return JsJSONResponse({"error": str(error)}, status_code=500)
    position = {id(run): index for index, run in enumerate(runs)}
    view = Seen(False, seen.get("filtersThreads") is True, frozenset(cast(list[str], hidden)))
    listed_shown = [run_shown[position[id(run)]] for run in listed]
    return ReparsedJSONResponse(routines_body(shown, listed, view, routine_shown, listed_shown))


def _webhooks_answer(state: Row) -> Response:
    webhooks, attempts, seen = _rows(state, "webhooks"), _rows(state, "attempts"), _seen(state)
    ingress = state.get("ingress")
    if not isinstance(ingress, dict):
        raise _missing("ingress")
    view = Seen(seen.get("everything") is True, False, frozenset())
    shown = _flags(seen, "webhooks", len(webhooks))
    return ReparsedJSONResponse(webhooks_body(webhooks, attempts, cast(Row, ingress), view, shown))


def _wake_answer(state: Row) -> Response:
    if state.get("frozen") is True:
        return ReparsedJSONResponse(wake_body(True, [], [], 0, 0))
    routines, runs = _rows(state, "routines"), _rows(state, "runs")
    return ReparsedJSONResponse(wake_body(False, routines, runs, _number(state, "now"), _number(state, "horizonMs")))


@dataclass
class AutomationEndpoint:
    host: HostClient
    slots: ReportSlots = field(default_factory=ReportSlots)

    async def respond(self, request: Request) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        path = request.url.path
        state = await self.host.auto_state(principal.request_id)
        await still_wanted(request)
        if path == WAKE_PATH:
            return await in_thread(_wake_answer, state)
        if path == WEBHOOKS_PATH:
            return await in_thread(_webhooks_answer, state)
        return await in_thread(_routines_answer, state, parse_search(request.scope.get("query_string", b"")))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await answer_report(scope, receive, send, self.slots, self.respond)
