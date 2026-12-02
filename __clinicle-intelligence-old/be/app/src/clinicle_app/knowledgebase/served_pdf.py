"""The Node server's PDF reading, done here (be/ai/server/python-app/pdf.ts):

    POST /internal/kb-pdf?maxPages=<positive integer, or none for any>   body: the PDF (application/pdf)
    -> 200 {"texts": [...]} | {"refused": "too-many-pages" | "too-much-text" | "unreadable" | "stopped"}
    -> 400 / 413 {"error": ...} for a malformed maxPages or a body over 64 MiB
    -> 429 {"error": "busy"} while PDF_READS_MAX reads are under way

A client that goes away while its PDF is read ends the read: the child is killed and the slot freed at once.

Only the server's own principal may ask. Neither the file nor its text is ever logged.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import re
import sys
from collections.abc import Coroutine
from typing import Any, Final
from urllib.parse import parse_qs

from starlette.requests import ClientDisconnect, Request
from starlette.types import Receive, Scope, Send

from ..core.js_response import JsJSONResponse
from ..core.principal import is_server_call
from .pdf_text import read_pdf_pages

PDF_PATH: Final = "/internal/kb-pdf"
BODY_BYTES_MAX: Final = 64 * 1024 * 1024
# The Node server's own cap (routes/bot-knowledge.ts PDF_READS_MAX): each read is a child of up to 1 GiB.
PDF_READS_MAX: Final = 2
_POSITIVE_INTEGER: Final = re.compile(r"[1-9][0-9]{0,15}")
# Sent to a client that is no longer there, so only a log could ever see it.
CLIENT_GONE_STATUS: Final = 499


async def _disconnected(receive: Receive) -> None:
    while (await receive())["type"] != "http.disconnect":
        pass


async def while_connected[T](work: Coroutine[Any, Any, T], receive: Receive) -> T | None:
    """`work`'s result, or None when the client went away first (its request body already read): `work` is then
    cancelled and awaited, so a child it started is gone before this returns."""
    task = asyncio.ensure_future(work)
    gone = asyncio.ensure_future(_disconnected(receive))
    try:
        await asyncio.wait((task, gone), return_when=asyncio.FIRST_COMPLETED)
    finally:
        gone.cancel()
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    return None if task.cancelled() else task.result()


class _BadRequest(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def max_pages_of(query: str) -> float:
    """`maxPages` of the query string: a positive integer, or infinity when absent; _BadRequest otherwise."""
    values = parse_qs(query, keep_blank_values=True).get("maxPages")
    if values is None:
        return math.inf
    if len(values) != 1 or _POSITIVE_INTEGER.fullmatch(values[0]) is None:
        raise _BadRequest(400, "maxPages must be a positive integer")
    return int(values[0])


async def _body(request: Request) -> bytes:
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > BODY_BYTES_MAX:
        raise _BadRequest(413, "the PDF is over 64 MiB")
    parts: list[bytes] = []
    size = 0
    async for part in request.stream():
        size += len(part)
        if size > BODY_BYTES_MAX:
            raise _BadRequest(413, "the PDF is over 64 MiB")
        parts.append(part)
    return b"".join(parts)


def _log(event: str, **fields: object) -> None:
    print(json.dumps({"service": "clinicle-app", "event": event, **fields}), file=sys.stderr, flush=True)


class PdfTextEndpoint:
    """An ASGI app for `/internal/kb-pdf`."""

    def __init__(self) -> None:
        self.reading = 0

    async def respond(self, request: Request) -> JsJSONResponse:
        if not is_server_call(getattr(request.state, "principal", None)):
            return JsJSONResponse({"error": "only the server reads PDFs here"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        if self.reading >= PDF_READS_MAX:
            return JsJSONResponse({"error": "busy"}, status_code=429)
        self.reading += 1
        try:
            return await self._read(request)
        finally:
            self.reading -= 1

    async def _read(self, request: Request) -> JsJSONResponse:
        try:
            max_pages = max_pages_of(request.url.query)
            data = await _body(request)
        except _BadRequest as bad:
            return JsJSONResponse({"error": bad.message}, status_code=bad.status)
        except ClientDisconnect:
            return JsJSONResponse({"error": "the request ended early"}, status_code=400)
        try:
            read = await while_connected(read_pdf_pages(data, max_pages), request.receive)
        except Exception as error:  # the child could not be started: never the file's content
            _log("kb-pdf", failed=type(error).__name__)
            return JsJSONResponse({"error": "the PDF could not be read"}, status_code=500)
        if read is None:
            return JsJSONResponse({"error": "the client went away"}, status_code=CLIENT_GONE_STATUS)
        if read.texts is not None:
            return JsJSONResponse({"texts": read.texts})
        return JsJSONResponse({"refused": read.refused})

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)
