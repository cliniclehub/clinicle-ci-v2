"""Asking the Node server's host socket: what the question carries, and that a refusal is never taken as an answer."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json

import httpx
import pytest

from clinicle_app.core.host import HOST_HEADER, HostClient, HostError

KEY = bytes(range(32))


def _claims(header: str) -> dict[str, object]:
    version, payload, mac = header.split(".")
    assert version == "v1"
    expected = hmac.new(KEY, b"host-v1." + payload.encode(), hashlib.sha256).digest()
    assert base64.urlsafe_b64decode(mac + "=" * (-len(mac) % 4)) == expected
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))


def test_signs_each_question_for_its_request_path_and_body() -> None:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/v1/visibility":
            return httpx.Response(
                200,
                json={
                    "filtersThreads": True,
                    "hiddenThreads": ["t-2"],
                    "bots": {"b": {"exists": True, "visible": False}},
                },
            )
        return httpx.Response(200, json={"texts": ["a", "x \u2022\u2022\u2022\u2022\u2022\u2022"]})

    async def scenario() -> None:
        client = HostClient("/unused.sock", KEY, network=httpx.MockTransport(answer))
        try:
            visible = await client.visibility("rid-7", ["t-2", "t-1", "t-2"], ["b"])
            assert visible.filters_threads and visible.hides("t-2") and not visible.hides("t-1")
            assert visible.hides_bot("b", False)
            assert await client.scrub_held("rid-7", ["x hunter2", "a", "a"]) == {
                "a": "a",
                "x hunter2": "x \u2022\u2022\u2022\u2022\u2022\u2022",
            }
            assert await client.scrub_held("rid-7", []) == {}
        finally:
            await client.aclose()

    asyncio.run(scenario())
    assert len(seen) == 2, "no question is sent for nothing to scrub"
    for request in seen:
        claims = _claims(request.headers[HOST_HEADER])
        assert claims["rid"] == "rid-7"
        assert claims["path"] == request.url.path
        digest = base64.urlsafe_b64encode(hashlib.sha256(request.content).digest()).rstrip(b"=").decode()
        assert claims["body"] == digest
    assert json.loads(seen[0].content) == {"threads": ["t-1", "t-2"], "bots": ["b"]}
    assert _claims(seen[0].headers[HOST_HEADER])["nonce"] != _claims(seen[1].headers[HOST_HEADER])["nonce"]


@pytest.mark.parametrize("status", [401, 404, 500])
def test_a_refusal_fails_the_request(status: int) -> None:
    async def scenario() -> None:
        client = HostClient(
            "/unused.sock", KEY, network=httpx.MockTransport(lambda _: httpx.Response(status, json={"error": "no"}))
        )
        try:
            await client.visibility("rid", ["t"], [])
        finally:
            await client.aclose()

    with pytest.raises(HostError):
        asyncio.run(scenario())


def test_an_unreachable_server_fails_the_request() -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("gone", request=request)

    async def scenario() -> None:
        client = HostClient("/unused.sock", KEY, network=httpx.MockTransport(refuse))
        try:
            await client.scrub_held("rid", ["x"])
        finally:
            await client.aclose()

    with pytest.raises(HostError):
        asyncio.run(scenario())
