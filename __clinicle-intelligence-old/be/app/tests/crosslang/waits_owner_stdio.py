"""The Python waits owner over stdin and stdout, for waits_driver.ts: the real endpoint (principal check, lease, lock,
store, saves), with the host socket's questions asked of the driver. One JSON object a line:

- `{"t": "open", "dir": …, "owner": true}`: a new endpoint over that data folder, as an app (re)starting makes one.
- `{"t": "op", "op": …, "body": "<json>"}`: one operation; questions go out as `{"t": "ask", "path", "ask": "<json>"}`
  and come back as `{"t": "answer", "body": "<json>"}`, `{"t": "refuse"}`, or `{"t": "die"}`, which ends the
  operation where it is, as the process's death would (the reply is `{"t": "died"}`); then
  `{"t": "reply", "status", "body"}`.

`OMB_WAITS_BUG`, a JSON `[module, text, replacement]`, loads that module of the port with that one change (the parity
test's deliberate bugs).
"""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, cast

from starlette.requests import Request

from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.jscompat import js_json_dumps, js_json_loads
from clinicle_app.core.principal import Principal


def with_bug(bug: str) -> None:
    """Loads one module of the port with one change, before anything imports it."""
    name, text, replacement = cast("list[str]", json.loads(bug))
    spec = importlib.util.find_spec(f"clinicle_app.{name}")
    assert spec is not None and spec.origin is not None
    source = Path(spec.origin).read_text("utf-8")
    assert source.count(text) == 1, f"{name}: the bug's text is there {source.count(text)} times"
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    exec(compile(source.replace(text, replacement), spec.origin, "exec"), module.__dict__)  # noqa: S102


if bug := os.environ.get("OMB_WAITS_BUG"):
    with_bug(bug)
owner = importlib.import_module("clinicle_app.automation.waits_owner")


class Died(BaseException):
    pass


def say(message: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


def hear() -> dict[str, Any] | None:
    line = sys.stdin.readline()
    return cast("dict[str, Any]", json.loads(line)) if line else None


class DriverHost(HostClient):
    def __init__(self) -> None:
        super().__init__("/nowhere", b"")

    async def ask(self, rid: str, path: str, question: dict[str, object]) -> dict[str, object]:
        say({"t": "ask", "path": path, "ask": js_json_dumps(question)})
        answer = hear()
        if answer is not None and answer["t"] == "die":
            raise Died
        if answer is None or answer["t"] != "answer":
            raise HostError(f"the server refused {path}")
        return cast("dict[str, object]", js_json_loads(answer["body"]))


def request(op: str, body: bytes) -> Request:
    principal = Principal("loopback", ("admin",), "rid-1", int(time.time() * 1000), trust="service", internal=True)
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        await asyncio.Event().wait()
        raise AssertionError("unreachable")

    scope = {
        "type": "http",
        "method": "POST",
        "path": f"/internal/auto-wait/{op}",
        "path_params": {"op": op},
        "headers": [],
        "query_string": b"",
        "state": {"principal": principal},
    }
    return Request(scope, receive)


async def main() -> None:
    endpoint: Any = None
    while (message := hear()) is not None:
        if message["t"] == "open":
            if endpoint is not None and endpoint.lease is not None:
                endpoint.lease.release()
            endpoint = owner.WaitsOwnerEndpoint(
                data_dir=Path(message["dir"]),
                host=DriverHost(),
                owner=message.get("owner", True),
                log=lambda line: None,
            )
            say({"t": "opened"})
            continue
        assert endpoint is not None
        try:
            response = await endpoint.respond(request(message["op"], message["body"].encode("utf-8")))
        except Died:
            say({"t": "died"})
            continue
        say({"t": "reply", "status": response.status_code, "body": bytes(response.body).decode("utf-8")})


if __name__ == "__main__":
    asyncio.run(main())
