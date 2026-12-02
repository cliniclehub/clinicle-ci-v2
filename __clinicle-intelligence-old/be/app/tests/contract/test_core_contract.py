"""The first black-box contract scenarios, recorded from the TypeScript server (Slice 0).

Each test drives the server over HTTP only and compares a normalized transcript with its golden. The same scenarios
must pass unchanged once a slice forwards their routes to the Python app: that is how a slice proves it changed
nothing a client can see.
"""

from __future__ import annotations

from typing import Any, cast

import httpx
import pytest

from .conftest import Golden
from .launcher import TsServer
from .normalize import Normalizer
from .sse import Frame, read_frames

pytestmark = pytest.mark.contract


def exchange(normalizer: Normalizer, response: httpx.Response) -> dict[str, object]:
    content_type = response.headers.get("content-type", "")
    body: object = response.json() if content_type.startswith("application/json") else response.text
    return {
        "request": {"method": response.request.method, "path": response.request.url.raw_path.decode()},
        "status": response.status_code,
        "contentType": content_type,
        "body": normalizer.value(body),
    }


def test_health(ts_server: TsServer, normalizer: Normalizer, golden: Golden) -> None:
    with ts_server.client() as client:
        owner = client.get("/api/health")
        # Through a proxy there is no loopback trust, so the server answers as it would a stranger.
        stranger = client.get("/api/health", headers={"x-forwarded-for": "203.0.113.9"})
    golden("health", [exchange(normalizer, owner), exchange(normalizer, stranger)])


REFUSALS: list[tuple[str, dict[str, str]]] = [
    ("bogus-bearer", {"authorization": "Bearer omb_sess_not-a-session"}),
    ("proxied", {"x-forwarded-for": "203.0.113.9"}),
    ("cross-origin", {"origin": "http://evil.example"}),
    ("browser-without-session", {"sec-fetch-site": "same-origin", "sec-fetch-mode": "cors"}),
]


def test_auth_session_and_refusals(ts_server: TsServer, normalizer: Normalizer, golden: Golden) -> None:
    with ts_server.client() as client:
        transcript: list[object] = [{"case": "loopback-owner", **exchange(normalizer, client.get("/api/auth/session"))}]
        for name, headers in REFUSALS:
            transcript.append({"case": name, **exchange(normalizer, client.get("/api/auth/session", headers=headers))})
    golden("auth-session", transcript)


def test_public_brand(ts_server: TsServer, normalizer: Normalizer, golden: Golden) -> None:
    with ts_server.client() as client:
        public = client.get("/api/brand", headers={"x-forwarded-for": "203.0.113.9"})
        owner = client.get("/api/brand")
    golden("brand", [exchange(normalizer, public), exchange(normalizer, owner)])


def test_unknown_routes(ts_server: TsServer, normalizer: Normalizer, golden: Golden) -> None:
    with ts_server.client() as client:
        transcript = [
            exchange(normalizer, client.get("/api/no-such-route")),
            exchange(normalizer, client.post("/api/no-such-route", json={})),
            # With the Python app off (the default) its health route does not exist.
            exchange(normalizer, client.get("/api/python/health")),
        ]
    golden("unknown-routes", transcript)


def bot_shape(bot: dict[str, Any]) -> dict[str, object]:
    """What a client relies on in a bot, without its conversation, which the Chief of Staff may extend at any moment."""
    return {
        "keys": sorted(bot),
        "name": bot["name"],
        "chiefOfStaff": bot.get("chiefOfStaff"),
        "hidden": bot.get("hidden"),
        "approvalMode": bot.get("approvalMode"),
        "modelSelection": bot.get("modelSelection"),
        "color": bot.get("color"),
        "taskKeys": sorted({key for task in bot.get("tasks", []) for key in task}),
        "threadIsMain": bot.get("threadId") == bot.get("mainThreadId"),
    }


def test_bots_list_shape(ts_server: TsServer, golden: Golden) -> None:
    with ts_server.client() as client:
        response = client.get("/api/bots")
    assert response.status_code == 200
    body = cast(dict[str, Any], response.json())
    golden(
        "bots-shape",
        {
            "status": response.status_code,
            "keys": sorted(body),
            "bots": [bot_shape(bot) for bot in body["bots"]],
            "sections": body["sections"],
            "groups": body["groups"],
        },
    )


def first_of(frames: list[Frame], kind: str) -> Frame | None:
    for frame in frames:
        data = frame.json()
        if isinstance(data, dict) and cast(dict[str, object], data).get("kind") == kind:
            return frame
    return None


def frame_record(normalizer: Normalizer, frame: Frame | None) -> object:
    if frame is None:
        return None
    return {
        "id": None if frame.id is None else normalizer.text(frame.id),
        "comments": frame.comments,
        "data": normalizer.value(frame.json()),
    }


def test_event_stream_hello_and_heartbeat(ts_server: TsServer, normalizer: Normalizer, golden: Golden) -> None:
    with ts_server.client() as client:
        response, frames = read_frames(client, "/api/events?screens=off", count=12, seconds=4)
    assert response.status_code == 200
    hello, ping = first_of(frames, "hello"), first_of(frames, "ping")
    assert hello is not None and ping is not None, frames
    # The heartbeat is a comment block, then a ping frame (sse-fanout.ts): proxies see bytes, the app sees an event.
    before_ping = frames[frames.index(ping) - 1]
    golden(
        "events-hello-heartbeat",
        {
            "contentType": response.headers.get("content-type"),
            "accelBuffering": response.headers.get("x-accel-buffering"),
            "firstFrameIsHello": frames[0] is hello,
            "hello": frame_record(normalizer, hello),
            "ping": frame_record(normalizer, ping),
            "commentBeforePing": before_ping.comments if not before_ping.data else None,
        },
    )


def test_event_stream_refuses_to_resume_another_stream(
    ts_server: TsServer, normalizer: Normalizer, golden: Golden
) -> None:
    with ts_server.client() as client:
        _, frames = read_frames(
            client, "/api/events?screens=off", count=1, seconds=4, headers={"last-event-id": "zzzzzzzz:5"}
        )
    golden("events-foreign-cursor", frame_record(normalizer, first_of(frames, "hello")))
