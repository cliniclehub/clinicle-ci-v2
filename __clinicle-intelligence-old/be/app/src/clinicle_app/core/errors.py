"""Error bodies in the Node server's shape: `{error, errorKey?, errorParams?, code?}` (be/ai/server/user-errors.ts).

The app reads `error` and `errorKey` (fe/desktop/src/state/api.ts), so every refusal this app sends uses this shape.
"""

from __future__ import annotations

from collections.abc import Mapping

from starlette.responses import JSONResponse


def error_body(
    message: str,
    *,
    key: str | None = None,
    params: Mapping[str, str | int] | None = None,
    code: str | None = None,
) -> dict[str, object]:
    body: dict[str, object] = {"error": message}
    if key is not None:
        body["errorKey"] = key
    if params:
        body["errorParams"] = dict(params)
    if code is not None:
        body["code"] = code
    return body


def error_response(status: int, message: str, **extra: str | None) -> JSONResponse:
    return JSONResponse(error_body(message, key=extra.get("key"), code=extra.get("code")), status_code=status)
