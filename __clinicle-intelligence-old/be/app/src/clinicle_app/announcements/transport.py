"""The feed download over HTTP, made the way the Node server's `fetch(ANNOUNCEMENTS_URL, …)` makes it.

`redirect: "error"`: any redirect status is a failure, as fetch turns it into "fetch failed". `credentials: "omit"`
and no referrer: the client sends no cookie, reads no ~/.netrc and has no referrer to send. The proxy is the one Node
itself would use, and the reply is framed and decoded as fetch does it (core/outbound.py). Every network failure reads
"fetch failed", fetch's own message, and a body that breaks off or cannot be decoded "terminated".
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from typing import Final

import httpx

from ..core.outbound import FetchFailed, FetchReply, Terminated, fetch_client, fetch_reply, node_env_proxy
from .schema import ANNOUNCEMENTS_URL
from .store import ANNOUNCEMENTS_FETCH_TIMEOUT_MS, DownloadError, Reply

_FETCH_FAILED: Final = "fetch failed"


class _Reply:
    def __init__(self, reply: FetchReply) -> None:
        self._reply = reply

    @property
    def status(self) -> int:
        return self._reply.status

    def header(self, name: str) -> str | None:
        return self._reply.header(name)

    async def chunks(self) -> AsyncIterator[bytes]:
        try:
            # Decoded bytes, as fetch's body is: the cap counts what a gzip reply expands to.
            async for chunk in self._reply.chunks():
                yield chunk
        except Terminated as error:
            raise DownloadError("terminated") from error
        finally:
            await self._reply.aclose()

    async def cancel(self) -> None:
        await self._reply.aclose()


class HttpxTransport:
    """One client for the app's life; `aclose` on shutdown."""

    def __init__(self, env: Mapping[str, str], *, network: httpx.AsyncBaseTransport | None = None) -> None:
        self._proxy = node_env_proxy(env, ANNOUNCEMENTS_URL)
        self._network = network  # tests only: an httpx.MockTransport in place of the network
        self._client: httpx.AsyncClient | None = None

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None:
            try:
                # The store bounds the whole download to the same time; this bounds each step.
                self._client = fetch_client(
                    timeout=ANNOUNCEMENTS_FETCH_TIMEOUT_MS / 1000, proxy=self._proxy, transport=self._network
                )
            except (ValueError, httpx.InvalidURL) as error:  # a proxy setting that is no URL
                raise DownloadError(_FETCH_FAILED) from error
        return self._client

    async def __call__(self, url: str, headers: Mapping[str, str]) -> Reply:
        client = self._get_client()
        request = client.build_request("GET", url, headers=dict(headers))
        try:
            return _Reply(await fetch_reply(client, request))
        except FetchFailed as error:
            raise DownloadError(_FETCH_FAILED) from error

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None
