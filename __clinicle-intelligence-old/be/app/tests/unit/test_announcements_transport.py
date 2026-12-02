"""The feed download over HTTP: the request the Node server's fetch would send, and the proxy it would take."""

from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest

from clinicle_app.announcements.schema import ANNOUNCEMENTS_URL
from clinicle_app.announcements.store import REQUEST_HEADERS, DownloadError
from clinicle_app.announcements.transport import HttpxTransport
from clinicle_app.core.outbound import node_env_proxy

from .raw_replies import head, member, replied, scripted


def test_sends_a_plain_get_with_nothing_of_the_persons(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    netrc = tmp_path / "netrc"
    netrc.write_text("machine raw.githubusercontent.com login someone password secret\n")
    netrc.chmod(0o600)
    monkeypatch.setenv("NETRC", str(netrc))
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")  # ignored: this transport never reads the environment
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, headers={"content-length": "2"}, stream=httpx.ByteStream(b"{}"))

    async def scenario() -> tuple[int, str | None, bytes]:
        transport = HttpxTransport({}, network=httpx.MockTransport(answer))
        try:
            reply = await transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
            body = b"".join([chunk async for chunk in reply.chunks()])
            return reply.status, reply.header("content-length"), body
        finally:
            await transport.aclose()

    assert asyncio.run(scenario()) == (200, "2", b"{}")
    (request,) = seen
    assert str(request.url) == ANNOUNCEMENTS_URL
    assert request.method == "GET"
    assert request.headers["accept"] == "application/json"
    assert request.headers["user-agent"] == "OpenMausBot"
    for name in ("authorization", "cookie", "referer", "proxy-authorization"):
        assert name not in request.headers


def test_keeps_no_cookie_from_one_download_to_the_next() -> None:
    """Node's fetch has no cookie store: a Set-Cookie on one reply is never sent back with the next download."""
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        cookies = [("set-cookie", "feed=1; Path=/"), ("set-cookie", "kept=2; Path=/; Max-Age=600; Secure")]
        return httpx.Response(200, headers=[*cookies, ("content-length", "2")], stream=httpx.ByteStream(b"{}"))

    async def scenario() -> None:
        transport = HttpxTransport({}, network=httpx.MockTransport(answer))
        try:
            for _ in range(2):
                reply = await transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
                assert b"".join([chunk async for chunk in reply.chunks()]) == b"{}"
        finally:
            await transport.aclose()

    asyncio.run(scenario())
    assert [request.headers.get("cookie") for request in seen] == [None, None]


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_a_redirect_is_a_failure_as_fetch_makes_it(status: int) -> None:
    def answer(_: httpx.Request) -> httpx.Response:
        return httpx.Response(status, headers={"location": "https://example.com/elsewhere.json"})

    async def scenario() -> None:
        transport = HttpxTransport({}, network=httpx.MockTransport(answer))
        try:
            await transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
        finally:
            await transport.aclose()

    with pytest.raises(DownloadError, match=r"^fetch failed$"):
        asyncio.run(scenario())


def test_a_network_failure_reads_fetch_failed() -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    async def scenario() -> None:
        transport = HttpxTransport({}, network=httpx.MockTransport(answer))
        try:
            await transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
        finally:
            await transport.aclose()

    with pytest.raises(DownloadError, match=r"^fetch failed$"):
        asyncio.run(scenario())


def test_goes_through_the_proxy_node_would_use_and_only_that_one() -> None:
    """A local stand-in proxy records the CONNECT and hangs up, so nothing leaves this machine."""

    async def scenario() -> list[bytes]:
        lines: list[bytes] = []

        async def record(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            lines.append(await reader.readline())
            writer.close()

        server = await asyncio.start_server(record, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        transport = HttpxTransport({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": f"http://127.0.0.1:{port}"})
        try:
            with pytest.raises(DownloadError, match=r"^fetch failed$"):
                await transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
        finally:
            await transport.aclose()
            server.close()
            await server.wait_closed()
        return lines

    assert asyncio.run(scenario()) == [b"CONNECT raw.githubusercontent.com:443 HTTP/1.1\r\n"]


URL = ANNOUNCEMENTS_URL
PROXY = "http://proxy.example:3128"


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({"HTTPS_PROXY": PROXY}, None),  # Node's fetch ignores the proxy settings without NODE_USE_ENV_PROXY
        ({"NODE_USE_ENV_PROXY": "1"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY}, PROXY),
        ({"NODE_USE_ENV_PROXY": "1", "https_proxy": PROXY, "HTTPS_PROXY": "http://other:1"}, PROXY),
        ({"NODE_USE_ENV_PROXY": "1", "https_proxy": "", "HTTPS_PROXY": PROXY}, None),  # `??`: empty still wins
        ({"NODE_USE_ENV_PROXY": "1", "HTTP_PROXY": PROXY}, PROXY),  # https falls back to the http proxy
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "*"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "githubusercontent.com"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": ".githubusercontent.com"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "*.githubusercontent.com"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "RAW.githubusercontent.com:443"}, None),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "raw.githubusercontent.com:8443"}, PROXY),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "usercontent.com"}, PROXY),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "localhost, 127.0.0.1"}, PROXY),
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "NO_PROXY": "a.com *"}, PROXY),  # only an exact "*"
        ({"NODE_USE_ENV_PROXY": "1", "HTTPS_PROXY": PROXY, "no_proxy": "", "NO_PROXY": "*"}, PROXY),
    ],
)
def test_picks_the_proxy_as_undici_does(env: dict[str, str], expected: str | None) -> None:
    assert node_env_proxy(env, URL) == expected


def _digits(number: int, zero: int) -> str:
    return "".join(chr(zero + int(digit)) for digit in str(number))


ON = {"NODE_USE_ENV_PROXY": "1", "HTTP_PROXY": PROXY}
V4, V6, LOCAL = "http://127.0.0.1:8080/x", "http://[::1]:8080/x", "http://localhost:8080/x"


@pytest.mark.parametrize(
    ("no_proxy", "url", "expected"),
    [
        ("[::1]", V6, None),  # undici compares the WHATWG host, brackets and all
        ("[::1]:8080", V6, None),
        ("[::1]:8081", V6, PROXY),
        ("::1:8080", V6, PROXY),
        ("::1", V6, PROXY),  # host ":" on port 1
        ("foo" + chr(0x1C) + "127.0.0.1", V4, PROXY),  # U+001C-U+001F and U+0085 are not JavaScript's \s
        ("foo" + chr(0x1F) + "localhost", LOCAL, PROXY),
        ("foo" + chr(0x85) + "127.0.0.1", V4, PROXY),
        ("foo" + chr(0xFEFF) + "127.0.0.1", V4, None),  # U+FEFF and U+3000 are
        ("foo" + chr(0x3000) + "127.0.0.1", V4, None),
        ("foo" + chr(0xA0) + "127.0.0.1", V4, None),
        ("127.0.0.1:" + _digits(8080, 0x660), V4, PROXY),  # JavaScript's \d is 0-9 only
        ("127.0.0.1:" + _digits(8080, 0xFF10), V4, PROXY),
        ("127.0.0.1:" + "0" * 5_000 + "8080", V4, None),  # parseInt reads any number of digits
        ("127.0.0.1:" + "9" * 5_000, V4, PROXY),
        ("127.0.0.1:0", V4, None),
        ("LOCALHOST", LOCAL, None),
        (".0.0.1", V4, None),
        ("*.0.0.1", V4, None),
        ("*0.0.1", V4, PROXY),
    ],
)
def test_no_proxy_is_read_as_undici_reads_it(no_proxy: str, url: str, expected: str | None) -> None:
    assert node_env_proxy({**ON, "NO_PROXY": no_proxy}, url) == expected


A, B = b'{"cards":[]}', b'{"more":1}'
SIX = "content-encoding: gzip, gzip, gzip, gzip, gzip, gzip"
CL_AND_TE = head(200, None, "content-length: 3", "transfer-encoding: chunked") + b"3\r\nabc\r\n0\r\n\r\n"


def _download(reply: bytes) -> tuple[str, int | None, bytes]:
    async def scenario() -> tuple[str, int | None, bytes]:
        transport = HttpxTransport({})
        try:
            async with scripted([reply]) as (base, _):
                answer = await transport(f"{base}/feed.json", REQUEST_HEADERS)
                return "ok", answer.status, b"".join([chunk async for chunk in answer.chunks()])
        except DownloadError as error:
            return str(error), None, b""
        finally:
            await transport.aclose()

    return asyncio.run(scenario())


@pytest.mark.parametrize(
    ("reply", "expected"),
    [
        (replied(200, member(A), "content-encoding: gzip"), ("ok", 200, A)),
        (replied(200, member(A) + member(B), "content-encoding: gzip"), ("ok", 200, A + B)),
        (replied(200, member(A) + b"\x00" + member(B), "content-encoding: gzip"), ("ok", 200, A)),
        (replied(200, member(A) + b"garbage", "content-encoding: gzip"), ("terminated", None, b"")),
        (replied(200, member(A), "content-encoding: x-gzip"), ("ok", 200, A)),
        (replied(200, member(A), "content-encoding: gzip, identity"), ("ok", 200, member(A))),
        (replied(200, member(A), b"content-encoding: \xc2\xa0gzip"), ("ok", 200, member(A))),
        (replied(200, A, SIX), ("fetch failed", None, b"")),
        (replied(205, A), ("ok", 205, b"")),
        (replied(304, A, SIX), ("ok", 304, b"")),
        (CL_AND_TE, ("fetch failed", None, b"")),
        (replied(200, A, "x-a: " + "a" * 16_384), ("fetch failed", None, b"")),
    ],
    ids=[
        "gzip", "two gzip members", "a NUL, then a member", "a member, then garbage", "x-gzip", "gzip, identity",
        "Content-Encoding C2 A0 gzip", "six codings", "205 with a body", "304 with six codings",
        "Content-Length with Transfer-Encoding", "16 KiB of headers",
    ],
)  # fmt: skip
def test_reads_the_reply_as_fetch_does(reply: bytes, expected: tuple[str, int | None, bytes]) -> None:
    """What Node's fetch hands the feed download for each reply (probed on Node 24.22, undici 7.30)."""
    assert _download(reply) == expected
