"""The agent platform's GET routes served here (Slice 5d): the groups `platform-read`, `access-map-read` and
`sqlserver-read` (be/ai/server/python-app/groups.ts), whose TypeScript handlers are routes/agent-platform.ts,
routes/access-map.ts and routes/sqlserver-connections.ts.

The Node server forwards only these GETs, after its own gates, with the reader's principal and whether it counts them
an administrator signed into the request (`ctx`). This app reads the platform's database read only (platformdb.py),
asks the host socket for the facts only the server has (`/v1/platform-facts`) and answers 200 exactly as the handler
does. It writes nothing, and answers nothing else: for a refusal (the server writes its audit row), a missing item, a
stored value it will not read as the server would, more reads at once than its slots hold, or any failure of its own,
it hands the request back (`DEFER_HEADER`) and the server's own handler answers it.

Every 200 may carry clinic data (questions, memory, catalog values, people), so nothing of an answer or of a stored
row is ever written to this app's log: a deferral is logged by route and a fixed reason only.
"""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient
from ..core.jscompat import js_json_dumps
from ..core.principal import Principal
from ..core.reports import Busy, ReportSlots, report_caller
from ..core.threads import in_thread
from ..core.urlencoded import parse_search
from . import reads
from .platformdb import open_platform_db
from .reads import Facts, Platform, Reader, reader_from
from .stored import Defer
from .values import Json

PLATFORM_PREFIX: Final = "/api/agent-platform/"
ACCESS_MAP_PATH: Final = PLATFORM_PREFIX + "access-map"
CONNECTIONS_PATH: Final = "/api/sqlserver-connections"
# The reply forward.ts reads as "answer this one yourself".
DEFER_HEADER: Final = "x-clinicle-defer"
# forward.ts JSON_REPLY_MAX: a larger reply it would refuse, while the TypeScript handler sends it.
REPLY_MAX: Final = 32 * 1024 * 1024
_NO_STORE: Final = "private, no-store"
# Reads built at once, in slots of their own, and how many more wait their turn; one more is handed back as busy.
READS_AT_ONCE: Final = 4
READS_WAITING: Final = 32
_ID: Final = "([A-Za-z0-9_-]{1,128})"
_SEGMENT: Final = "([^/]{1,600})"

Answer = Callable[[Platform, tuple[str, ...], bytes], Json]


@dataclass(frozen=True)
class ReadRoute:
    """One GET: its exact path, who the handler lets read it, the facts it needs of the server, and its answer."""

    name: str
    pattern: re.Pattern[str]
    answer: Answer
    facts: tuple[str, ...] = ()
    admin: bool = True


def _route(name: str, path: str, answer: Answer, facts: tuple[str, ...] = (), admin: bool = True) -> ReadRoute:
    return ReadRoute(name, re.compile(path), answer, facts, admin)


def _platform(name: str, tail: str, answer: Answer, facts: tuple[str, ...] = (), admin: bool = True) -> ReadRoute:
    return _route(name, PLATFORM_PREFIX + tail, answer, facts, admin)


# The authorizer's reads: the server counts each knowledge space's documents as it reads one, so these ask too.
_ACCESS: Final = ("bots", "usable", "denied", "granted", "credentials", "spaceCounts")
_OVERVIEW: Final = ("bots", "people", "libraries", "credentials", "spaceCounts")

# groups.ts PLATFORM_READ_PATHS names the same paths. A member's own reads (`admin=False`) act only for the reader's
# principal, as routes/agent-platform.ts `member` does.
READ_ROUTES: Final[tuple[ReadRoute, ...]] = (
    _platform("me/sql-agents", "me/sql-agents", lambda p, _m, _q: reads.sql_agents(p), _ACCESS, admin=False),
    _platform("me/memory", "me/memory", lambda p, _m, _q: {"records": p.memory_mine()}, admin=False),
    _platform("me/actions", "me/actions", lambda p, _m, _q: {"actions": p.actions(p.reader.label)}, admin=False),
    _platform("me/runs", "me/runs", lambda p, _m, _q: {"runs": p.runs(50, p.reader.label)}, admin=False),
    _platform("me/follow-ups", "me/follow-ups", lambda p, _m, _q: {"followUps": p.follow_ups()}, admin=False),
    _platform("me/access", f"me/access/{_ID}", lambda p, m, _q: reads.access(p, m[0]), _ACCESS, admin=False),
    _platform("audit", "audit", lambda p, _m, q: {"events": p.audit_events(parse_search(q))}),
    _platform("builder-policy", "builder-policy", lambda p, _m, _q: p.policy()),
    _platform("capability-types", "capability-types", lambda p, _m, _q: reads.capability_catalog(p)),
    _platform("overview", "overview", lambda p, _m, _q: reads.overview(p), _OVERVIEW),
    _platform("bots/id", f"bots/{_ID}", lambda p, m, _q: reads.detail(p, m[0]), ("bots",)),
    _platform("bots/id/versions", f"bots/{_ID}/versions", lambda p, m, _q: {"versions": p.versions(m[0])}),
    _platform("bots/id/published", f"bots/{_ID}/published", lambda p, m, _q: {"published": p.published(m[0])}),
    _platform("knowledge-spaces", "knowledge-spaces", lambda p, _m, _q: {"spaces": p.spaces(True)}, ("spaceCounts",)),
    _platform("sql/connectors", "sql/connectors", lambda p, _m, _q: {"connectors": p.connectors()}, ("credentials",)),
    _platform(
        "sql/connectors/id/snapshots", f"sql/connectors/{_SEGMENT}/snapshots",
        lambda p, m, _q: {"snapshots": p.snapshots(m[0])},
    ),
    _platform("sql/snapshots/id", f"sql/snapshots/{_SEGMENT}", lambda p, m, _q: reads.snapshot_with_impact(p, m[0]),
              ("credentials",)),
    _platform(
        "sql/snapshots/id/profiles/object", f"sql/snapshots/{_SEGMENT}/profiles/{_SEGMENT}",
        lambda p, m, _q: reads.profiles(p, m[0], m[1]),
    ),
    _platform("sql/proposals", "sql/proposals", lambda p, _m, _q: {"proposals": p.proposals()}),
    _platform("sql/mapping-sets", "sql/mapping-sets", lambda p, _m, _q: {"mappingSets": p.mapping_sets()}),
    _platform("tools", "tools", lambda p, _m, _q: {"tools": p.tools()}, ("credentials",)),
    _platform("teams", "teams", lambda p, _m, _q: {"teams": p.teams()}),
    _platform("analytics/settings", "analytics/settings", lambda p, _m, _q: p.analytics_settings(),
              ("analyticsDefaults",)),
    _platform("analytics/history", "analytics/history", lambda p, _m, _q: {"queries": p.history()}),
    _platform("runs", "runs", lambda p, _m, _q: {"runs": [p.run_as_seen(run) for run in p.runs(100)]}),
    _platform("runs/id", f"runs/{_SEGMENT}", lambda p, m, _q: reads.run_with_checkpoints(p, m[0])),
    _platform("actions", "actions", lambda p, _m, _q: {"actions": [p.action_as_seen(a) for a in p.actions()]}),
    _route("access-map", ACCESS_MAP_PATH, lambda p, _m, _q: reads.access_map_view(p), ("bots", "mapPeople")),
    _route("sqlserver-connections", CONNECTIONS_PATH, lambda p, _m, _q: reads.database_connections(p),
           ("credentials", "notMigrated")),
)  # fmt: skip


def match(path: str) -> tuple[ReadRoute, tuple[str, ...]] | None:
    """The route whose exact path this is, as the raw request holds it, and the path's own segments."""
    for route in READ_ROUTES:
        found = route.pattern.fullmatch(path)
        if found is not None:
            return route, cast(tuple[str, ...], found.groups())
    return None


def render(data_dir: Path, route: ReadRoute, segments: tuple[str, ...], query: bytes, reader: Reader,
           facts: Facts) -> bytes:  # fmt: skip
    """The route's 200 body, byte for byte what JSON.stringify prints (blocking: use in a worker thread)."""
    with open_platform_db(data_dir) as db:
        body = route.answer(Platform(db, facts, reader), segments, query)
        rendered = js_json_dumps(body)
    if rendered is None:
        raise Defer("no-body")
    encoded = rendered.encode("utf-8")
    if len(encoded) > REPLY_MAX:
        raise Defer("too-large")
    return encoded


# Deferrals the server's handler answers as a matter of course; any other is worth a line in the log.
_EXPECTED: Final = frozenset({"not-admin", "not-found"})


@dataclass
class PlatformReadEndpoint:
    """An ASGI app for the three groups' paths. Counts what it answered and what it handed back, by route and reason,
    for the health route."""

    data_dir: Path
    host: HostClient
    answered: Counter[str] = field(default_factory=Counter[str])
    deferred: Counter[str] = field(default_factory=Counter[str])
    slots: ReportSlots = field(default_factory=lambda: ReportSlots(READS_AT_ONCE, READS_WAITING))

    def counts(self) -> dict[str, dict[str, int]]:
        return {"answered": dict(sorted(self.answered.items())), "deferred": dict(sorted(self.deferred.items()))}

    async def _answer(self, request: Request, route: ReadRoute, segments: tuple[str, ...]) -> bytes:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        reader = reader_from(principal.context)
        if route.admin and not reader.is_admin:
            raise Defer("not-admin")
        answer = await self.host.platform_facts(principal.request_id, route.facts) if route.facts else {}
        query = cast(bytes, request.scope.get("query_string", b""))
        try:
            async with self.slots.held(request, report_caller(principal)):
                return await in_thread(render, self.data_dir, route, segments, query, reader, Facts(answer))
        except Busy:
            raise Defer("busy") from None

    async def respond(self, request: Request) -> Response:
        raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode("utf-8")
        found = match(raw_path.decode("latin-1")) if request.method == "GET" else None
        name = "(other)" if found is None else found[0].name
        try:
            if found is None:
                raise Defer("not-served")
            body = await self._answer(request, *found)
        except Exception as error:
            # Never guessed at and never failed here: the server's own handler answers.
            reason = str(error) if isinstance(error, Defer) else f"error:{type(error).__name__}"
            self.deferred[f"{name} {reason}"] += 1
            if reason not in _EXPECTED:
                line = {"service": "clinicle-app", "event": "platform-read-deferred", "route": name, "reason": reason}
                print(json.dumps(line), file=sys.stderr, flush=True)
            return Response(b"{}", media_type="application/json",
                            headers={DEFER_HEADER: "1", "cache-control": _NO_STORE})  # fmt: skip
        self.answered[name] += 1
        return Response(body, media_type="application/json", headers={"cache-control": _NO_STORE})

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)
