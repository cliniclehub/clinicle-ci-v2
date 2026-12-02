"""Responses whose bytes are the Node server's: a JSON body as `JSON.stringify` writes it (core/jscompat.py), not
Python's `json.dumps`, and a CSV download as `res.writeHead` then `res.end(text)` sends it.

Starlette's JSONResponse cannot encode a lone surrogate, which a JavaScript string may hold and JSON.stringify writes
as an escape, and prints numbers its own way. Ported routes reply with this instead.
"""

from __future__ import annotations

from collections.abc import AsyncIterator

from starlette.responses import JSONResponse, Response, StreamingResponse

from .jscompat import js_json_dumps, js_utf8


class JsJSONResponse(JSONResponse):
    def render(self, content: object) -> bytes:
        rendered = js_json_dumps(content)
        if rendered is None:
            raise TypeError("a JSON reply needs a value JSON.stringify prints")
        return rendered.encode("utf-8")


def csv_response(text: str, filename: str) -> Response:
    """A CSV the way the Node handlers send one: no content-length, so it goes out chunked as Node's does, and a lone
    surrogate written as U+FFFD, as `res.end(text)` writes it."""
    try:
        data = text.encode("utf-8")
    except UnicodeEncodeError:
        data = js_utf8(text)

    async def body() -> AsyncIterator[bytes]:
        yield data

    headers = {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": f'attachment; filename="{filename}"',
        "cache-control": "no-store",
    }
    return StreamingResponse(body(), status_code=200, headers=headers)
