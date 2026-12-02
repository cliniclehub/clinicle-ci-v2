"""The Node server's document reading done by Docling here (be/ai/server/python-app/document.ts):

    POST /internal/kb-docling?kind=<pdf|docx|xlsx|pptx|html|image>&maxPages=<positive integer, default 200>
                             &memoryBytes=<positive integer, optional; never above docling_read.memory_cap>
                             &timeoutMs=<positive integer, optional; never above docling_read.time_limit(maxPages)>
         body: the file's bytes
    -> 200 {"sections": [{"page": n, "label"?: "...", "text": "..."}], "ocr": bool, "partial"?: true}
         | {"refused": "too-many-pages" | "too-much-text" | "unreadable" | "stopped" | "unsupported"}
       `partial`: the read ran out of time, and these are the pages read until then.
    -> 400 / 413 {"error": ...} for a malformed query or a body over the kind's limit
    -> 429 {"error": "busy"} while DOCLING_READS_MAX reads are under way

    GET or POST /internal/kb-docling/status -> 200 {"docling": bool}: whether Docling and its models are installed

Only the server's own principal may ask. Neither the file nor its text is ever logged. A client that goes away while its
file is read ends the read: the child is killed and the slot freed at once.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass
from typing import Final
from urllib.parse import parse_qs

from starlette.requests import ClientDisconnect, Request
from starlette.types import Receive, Scope, Send

from ..core.js_response import JsJSONResponse
from ..core.principal import is_server_call
from .docling_read import KINDS, SECTIONS_MAX, Kind, docling_ready, read_document, time_limit
from .served_pdf import CLIENT_GONE_STATUS, while_connected

DOCLING_PATH: Final = "/internal/kb-docling"
DOCLING_STATUS_PATH: Final = "/internal/kb-docling/status"
# be/ai/shared/knowledge-document.ts KNOWLEDGE_DOCUMENT_LIMITS.
BODY_BYTES_MAX: Final[dict[Kind, int]] = {
    "pdf": 30 * 1024 * 1024,
    "docx": 30 * 1024 * 1024,
    "xlsx": 30 * 1024 * 1024,
    "pptx": 30 * 1024 * 1024,
    "html": 5 * 1024 * 1024,
    "image": 20 * 1024 * 1024,
}
# Each read is a child of up to docling_read.memory_cap (6 GiB at most).
DOCLING_READS_MAX: Final = 1
_POSITIVE_INTEGER: Final = re.compile(r"[1-9][0-9]{0,15}")


class _BadRequest(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _positive(fields: dict[str, list[str]], name: str) -> int | None:
    values = fields.get(name)
    if values is None:
        return None
    if len(values) != 1 or _POSITIVE_INTEGER.fullmatch(values[0]) is None:
        raise _BadRequest(400, f"{name} must be a positive integer")
    return int(values[0])


@dataclass(frozen=True)
class Query:
    kind: Kind
    max_pages: int
    memory_bytes: int | None
    timeout_s: float | None


def query_of(query: str) -> Query:
    """`kind`, `maxPages` (at most SECTIONS_MAX; SECTIONS_MAX when absent), `memoryBytes` and `timeoutMs` (None when
    absent; the read's own limits apply when they are lower) of the query string, or _BadRequest."""
    fields = parse_qs(query, keep_blank_values=True)
    kinds = fields.get("kind")
    if kinds is None or len(kinds) != 1 or kinds[0] not in KINDS:
        raise _BadRequest(400, "kind must be one of " + ", ".join(KINDS))
    pages = _positive(fields, "maxPages")
    max_pages = SECTIONS_MAX if pages is None else min(pages, SECTIONS_MAX)
    timeout_ms = _positive(fields, "timeoutMs")
    timeout_s = None if timeout_ms is None else min(timeout_ms / 1000, time_limit(max_pages))
    return Query(kinds[0], max_pages, _positive(fields, "memoryBytes"), timeout_s)


async def _body(request: Request, limit: int) -> bytes:
    too_large = _BadRequest(413, f"the file is over {limit // (1024 * 1024)} MiB")
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit:
        raise too_large
    parts: list[bytes] = []
    size = 0
    async for part in request.stream():
        size += len(part)
        if size > limit:
            raise too_large
        parts.append(part)
    return b"".join(parts)


def _log(event: str, **fields: object) -> None:
    print(json.dumps({"service": "clinicle-app", "event": event, **fields}), file=sys.stderr, flush=True)


class DoclingEndpoint:
    """An ASGI app for `/internal/kb-docling`."""

    def __init__(self) -> None:
        self.reading = 0

    async def respond(self, request: Request) -> JsJSONResponse:
        if not is_server_call(getattr(request.state, "principal", None)):
            return JsJSONResponse({"error": "only the server reads documents here"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        if self.reading >= DOCLING_READS_MAX:
            return JsJSONResponse({"error": "busy"}, status_code=429)
        self.reading += 1
        try:
            return await self._read(request)
        finally:
            self.reading -= 1

    async def _read(self, request: Request) -> JsJSONResponse:
        try:
            asked = query_of(request.url.query)
            data = await _body(request, BODY_BYTES_MAX[asked.kind])
        except _BadRequest as bad:
            return JsJSONResponse({"error": bad.message}, status_code=bad.status)
        except ClientDisconnect:
            return JsJSONResponse({"error": "the request ended early"}, status_code=400)
        try:
            reading = read_document(
                asked.kind, data, asked.max_pages, memory_bytes=asked.memory_bytes, timeout_s=asked.timeout_s
            )
            read = await while_connected(reading, request.receive)
        except Exception as error:  # the child could not be started: never the file's content
            _log("kb-docling", failed=type(error).__name__)
            return JsJSONResponse({"error": "the document could not be read"}, status_code=500)
        if read is None:
            return JsJSONResponse({"error": "the client went away"}, status_code=CLIENT_GONE_STATUS)
        return JsJSONResponse(read.wire())

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)


async def docling_status(request: Request) -> JsJSONResponse:
    """`/internal/kb-docling/status`, mounted for GET and POST."""
    if not is_server_call(getattr(request.state, "principal", None)):
        return JsJSONResponse({"error": "only the server reads documents here"}, status_code=403)
    return JsJSONResponse({"docling": docling_ready()})
