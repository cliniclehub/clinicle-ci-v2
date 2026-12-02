"""Outbound HTTP as the Node server's own `fetch` makes it.

Node's fetch goes through a proxy only when the server was started with NODE_USE_ENV_PROXY=1 (or --use-env-proxy):
then undici's EnvHttpProxyAgent picks it from https_proxy/HTTPS_PROXY, http_proxy/HTTP_PROXY and no_proxy/NO_PROXY.
The Node side hands those settings to this app only in that case (be/ai/server/python-app/sidecar.ts), and
`node_env_proxy` repeats undici's choice (lib/dispatcher/env-http-proxy-agent.js, Node 24.22's undici 7.30).

Clients made here (`fetch_client`) never read ~/.netrc, proxy or certificate settings on their own (`trust_env=False`),
so nothing of the person's goes out with a request the Node server would send bare; they follow no redirect, keep no
cookies (`NoCookies`) and open a connection for each request. `fetch_reply` reads a reply as undici 7.30's fetch reads
it: a redirect status fails; so does a head llhttp refuses and h11 0.16 takes (Content-Length with Transfer-Encoding,
header names and values of 16 KiB or more, a control character in a value); Content-Encoding is read as latin-1; a
204, 205 or 304 has an empty body; gzip (a NUL after a member is padding, anything else another member) and deflate
are decoded as Node's zlib decodes them, as the body arrives.

Known divergences, where h11 frames a reply other than llhttp and httpx shows too little of the head to tell: a 100
Continue before the reply, LF-only line endings, an obs-fold continuation line, one Content-Length repeated or listed
(`48, 48`: h11 merges them) and a chunk size followed by a space are read (Node fails); trailing whitespace in a header
value does not count toward the 16 KiB (h11 drops it); a Transfer-Encoding other than one `chunked` (identity, gzip,
`gzip, chunked`, two headers) fails (Node reads it). br and zstd bodies fail: Python's standard library cannot decode
them, which Node does.
"""

from __future__ import annotations

import errno
import math
import re
import zlib
from collections.abc import AsyncIterator, Mapping, Sequence
from http.client import HTTPResponse
from http.cookiejar import Cookie, CookieJar
from typing import Final, Protocol, cast
from urllib.request import Request

import ada_url
import httpx

from .jscompat import JS_WHITESPACE, js_lower, js_trim

__all__ = [
    "FetchFailed",
    "FetchReply",
    "NoCookies",
    "Terminated",
    "fetch_client",
    "fetch_reply",
    "node_env_proxy",
    "uses_env_proxy",
]


class NoCookies(CookieJar):
    """A cookie jar that keeps nothing, for every httpx client that stands in for Node's fetch (`cookies=NoCookies()`).
    Node's fetch (undici 7) has no cookie store; httpx 0.28 keeps each Set-Cookie on the client and sends it with every
    later request to that host, whatever the port, so a reply from one server would reach another."""

    def extract_cookies(self, response: HTTPResponse, request: Request) -> None:
        return None

    def set_cookie(self, cookie: Cookie) -> None:
        return None


# --- the proxy Node would take ---------------------------------------------------------------------------------------

_DEFAULT_PORTS: Final = {"http:": 80, "https:": 443}
_NO_PROXY_SPLIT: Final = re.compile("[," + re.escape(JS_WHITESPACE) + "]")
_HOST_PORT: Final = re.compile(r"^(.+):([0-9]+)\Z", re.DOTALL)
_PORT_SUFFIX: Final = re.compile(r":[0-9]*\Z")
_NO_PROXY_PREFIX: Final = re.compile(r"^\*?\.")


def uses_env_proxy(env: Mapping[str, str]) -> bool:
    return env.get("NODE_USE_ENV_PROXY") == "1"


def _first_set(env: Mapping[str, str], *names: str) -> str | None:
    """`a ?? b`: the first variable that exists, even when it is empty."""
    for name in names:
        if name in env:
            return env[name]
    return None


def _js_port(digits: str) -> float:
    """`Number.parseInt(digits, 10)` for ASCII digits, without Python's limit on the length of an int's digits."""
    significant = digits.lstrip("0") or "0"
    return int(significant) if len(significant) <= 20 else math.inf


def _should_proxy(no_proxy: str, hostname: str, port: int) -> bool:
    entries: list[tuple[str, float]] = []
    for entry in _NO_PROXY_SPLIT.split(no_proxy):
        if not entry:
            continue
        parsed = _HOST_PORT.match(entry)
        host = js_lower(_NO_PROXY_PREFIX.sub("", parsed.group(1) if parsed else entry, count=1))
        entries.append((host, _js_port(parsed.group(2)) if parsed else 0))
    if not entries:
        return True
    if no_proxy == "*":
        return False
    for host, entry_port in entries:
        if entry_port and entry_port != port:
            continue
        if hostname == host or hostname.endswith(f".{host}"):
            return False
    return True


def node_env_proxy(env: Mapping[str, str], url: str) -> str | None:
    """The proxy Node's fetch would send `url` through, or None for a direct connection. The host is the WHATWG host
    without its port (an IPv6 address keeps its brackets), as undici compares it with NO_PROXY."""
    if not uses_env_proxy(env):
        return None
    http_proxy = _first_set(env, "http_proxy", "HTTP_PROXY") or None
    https_proxy = _first_set(env, "https_proxy", "HTTPS_PROXY") or None
    parsed = ada_url.URL(url)
    hostname = js_lower(_PORT_SUFFIX.sub("", parsed.host))
    port = int(parsed.port or 0) or _DEFAULT_PORTS.get(parsed.protocol, 0)
    if not _should_proxy(_first_set(env, "no_proxy", "NO_PROXY") or "", hostname, port):
        return None
    if parsed.protocol == "https:":
        return https_proxy or http_proxy
    return http_proxy


# --- the request and its reply ----------------------------------------------------------------------------------------


class FetchFailed(Exception):
    """fetch's `TypeError: fetch failed`: nothing usable came back (refused, reset, a redirect, a head undici refuses,
    a reply that is not HTTP). `refused` is drivers/ollama.ts `nobodyListening`: every address the host has refused."""

    def __init__(self, refused: bool = False) -> None:
        super().__init__("fetch failed")
        self.refused = refused


class Terminated(Exception):
    """The body broke off or could not be decoded after the headers: `TypeError: terminated` from reading it."""

    def __init__(self) -> None:
        super().__init__("terminated")


def _refused(error: BaseException) -> bool:
    """The connection was refused, at every address when the host has several (an ExceptionGroup from anyio's happy
    eyeballs, where Node's has an AggregateError). httpx's ConnectError leads there through httpcore's (raised while
    handling anyio's OSError, so its context, not its cause)."""
    seen: BaseException | None = error
    while seen is not None:
        if isinstance(seen, BaseExceptionGroup):
            group = cast(BaseExceptionGroup[BaseException], seen)
            return bool(group.exceptions) and all(_refused(entry) for entry in group.exceptions)
        if isinstance(seen, OSError) and seen.errno == errno.ECONNREFUSED:
            return True
        seen = seen.__cause__ if seen.__cause__ is not None else seen.__context__
    return False


def fetch_client(
    *, timeout: float | None, proxy: str | None = None, transport: httpx.AsyncBaseTransport | None = None
) -> httpx.AsyncClient:
    """An httpx client for `fetch_reply`. `transport` replaces the network (tests only)."""
    client = httpx.AsyncClient(
        trust_env=False,
        follow_redirects=False,
        cookies=NoCookies(),
        timeout=timeout,
        proxy=proxy,
        transport=transport,
        # A connection per request: undici 7.30 drops a connection that has bytes past the end of a reply (a 204 or
        # 304 with a body, a body longer than its Content-Length) and asks again on a new one, where httpcore 1.0 would
        # read those bytes as the next reply. This also lifts httpx's cap of 100 connections; undici has none, so a
        # thousand requests at once open about a thousand sockets in both.
        limits=httpx.Limits(max_keepalive_connections=0),
    )
    # httpx asks for zstd once the `zstandard` package is installed (the `semantic` extra brings it), and
    # `fetch_reply` cannot decode it: the request says what it said without that package.
    client.headers["accept-encoding"] = client.headers["accept-encoding"].replace(", zstd", "")
    return client


_REDIRECT_STATUSES: Final = frozenset({301, 302, 303, 307, 308})
# fetch's null body statuses but 101, which h11 refuses unasked, as undici does.
_NULL_BODY_STATUSES: Final = frozenset({204, 205, 304})
# Node's http.maxHeaderSize, undici's limit on a reply's header names and values together.
_HEADERS_MAX: Final = 16_384
# What llhttp (undici 7.30) refuses in a header value: control characters but HTAB, and DEL.
_BAD_VALUE_BYTE: Final = re.compile(rb"[\x00-\x08\x0a-\x1f\x7f]")


def _check_head(raw: Sequence[tuple[bytes, bytes]]) -> None:
    names = {name.lower() for name, _ in raw}
    if b"content-length" in names and b"transfer-encoding" in names:
        raise FetchFailed()
    size = sum(len(name) + len(value) for name, value in raw)
    if size >= _HEADERS_MAX or any(_BAD_VALUE_BYTE.search(value) for _, value in raw):
        raise FetchFailed()


def _header(raw: Sequence[tuple[bytes, bytes]], name: bytes) -> str | None:
    """`headers.get(name)`: every value of the name, read as latin-1, joined by ", "."""
    values = [value.decode("latin-1") for key, value in raw if key.lower() == name]
    return ", ".join(values) if values else None


class _Decompressor(Protocol):
    @property
    def eof(self) -> bool: ...

    @property
    def unused_data(self) -> bytes: ...

    def decompress(self, data: bytes, /) -> bytes: ...


class _Decoder(Protocol):
    def feed(self, data: bytes) -> bytes: ...


class _Gunzip:
    """Node's Gunzip (src/node_zlib.cc, Node 24): after a member, a byte other than NUL starts the next member, which
    must be gzip; a NUL is padding and ends the body there. A cut-off member ends leniently (undici's Z_SYNC_FLUSH)."""

    def __init__(self) -> None:
        self._member: _Decompressor = zlib.decompressobj(31)
        self._ended = False

    def feed(self, data: bytes) -> bytes:
        out = bytearray()
        while data and not self._ended:
            if self._member.eof:
                if data[0] == 0:
                    self._ended = True
                    break
                self._member = zlib.decompressobj(31)
            out += self._member.decompress(data)
            data = self._member.unused_data if self._member.eof else b""
        return bytes(out)


class _Inflate:
    """undici's InflateStream: zlib-wrapped or raw deflate, as the first byte says; whatever follows the stream is
    dropped."""

    def __init__(self) -> None:
        self._stream: _Decompressor | None = None

    def feed(self, data: bytes) -> bytes:
        if self._stream is None:
            if not data:
                return b""
            self._stream = zlib.decompressobj(15 if (data[0] & 0x0F) == 0x08 else -15)
        if self._stream.eof:
            return b""
        return self._stream.decompress(data)


_UNSUPPORTED: Final = ("br", "zstd")


def _codings(content_encoding: str | None) -> list[str]:
    """The codings undici decodes, from the last: gzip (x-gzip), deflate, br, zstd; an unknown one means none at all,
    more than five fail the request."""
    codings = js_lower(content_encoding).split(",") if content_encoding else []
    if len(codings) > 5:
        raise FetchFailed()
    out: list[str] = []
    for coding in reversed(codings):
        name = js_trim(coding)
        if name not in ("gzip", "x-gzip", "deflate", *_UNSUPPORTED):
            return []
        out.append("gzip" if name == "x-gzip" else name)
    return out


class FetchReply:
    """A reply as fetch hands it over: its status, its headers, and its body as fetch decodes it, read once."""

    def __init__(self, response: httpx.Response) -> None:
        self._response = response
        raw = response.headers.raw
        null_body = response.status_code in _NULL_BODY_STATUSES
        self._codings = [] if null_body else _codings(_header(raw, b"content-encoding"))
        self._null_body = null_body

    @property
    def status(self) -> int:
        return self._response.status_code

    @property
    def ok(self) -> bool:
        return 200 <= self.status <= 299

    def header(self, name: str) -> str | None:
        return _header(self._response.headers.raw, name.lower().encode("latin-1"))

    async def chunks(self) -> AsyncIterator[bytes]:
        """The body's bytes, decoded, as they arrive. Terminated when it breaks off or cannot be decoded."""
        if self._null_body:
            return
        if any(name in _UNSUPPORTED for name in self._codings):
            raise Terminated()
        decoders: list[_Decoder] = [_Gunzip() if name == "gzip" else _Inflate() for name in self._codings]
        try:
            async for raw in self._response.aiter_raw():
                data = raw
                for decoder in decoders:
                    data = decoder.feed(data)
                if data:
                    yield data
        except (httpx.HTTPError, OSError, zlib.error) as error:
            raise Terminated() from error

    async def read(self) -> bytes:
        return b"".join([chunk async for chunk in self.chunks()])

    async def aclose(self) -> None:
        await self._response.aclose()


async def fetch_reply(client: httpx.AsyncClient, request: httpx.Request) -> FetchReply:
    """Sends `request` and reads the reply's head as fetch does (`redirect: "error"`); the caller reads the body, then
    closes the reply."""
    try:
        response = await client.send(request, stream=True)
    except (httpx.HTTPError, OSError) as error:
        raise FetchFailed(refused=_refused(error)) from error
    try:
        if response.status_code in _REDIRECT_STATUSES:
            raise FetchFailed()  # "unexpected redirect"
        _check_head(response.headers.raw)
        return FetchReply(response)
    except BaseException:
        await response.aclose()
        raise
