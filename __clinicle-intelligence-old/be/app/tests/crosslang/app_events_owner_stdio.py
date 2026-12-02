"""The Python app-events owner over stdin and stdout, for app_events_driver.ts: the real endpoint (principal check,
lease, lock, store, saves), with the host socket's questions asked of the driver, by the protocol of
waits_owner_stdio.py.

`OMB_APP_EVENTS_BUG`, a JSON `[module, text, replacement]`, loads that module of the port with that one change (the
parity test's deliberate bugs).
"""

from __future__ import annotations

import asyncio
import importlib
import os
import time
from pathlib import Path
from typing import Any

from starlette.requests import Request

from clinicle_app.core.principal import Principal

from .waits_owner_stdio import Died, DriverHost, hear, say, with_bug

if bug := os.environ.get("OMB_APP_EVENTS_BUG"):
    with_bug(bug)
owner = importlib.import_module("clinicle_app.automation.app_events_owner")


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
        "path": f"/internal/auto-app/{op}",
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
            endpoint = owner.AppEventsOwnerEndpoint(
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
