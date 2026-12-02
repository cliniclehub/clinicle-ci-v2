"""A server on 127.0.0.1 that answers with exact bytes, for tests of how a client reads a reply."""

from __future__ import annotations

import asyncio
import gzip
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager


def head(status: int, length: int | None, *headers: str | bytes) -> bytes:
    """A reply's head: the status line, the headers as given, then `content-length` unless `length` is None."""
    lines = [f"HTTP/1.1 {status} X".encode(), *(h.encode("latin-1") if isinstance(h, str) else h for h in headers)]
    if length is not None:
        lines.append(f"content-length: {length}".encode())
    return b"".join(line + b"\r\n" for line in lines) + b"\r\n"


def replied(status: int, body: bytes, *headers: str | bytes, overrun: bytes = b"") -> bytes:
    """A whole reply with its Content-Length, then `overrun` past it."""
    return head(status, len(body), *headers) + body + overrun


def member(data: bytes) -> bytes:
    """One gzip member, the same bytes on every run."""
    return gzip.compress(data, mtime=0)


@asynccontextmanager
async def scripted(replies: list[bytes]) -> AsyncIterator[tuple[str, list[bytes]]]:
    """Answers each request, on whatever connection, with the next reply in one write, and keeps the connection open
    until the client closes it or the block ends; yields the server's address and the request lines it read."""
    lines: list[bytes] = []
    queue = list(replies)
    writers: set[asyncio.StreamWriter] = set()

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        writers.add(writer)
        try:
            while True:
                request = await reader.readuntil(b"\r\n\r\n")
                lines.append(request.split(b"\r\n")[0])
                length = next(
                    (
                        int(line.split(b":")[1])
                        for line in request.split(b"\r\n")
                        if line.lower().startswith(b"content-length")
                    ),
                    0,
                )
                await reader.readexactly(length)
                if not queue:
                    return
                writer.write(queue.pop(0))
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    try:
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}", lines
    finally:
        server.close()
        for writer in writers:
            writer.close()
        await server.wait_closed()
