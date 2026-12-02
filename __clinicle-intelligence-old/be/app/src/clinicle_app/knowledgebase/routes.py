"""The Knowledge Base read routes: ports of GET /api/knowledge-bases, GET /api/bots/<id>/knowledge and GET
/api/bots/<id>/knowledge/<file id> in be/ai/server/routes/bot-knowledge.ts, with the same statuses, bodies and headers.

The Node server forwards these GETs (groups.ts `knowledge-read`); HEAD, originals and Ask stay with it, and so do the
writes unless this app is the store's writer (`knowledge-write` too), when they are write_api.py's. Every answer carries
`cache-control: private, no-store`, as each of these paths does there, and an agent that does not exist is 404 "No
such agent." before anything else.

While this app is the writer, each agent's reads are made under its lock (`WriterReads`, write_api.py), where a
damaged file is set aside as the TypeScript route's read sets it aside: the Node server's own reads never rename
anything then. While the writer is held still or another process holds its lease, they are made as below, setting
nothing aside, as the Node server's own reads then are.

The app reads the store itself (store.py) and asks the host socket (core/host.py) for what only Node knows, each from
the same code the TypeScript route runs (bot-knowledge.ts `host`): the reader's rights and the Data Room view
(`/v1/kb-facts`), the overview's agents (`/v1/kb-bots`), the model and readiness (`/v1/kb-readiness`: the Ollama status
cache and the Milvus ping stay in Node), and, where the view starts it, the vectors' preparation
(`/v1/kb-prepare-vectors`: Milvus and Ollama are never reached from here). A file it cannot read or parse, it asks
Node to read (`/v1/kb-store`), which sets a damaged file aside as the TypeScript route's own read does. The files are
read in a worker thread, so a slow disk never holds up the app's other requests.

Where Node's own step throws (an agent id its store refuses, a damaged copy it cannot stat), the route answers what
index.ts's error handler answers for the TypeScript route: that status (500) and `{"error": <message>}`.
"""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Protocol, cast

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from ..core.filecache import sweep_kept
from ..core.host import HostClient, HostError, HostThrew
from ..core.js_response import JsJSONResponse
from ..core.principal import Principal
from .ranking import newer_editions
from .store import Damaged, Document, NodeRead, StoreNewer, damaged_copies, read_store, read_swept_store
from .writer import StoreUnavailable

KNOWLEDGE_BASES_PATH: Final = "/api/knowledge-bases"
# bot-knowledge.ts KNOWLEDGE_ROUTE with no target or a file's id (groups.ts KNOWLEDGE_READ_PATH).
_KNOWLEDGE_PATH: Final = re.compile(r"/api/bots/([0-9A-Za-z_-]{1,128})/knowledge(?:/([a-f0-9]{64}))?")
_NO_STORE: Final = {"cache-control": "private, no-store"}
NO_SUCH_AGENT: Final = {"error": "No such agent."}
CANNOT_EDIT: Final = {"error": "You cannot edit this agent\u2019s Knowledge Base."}
SOURCE_REMOVED: Final = {"error": "This source is no longer in the Knowledge Base."}
STORE_NEWER: Final = {
    "code": "knowledge_store_newer",
    "error": "This Knowledge Base was saved by a newer version of the app. Update the app to use it; nothing was "
    "changed.",
}
# A question the server did not answer as expected. Why is logged, never told: it can hold what the server answered.
FAILED: Final = {"error": "The Knowledge Base request could not be completed."}
STORE_UNAVAILABLE: Final = {
    "code": "knowledge_store_unavailable",
    "error": "The Knowledge Base files could not be read or saved on this computer. Nothing was changed; check the "
    "app's data folder and try again.",
}


def no_store_json(status: int, body: object) -> Response:
    """An answer of these routes: JSON as JSON.stringify writes it, private."""
    return JsJSONResponse(body, status_code=status, headers=_NO_STORE)


def store_unavailable(code: str | None) -> Response:
    """bot-knowledge.ts storeRefusal's 503, logged as it logs it (on stderr, which the server logs)."""
    print(f"knowledge: store unavailable {code or 'unknown'}", file=sys.stderr, flush=True)
    return no_store_json(503, STORE_UNAVAILABLE)


class Refused(Exception):
    """A store error the routes answer instead of the request: 409 newer, 503 unavailable."""

    def __init__(self, response: Response) -> None:
        super().__init__("refused")
        self.response = response


@dataclass(frozen=True)
class StoreReads:
    """What a view reads of the store, in bot-knowledge.ts storeRead's order: the files, the damaged copies, the
    switch."""

    documents: list[Document]
    damaged: Damaged | None
    enabled: bool


@dataclass(frozen=True)
class Rights:
    can_edit: bool
    can_ask: bool
    can_switch: bool
    data_room: object | None


class WriterReads(Protocol):
    """The store's reads while this app is the writer (write_api.py)."""

    async def read(self, request: Request, rid: str, bot: str, *, listed: bool, damaged: bool) -> StoreReads | None:
        """The reads under the agent's lock, a damaged file set aside; None while the writer is held still or another
        process holds its lease. Raises StoreNewer and StoreUnavailable as the store's read does."""
        ...


class WriteRoutes(Protocol):
    """The write routes, while this app is the writer (write_api.py)."""

    async def respond(self, request: Request) -> Response: ...


def document_rows(documents: Sequence[Document], editing: bool) -> list[dict[str, object]]:
    """bot-knowledge.ts documentRows: each file's passages counted, the newer edition replacing it, its kind when it
    is a document of another kind than PDF, and for someone who may edit, whether its text was kept."""
    replaced = newer_editions(documents)
    rows: list[dict[str, object]] = []
    for document in documents:
        document_id = cast(str, document["id"])
        row: dict[str, object] = {
            "id": document_id,
            "name": document["name"],
            "passages": len(cast(list[object], document["passages"])),
        }
        if document_id in replaced:
            row["supersededBy"] = replaced[document_id]
        if "kind" in document:
            row["kind"] = document["kind"]
        if editing and "text" in document:
            row["editable"] = True
        rows.append(row)
    return rows


def rights_of(facts: dict[str, object], question: str = "/v1/kb-facts") -> Rights:
    """The rights an agent's facts give (`/v1/kb-facts`, or `/v1/kb-rights` for a write)."""
    flags = [facts.get(name) for name in ("canEdit", "canAsk", "canSwitch")]
    if not all(isinstance(flag, bool) for flag in flags):
        raise HostError(f"the server answered {question} with no rights")
    return Rights(flags[0] is True, flags[1] is True, flags[2] is True, facts.get("dataRoom"))


def view_body(rights: Rights, read: StoreReads) -> dict[str, object]:
    """bot-knowledge.ts viewOf up to its model and readiness, which `with_readiness` adds."""
    body: dict[str, object] = {
        "canEdit": rights.can_edit,
        "canAsk": rights.can_ask,
        "enabled": read.enabled,
        "canSwitch": rights.can_switch,
        "documents": document_rows(read.documents, rights.can_edit),
    }
    if rights.data_room is not None:
        body["dataRoom"] = rights.data_room
    if read.damaged is not None:
        body["damaged"] = read.damaged
    return body


async def with_readiness(host: HostClient, rid: str, bot: str, rights: Rights, body: dict[str, object]) -> bool:
    """The view's model and readiness, for someone who may ask a Knowledge Base that is on; whether they were asked."""
    if not (rights.can_ask and body["enabled"] is True):
        return False
    answering = await host.kb_readiness(rid, bot)
    if "model" in answering:
        body["model"] = answering["model"]
    body["readiness"] = answering["readiness"]
    return True


def store_reads_from_node(answer: dict[str, object], *, listed: bool, damaged: bool, enabled: bool) -> StoreReads:
    """Node's `/v1/kb-store` answer to a want, as the reads it stands for."""
    refused = answer.get("refused")
    if refused == "newer":
        raise Refused(no_store_json(409, STORE_NEWER))
    if refused == "unavailable":
        raise Refused(no_store_json(503, STORE_UNAVAILABLE))
    documents = answer.get("documents")
    if listed and not isinstance(documents, list):
        raise HostError("the server answered /v1/kb-store with no files")
    if enabled and not isinstance(answer.get("enabled"), bool):
        raise HostError("the server answered /v1/kb-store with no switch")
    copies = answer.get("damaged")
    if damaged and copies is not None and not isinstance(copies, dict):
        raise HostError("the server answered /v1/kb-store with no damaged copies")
    return StoreReads(
        cast(list[Document], documents) if listed else [],
        cast(Damaged | None, copies) if damaged else None,
        answer.get("enabled") is True,
    )


@dataclass
class KnowledgeEndpoint:
    """An ASGI app for the three paths; Starlette routes each here with every method. GET is read here; the others are
    `writes`' while this app is the writer, and no route otherwise."""

    data_dir: Path
    host: HostClient
    writer_reads: WriterReads | None = None
    writes: WriteRoutes | None = None

    def _read_here(self, bot: str, *, listed: bool, damaged: bool, swept: bool) -> StoreReads:
        """The store's reads from the files themselves (blocking: run in a worker thread)."""
        stored = (read_swept_store if swept else read_store)(self.data_dir, bot)
        copies = damaged_copies(self.data_dir, bot) if damaged else None
        return StoreReads(stored.documents if listed else [], copies, not stored.off)

    async def _read(
        self,
        request: Request,
        rid: str,
        bot: str,
        *,
        listed: bool,
        damaged: bool,
        enabled: bool,
        swept: bool = False,
    ) -> StoreReads:
        """The store's reads the route makes (the files, the damaged copies, the switch): under the writer's lock
        while this app is the writer, else from the file itself, or from Node's own read of it when this port cannot
        read it as Node does."""
        if self.writer_reads is not None:
            # The writer reads past the kept parses: this read still sweeps them, as every report's read does.
            if not swept:
                await run_in_threadpool(sweep_kept)
                swept = True
            try:
                held = await self.writer_reads.read(request, rid, bot, listed=listed, damaged=damaged)
            except StoreNewer as error:
                raise Refused(no_store_json(409, STORE_NEWER)) from error
            except StoreUnavailable as error:
                raise Refused(store_unavailable(error.code)) from error
            if held is not None:
                return held
        try:
            return await run_in_threadpool(self._read_here, bot, listed=listed, damaged=damaged, swept=swept)
        except StoreNewer as error:
            raise Refused(no_store_json(409, STORE_NEWER)) from error
        except NodeRead:
            want = [read for read, asked in (("list", listed), ("damaged", damaged), ("enabled", enabled)) if asked]
            answer = await self.host.kb_store(rid, bot, want)
            if answer.get("damaged") is not True:
                return store_reads_from_node(answer, listed=listed, damaged=damaged, enabled=enabled)
            # The writer's file does not parse, and this read sets nothing aside: read as Node's own read reads it,
            # an empty Knowledge Base that is on.
            copies = None
            if damaged:
                only = await self.host.kb_store(rid, bot, ["damaged"])
                copies = store_reads_from_node(only, listed=False, damaged=True, enabled=False).damaged
            return StoreReads([], copies, True)

    async def _overview(self, request: Request, rid: str) -> Response:
        summaries: list[dict[str, object]] = []
        bots = await self.host.kb_bots(rid)
        await run_in_threadpool(sweep_kept)
        for bot in bots:
            bot_id = bot.get("botId")
            if not isinstance(bot_id, str):
                raise HostError("the server answered /v1/kb-bots with an agent that has no id")
            read = await self._read(request, rid, bot_id, listed=True, damaged=False, enabled=True, swept=True)
            # The keys Node sent, in the summary's order (a value JSON drops, Node's own answer drops too).
            summary = {key: bot[key] for key in ("botId", "name", "section") if key in bot}
            summary["enabled"] = read.enabled
            summary |= {key: bot[key] for key in ("canEdit", "canSwitch") if key in bot}
            summary["documents"] = len(read.documents)
            summary["passages"] = sum(len(cast(list[object], document["passages"])) for document in read.documents)
            summaries.append(summary)
        return no_store_json(200, {"knowledgeBases": summaries})

    async def _view(self, request: Request, rid: str, bot: str, rights: Rights) -> Response:
        read = await self._read(
            request, rid, bot, listed=rights.can_ask or rights.can_edit, damaged=rights.can_edit, enabled=True
        )
        body = view_body(rights, read)
        if await with_readiness(self.host, rid, bot, rights, body):
            # Where the view starts it, and only then: Node embeds the passages in the background, as it would.
            try:
                await self.host.kb_prepare_vectors(rid, bot)
            except HostError as error:
                # Node's own preparation never fails the view either.
                line = {"service": "clinicle-app", "event": "kb-prepare-vectors", "error": str(error)}
                print(json.dumps(line), file=sys.stderr)
        return no_store_json(200, body)

    async def _text(self, request: Request, rid: str, bot: str, target: str, rights: Rights) -> Response:
        if not rights.can_edit:
            return no_store_json(403, CANNOT_EDIT)
        read = await self._read(request, rid, bot, listed=True, damaged=False, enabled=False)
        document = next((document for document in read.documents if document["id"] == target), None)
        if document is None:
            return no_store_json(404, SOURCE_REMOVED)
        return no_store_json(200, {"id": document["id"], "name": document["name"], "text": document.get("text")})

    async def respond(self, request: Request) -> Response:
        principal = request.state.principal
        assert isinstance(principal, Principal)
        rid = principal.request_id
        raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode("utf-8")
        path = raw_path.decode("latin-1")
        if request.method != "GET":
            if self.writes is not None:
                return await self.writes.respond(request)
            return no_store_json(404, {"error": f"no route: {request.method} {path}"})
        try:
            if path == KNOWLEDGE_BASES_PATH:
                return await self._overview(request, rid)
            match = _KNOWLEDGE_PATH.fullmatch(path)
            if match is None:
                return no_store_json(404, {"error": f"no route: GET {path}"})
            bot, target = match[1], match[2]
            facts = await self.host.kb_facts(rid, bot, data_room=target is None)
            if facts.get("exists") is not True:
                return no_store_json(404, NO_SUCH_AGENT)
            rights = rights_of(facts)
            if target is None:
                return await self._view(request, rid, bot, rights)
            return await self._text(request, rid, bot, target, rights)
        except Refused as refusal:
            return refusal.response

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            response = await self.respond(Request(scope, receive))
        except HostThrew as error:
            # The TypeScript route threw here: index.ts's handler answers its status and message, privately (the route
            # set no-store before it threw).
            response = no_store_json(error.status, {"error": error.message})
        except HostError as error:
            # Node never fails here: its own answer was out of reach. The request fails rather than guess.
            line = {"service": "clinicle-app", "event": "knowledge-failed", "path": scope["path"], "error": str(error)}
            print(json.dumps(line), file=sys.stderr, flush=True)
            response = no_store_json(500, FAILED)
        await response(scope, receive, send)
