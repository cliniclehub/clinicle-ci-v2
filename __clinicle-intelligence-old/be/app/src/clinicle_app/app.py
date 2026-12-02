"""The ASGI app. Every request must carry a principal the Node server signed (core/principal.py).

`GET /api/python/health` is the app's own, forwarded whenever the Node server runs it. Each migration slice adds the
routes it takes over (Slice 1: `/api/announcements`); the Node side lists them in be/ai/server/python-app/groups.ts and
forwards a group only while its name is in OMB_PYTHON_ROUTES.
"""

from __future__ import annotations

import os
import platform
import re
import threading
from collections import Counter
from collections.abc import AsyncGenerator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Final, cast

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import JSONResponse
from starlette.routing import BaseRoute, Match, Route
from starlette.types import ASGIApp, Receive, Scope, Send

from . import __version__
from .agentplatform.mcp_route import MCP_PATH as PLATFORM_MCP_PATH
from .agentplatform.mcp_route import PlatformMcpEndpoint
from .agentplatform.read_routes import CONNECTIONS_PATH, PLATFORM_PREFIX, PlatformReadEndpoint
from .agentplatform.write_routes import TICK_PATH as PLATFORM_TICK_PATH
from .agentplatform.write_routes import WRITE_PATH as PLATFORM_WRITE_PATH
from .agentplatform.write_routes import PlatformWriteEndpoint
from .announcements.routes import ANNOUNCEMENTS_PATH, AnnouncementsEndpoint
from .announcements.store import AnnouncementStore
from .automation.app_events_owner import APP_EVENTS_PATH, AppEventsOwnerEndpoint
from .automation.routes import AUTOMATION_PATHS, AutomationEndpoint
from .automation.waits_owner import WAITS_PATH, WaitsOwnerEndpoint
from .automation.webhooks_owner import WEBHOOKS_PATH, WebhooksOwnerEndpoint
from .core.errors import error_body, error_response
from .core.principal import PRINCIPAL_HEADER, Principal, PrincipalError, PrincipalVerifier
from .knowledgebase.ask import ASK_PATH, AskEndpoint
from .knowledgebase.routes import KNOWLEDGE_BASES_PATH, KnowledgeEndpoint
from .knowledgebase.served_docling import DOCLING_PATH, DOCLING_STATUS_PATH, DoclingEndpoint, docling_status
from .knowledgebase.served_pdf import PDF_PATH, PdfTextEndpoint
from .knowledgebase.served_vectors import VECTORS_PATH, VectorJobEndpoint
from .knowledgebase.write_routes import WRITE_PATH, KnowledgeWriteEndpoint
from .records.routes import RECORDS_PATHS, RecordsEndpoint
from .shadow import SHADOW_PATH, ShadowEndpoint
from .traces.routes import TRACES_PATH, TracesEndpoint
from .usage.routes import USAGE_PATHS, UsageEndpoint

SERVICE_NAME = "clinicle-app"


@dataclass
class AppServices:
    """What the ported routes run on, built once by the sidecar (or a test) and closed when the app stops."""

    announcements: AnnouncementStore | None = None
    records: RecordsEndpoint | None = None
    usage: UsageEndpoint | None = None
    traces: TracesEndpoint | None = None
    knowledge: KnowledgeEndpoint | None = None
    # Slice 4b2: Ask, answered on the server's session (knowledgebase/ask.py).
    ask: AskEndpoint | None = None
    automation: AutomationEndpoint | None = None
    # Slice 5d: the agent platform's reads.
    platform_reads: PlatformReadEndpoint | None = None
    # The Node server's tz and ICU versions from its handshake (Slice 3d); None when the app was built without one.
    zone_rules: tuple[str | None, str | None] | None = None
    on_shutdown: list[Callable[[], Awaitable[None]]] = field(default_factory=list[Callable[[], Awaitable[None]]])
    # The writer RPC (refused unless the app was launched as the Knowledge Base's writer).
    knowledge_write: KnowledgeWriteEndpoint | None = None
    # The agent platform's writer RPC and ticks (refused unless the app was launched as the platform's writer).
    platform_write: PlatformWriteEndpoint | None = None
    # The waits' owner (refused unless the app was launched as it).
    waits_owner: WaitsOwnerEndpoint | None = None
    # The webhooks' owner (refused unless the app was launched as it).
    webhooks_owner: WebhooksOwnerEndpoint | None = None
    # The app events' owner, likewise.
    app_events_owner: AppEventsOwnerEndpoint | None = None
    # Slice 4d2: the vectors' preparations the server runs here, only when the launch line turned the vectors on.
    kb_vectors: VectorJobEndpoint | None = None
    # The routes of the Python features whose group the launch line names (features/__init__.py).
    features: list[Route] = field(default_factory=list[Route])
    # Set once the Node server's end of stdin closed (sidecar.py): from then on the Knowledge Base's writer renames and
    # removes nothing, so a restarted server never meets its old child's last write.
    parent_gone: threading.Event = field(default_factory=threading.Event)


# What the served count names a request no route takes (answered 404).
UNROUTED: Final = "(no route)"
# The server's own calls (shadow comparisons, the liveness ping): only these paths take its own principal (INTERNAL).
INTERNAL_PREFIX: Final = "/internal/"
LIVE_PATH: Final = "/internal/live"


class PrincipalMiddleware:
    """Refuses any HTTP request whose principal does not verify, before routing; WebSockets are not served yet.

    Counts the forwarded requests it lets through by route (the route's own path template, so the count stays as small
    as the route table whatever paths are asked, and names no thread, trace or file), which the health route reports, so
    a test can tell this app answered. The server's own calls are not counted.
    """

    def __init__(
        self, app: ASGIApp, verifier: PrincipalVerifier, served: Counter[str], routes: Callable[[], Sequence[BaseRoute]]
    ) -> None:
        self.app = app
        self.verifier = verifier
        self.served = served
        self.routes = routes

    def _route_of(self, scope: Scope) -> str:
        for route in self.routes():
            match, _ = route.matches(scope)
            template = getattr(route, "path", None)
            if match != Match.NONE and isinstance(template, str):
                return template
        return UNROUTED

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        header: str | None = None
        for name, value in scope.get("headers", []):
            if name == PRINCIPAL_HEADER.encode("ascii"):
                header = value.decode("latin-1")
                break
        # raw_path is the percent-encoded path exactly as the Node server sent it, which is what it signed.
        raw_path: bytes = scope.get("raw_path") or scope["path"].encode("utf-8")
        try:
            principal = self.verifier.verify(header, scope["method"], raw_path.decode("ascii", "replace"))
        except PrincipalError as error:
            await error_response(401, str(error))(scope, receive, send)
            return
        # The server's own principal opens its own paths and no other; a forwarded one never opens them.
        if principal.internal != scope["path"].startswith(INTERNAL_PREFIX):
            await error_response(401, "principal was issued for another request")(scope, receive, send)
            return
        scope.setdefault("state", {})["principal"] = principal
        if not principal.internal:
            self.served[self._route_of(scope)] += 1
        await self.app(scope, receive, send)


def principal_of(request: Request) -> Principal:
    principal: Any = request.state.principal
    assert isinstance(principal, Principal)
    return principal


def create_app(verifier: PrincipalVerifier, services: AppServices | None = None) -> FastAPI:
    services = services or AppServices()
    served: Counter[str] = Counter()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncGenerator[None]:
        try:
            yield
        finally:
            for close in services.on_shutdown:
                await close()

    app = FastAPI(
        title=SERVICE_NAME, version=__version__, openapi_url=None, docs_url=None, redoc_url=None, lifespan=lifespan
    )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, error: StarletteHTTPException) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
        if error.status_code == 404:
            # The Node server's own fallback text (index.ts), so a missing route reads the same from either runtime.
            message = f"no route: {request.method} {request.url.path}"
        elif error.status_code == 405:
            message = "method not allowed"
        else:
            message = str(error.detail)
        return JSONResponse(error_body(message), status_code=error.status_code, headers=dict(error.headers or {}))

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, error: RequestValidationError) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
        errors = cast(list[dict[str, object]], list(error.errors()))
        first = errors[0] if errors else {}
        location = cast(tuple[object, ...], first.get("loc", ()))
        where = ".".join(str(part) for part in location if part not in ("body", "query", "path"))
        message = f"{where}: {first.get('msg', 'invalid')}" if where else str(first.get("msg", "invalid request"))
        return JSONResponse(error_body(message), status_code=400)

    # Slice 3: the Node server's shadow comparisons. Never forwarded from a client: only the server itself signs these.
    shadow = ShadowEndpoint() if services.zone_rules is None else ShadowEndpoint(zone_rules=services.zone_rules)
    app.router.routes.append(Route(SHADOW_PATH, shadow, methods=None))

    async def live(_: Request) -> JSONResponse:
        # The server's liveness ping (sidecar.ts): answered from the event loop, so a loop that is stuck misses it.
        return JSONResponse({"ok": True})

    app.router.routes.append(Route(LIVE_PATH, live, methods=["GET"]))
    app.router.routes.append(Route(PDF_PATH, PdfTextEndpoint(), methods=None))
    app.router.routes.append(Route(DOCLING_PATH, DoclingEndpoint(), methods=None))
    app.router.routes.append(Route(DOCLING_STATUS_PATH, docling_status, methods=["GET", "POST"]))

    @app.get("/api/python/health")
    async def health(request: Request) -> dict[str, object]:  # pyright: ignore[reportUnusedFunction]
        principal = principal_of(request)
        # Slice 5d: which platform reads were answered here and which handed back, once any was asked.
        platform_reads = services.platform_reads
        counted = platform_reads is not None and (platform_reads.answered or platform_reads.deferred)
        # Slice 4d2: the rankings and preparations that reached the vectors here, once there is one.
        vectors = services.kb_vectors.vectors.counts() if services.kb_vectors is not None else {}
        return {
            **({"vectors": vectors} if any(vectors.values()) else {}),
            **({"platformReads": platform_reads.counts()} if platform_reads is not None and counted else {}),
            "ok": True,
            "service": SERVICE_NAME,
            "version": __version__,
            "python": platform.python_version(),
            "pid": os.getpid(),
            "principal": {"kind": principal.kind, "scopes": list(principal.scopes)},
            "served": dict(sorted(served.items())),
            "shadow": shadow.counts,
        }

    if services.announcements is not None:
        # Every method: the Node handler answers 405 to any but GET, and so does this one.
        app.router.routes.append(Route(ANNOUNCEMENTS_PATH, AnnouncementsEndpoint(services.announcements), methods=None))
    if services.records is not None:
        for path in RECORDS_PATHS:
            app.router.routes.append(Route(path, services.records, methods=None))
    if services.usage is not None:
        for path in USAGE_PATHS:
            app.router.routes.append(Route(path, services.usage, methods=None))
    if services.traces is not None:
        # The list, and one trace by the id in its raw path (the endpoint reads raw_path, as Node's route reads it).
        app.router.routes.append(Route(TRACES_PATH, services.traces, methods=None))
        app.router.routes.append(Route(TRACES_PATH + "/{trace:path}", services.traces, methods=None))
    if services.ask is not None:
        # Before the Knowledge Base's own paths, whose `{target}` would take `ask` too; it checks the raw path.
        app.router.routes.append(Route(ASK_PATH, services.ask, methods=None))
    if services.knowledge is not None:
        # The overview, one agent's view and one file's text; the endpoint checks the raw path as Node's route does.
        app.router.routes.append(Route(KNOWLEDGE_BASES_PATH, services.knowledge, methods=None))
        app.router.routes.append(Route("/api/bots/{bot}/knowledge", services.knowledge, methods=None))
        app.router.routes.append(Route("/api/bots/{bot}/knowledge/{target}", services.knowledge, methods=None))
    if services.automation is not None:
        for path in AUTOMATION_PATHS:
            app.router.routes.append(Route(path, services.automation, methods=None))
    if services.platform_reads is not None:
        # The platform's GETs; the endpoint reads the raw path and hands back whatever it does not serve.
        below = Route(PLATFORM_PREFIX + "{rest:path}", services.platform_reads, methods=None)
        # An encoded newline too: a path this app does not serve is handed back, never answered "no route" here.
        below.path_regex = re.compile(below.path_regex.pattern, re.DOTALL)
        app.router.routes.append(below)
        app.router.routes.append(Route(CONNECTIONS_PATH, services.platform_reads, methods=None))
    if services.knowledge_write is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/knowledge-writer.ts).
        app.router.routes.append(Route(WRITE_PATH, services.knowledge_write, methods=None))
    if services.platform_write is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/platform-writer.ts, -ticks.ts).
        app.router.routes.append(Route(PLATFORM_WRITE_PATH, services.platform_write, methods=None))
        app.router.routes.append(Route(PLATFORM_TICK_PATH, services.platform_write, methods=None))
        # The turns' governed tool calls, from the server itself alone too (python-app/platform-mcp.ts).
        platform_mcp = PlatformMcpEndpoint(writer=services.platform_write.writer)
        app.router.routes.append(Route(PLATFORM_MCP_PATH, platform_mcp, methods=None))
    if services.waits_owner is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/waits-owner.ts).
        app.router.routes.append(Route(WAITS_PATH, services.waits_owner, methods=None))
    if services.webhooks_owner is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/webhooks-owner.ts).
        app.router.routes.append(Route(WEBHOOKS_PATH, services.webhooks_owner, methods=None))
    if services.app_events_owner is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/app-triggers-owner.ts).
        app.router.routes.append(Route(APP_EVENTS_PATH, services.app_events_owner, methods=None))
    if services.kb_vectors is not None:
        # Never forwarded from a client: only the server itself signs these (python-app/vectors.ts).
        app.router.routes.append(Route(VECTORS_PATH, services.kb_vectors, methods=None))
    app.router.routes.extend(services.features)

    app.add_middleware(PrincipalMiddleware, verifier=verifier, served=served, routes=lambda: app.router.routes)
    return app
