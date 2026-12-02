"""The announcements feed's copy on this server: a port of be/ai/server/announcements/feed.ts.

A copy bundled with the release, a disk cache of the last good download, and a download from main on
raw.githubusercontent.com. Off unless switched on: the download is the upstream project's file, and then no page is
handed a card. It never runs on a timer: a page's ask refreshes the copy once it is an hour old, so a
server nobody opens never downloads it. The request is a plain anonymous GET: no cookie, no id, no version.

The one deliberate difference: the cache is `announcements-py.json` beside the Node server's `announcements.json`, so
the two runtimes never write one file (the route falls back to Node while this app is down).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import os
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, Protocol, cast

from ..core.jscompat import (
    UNDEFINED,
    JsonSyntaxError,
    js_json_dumps,
    js_json_loads,
    js_string_to_number,
    utf8_decode,
)
from .schema import ANNOUNCEMENTS_URL, Card, Feed, FeedError, live_cards, parse_announcement_feed

ANNOUNCEMENTS_ENABLE_ENV: Final = "OMB_ENABLE_ANNOUNCEMENTS_FETCH"
ANNOUNCEMENTS_DISABLE_ENV: Final = "OMB_DISABLE_ANNOUNCEMENTS"
ANNOUNCEMENTS_TTL_MS: Final = 60 * 60 * 1000
ANNOUNCEMENTS_RETRY_MS: Final = 5 * 60 * 1000
ANNOUNCEMENTS_FETCH_TIMEOUT_MS: Final = 10_000
ANNOUNCEMENTS_MAX_BYTES: Final = 64 * 1024
ANNOUNCEMENTS_FIRST_WAIT_MS: Final = 3_000
# What the Node server parses its bundled copy with, so the bundle's updatedAt is never "in the future".
_BUNDLE_NOW_MS: Final = (2**53 - 1) / 2

_logger = logging.getLogger("clinicle_app.announcements")


def announcements_cache_path(data_dir: Path) -> Path:
    """Under providers/, as the Node server's cache is, so backups and Move to Cloud leave it out."""
    return data_dir / "providers" / "announcements" / "announcements-py.json"


class DownloadError(Exception):
    """A download that gave no usable feed; the message is what the log says."""


class Reply(Protocol):
    """The part of an HTTP response a download reads."""

    @property
    def status(self) -> int: ...

    def header(self, name: str) -> str | None: ...

    def chunks(self) -> AsyncIterator[bytes]: ...

    async def cancel(self) -> None: ...


# Sends the GET and returns the reply once its headers arrived; raises on a network failure or a redirect.
Transport = Callable[[str, Mapping[str, str]], Awaitable[Reply]]

REQUEST_HEADERS: Final = {"accept": "application/json", "user-agent": "OpenMausBot"}


def load_bundled(path: Path) -> Feed:
    """The bundled copy, read as the Node server reads its own: an invalid bundle is an error, never ignored."""
    parsed = parse_announcement_feed(js_json_loads(path.read_text("utf-8")), now_ms=_BUNDLE_NOW_MS)
    if isinstance(parsed, FeedError):
        raise ValueError(f"The bundled announcements are invalid ({parsed.error})")
    if parsed.skipped:
        raise ValueError(f"The bundled announcements are invalid ({parsed.skipped[0]})")
    return parsed.feed


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _message(error: BaseException) -> str:
    return str(error) or type(error).__name__


@dataclass
class AnnouncementStore:
    data_dir: Path
    bundled: Feed
    transport: Transport
    env: Mapping[str, str] = field(default_factory=lambda: dict(os.environ))
    now: Callable[[], int] = _now_ms
    timeout_ms: int = ANNOUNCEMENTS_FETCH_TIMEOUT_MS
    max_bytes: int = ANNOUNCEMENTS_MAX_BYTES
    log: Callable[[str], None] = field(default=lambda line: _logger.warning("%s", line))

    def __post_init__(self) -> None:
        self._feed = self.bundled
        self._cache_path = announcements_cache_path(self.data_dir)
        self._fetched_at_ms: float | None = None
        self._last_attempt_ms: float | None = None
        self._disk_checked = False
        self._inflight: asyncio.Task[Feed] | None = None

    def _log(self, text: str) -> None:
        self.log(f"[announcements] {text}")

    @property
    def disabled(self) -> bool:
        env = self.env
        return env.get(ANNOUNCEMENTS_ENABLE_ENV) != "1" or env.get(ANNOUNCEMENTS_DISABLE_ENV) == "1"

    @property
    def fetched_at_ms(self) -> float | None:
        return self._fetched_at_ms

    def current(self) -> Feed:
        """The newest usable copy. Reads the disk cache once and never waits on the network."""
        if not self._disk_checked:
            self._load_disk_cache()
        return self._feed

    def cards(self) -> list[Card]:
        """What a page is handed: nothing when switched off, else the cards whose time has not passed."""
        return [] if self.disabled else live_cards(self.current().cards, self.now())

    def refresh(self, *, force: bool = False, ttl_ms: int = ANNOUNCEMENTS_TTL_MS) -> asyncio.Future[Feed]:
        """Skipped inside `ttl_ms` of the last good fetch and for a while after a failed one, unless `force`.
        Concurrent calls share one request. Never raises."""
        if self.disabled:
            done: asyncio.Future[Feed] = asyncio.get_running_loop().create_future()
            done.set_result(self.current())
            return done
        if self._inflight is None:
            # Eager, as a JavaScript async function is: the download starts inside this call, not on a later turn of
            # the loop, so a page's answer never goes out before the refresh it set off has begun.
            task = asyncio.eager_task_factory(asyncio.get_running_loop(), self._refresh_once(force, ttl_ms))
            if not task.done():  # one that finished inside this call has already let go of `_inflight`
                self._inflight = task
            return task
        return self._inflight

    async def _refresh_once(self, force: bool, ttl_ms: int) -> Feed:
        try:
            return await self._fetch_and_store(force, ttl_ms)
        finally:
            self._inflight = None  # Node's `.finally(() => { this.inflight = undefined })`

    async def cards_for_page(self, first_wait_ms: int = ANNOUNCEMENTS_FIRST_WAIT_MS) -> list[Card]:
        """A page's ask: the cards now, after waiting a moment for a first download only if none was ever fetched."""
        if self.disabled:
            return []
        self.current()
        refreshing = self.refresh()
        if self._fetched_at_ms is None:
            await asyncio.wait({refreshing}, timeout=first_wait_ms / 1000)
        return self.cards()

    def _load_disk_cache(self) -> None:
        self._disk_checked = True
        try:
            if not self._cache_path.exists() or self._cache_path.stat().st_size > self.max_bytes * 2:
                return
            raw = js_json_loads(utf8_decode(self._cache_path.read_bytes(), strip_bom=False))
            if raw is None:
                raise TypeError("Cannot read properties of null (reading 'feed')")
            # A string, number or array has no `feed` either: JavaScript reads undefined there.
            source = cast(dict[str, object], raw) if isinstance(raw, dict) else {}
            parsed = parse_announcement_feed(source.get("feed", UNDEFINED), now_ms=self.now())
            if isinstance(parsed, FeedError):
                self._log(f"ignoring the cached copy ({parsed.error})")
                return
            feed = parsed.feed
            if self._feed.updated_at_ms > feed.updated_at_ms:
                return
            self._feed = feed
            fetched = source.get("fetchedAtMs")
            finite = isinstance(fetched, int | float) and not isinstance(fetched, bool) and math.isfinite(fetched)
            self._fetched_at_ms = cast(float, fetched) if finite else None
        except (OSError, JsonSyntaxError, TypeError, ValueError) as error:
            self._log(f"could not read the cached copy ({_message(error)})")

    async def _fetch_and_store(self, force: bool, ttl_ms: int) -> Feed:
        self.current()
        now = self.now()

        # Expire timestamps from the future after a clock rollback; the cache crosses restarts, so no monotonic clock.
        def within(since_ms: float | None, window_ms: int) -> bool:
            return since_ms is not None and now >= since_ms and now - since_ms < window_ms

        if not force and within(self._fetched_at_ms, ttl_ms):
            return self._feed
        if not force and within(self._last_attempt_ms, ANNOUNCEMENTS_RETRY_MS):
            return self._feed
        self._last_attempt_ms = now

        try:
            fetched, skipped = await self._download()
            for line in skipped:
                self._log(f"skipping {line}")
        except Exception as error:
            self._log(f"could not refresh the announcements ({_message(error)}); keeping the current copy")
            return self._feed
        # A stale CDN copy loses to what we already have, so it cannot bring back a card a newer copy removed.
        if fetched.updated_at_ms < self._feed.updated_at_ms:
            self._log(f"ignoring a downloaded copy older than the current one ({fetched.updated_at})")
            return self._feed
        self._feed = fetched
        self._fetched_at_ms = now
        self._last_attempt_ms = None
        try:
            self._cache_path.parent.mkdir(parents=True, exist_ok=True)
            text = js_json_dumps({"fetchedAtMs": now, "feed": fetched.to_json()})
            write_file_atomic(self._cache_path, cast(str, text).encode("utf-8"))
        except OSError as error:
            self._log(f"could not save the downloaded announcements ({_message(error)})")
        return self._feed

    async def _download(self) -> tuple[Feed, tuple[str, ...]]:
        try:
            async with asyncio.timeout(self.timeout_ms / 1000):
                reply = await self.transport(ANNOUNCEMENTS_URL, REQUEST_HEADERS)
                try:
                    # `await fetch()` always yields once in JavaScript, even for a reply that is already there; so
                    # does this, so the page that set off the download is answered with the copy it found, as in Node.
                    await asyncio.sleep(0)
                    if reply.status != 200:
                        raise DownloadError(f"HTTP {reply.status}")
                    declared = js_string_to_number(reply.header("content-length") or "")
                    if math.isfinite(declared) and declared > self.max_bytes:
                        raise DownloadError(f"larger than {self.max_bytes} bytes")
                    text = await self._read_capped(reply)
                except BaseException:
                    # Whatever ended the download early (a refusal, the cap, the timeout), the reply is let go now.
                    with contextlib.suppress(Exception):
                        await reply.cancel()
                    raise
        except TimeoutError as error:
            raise DownloadError("it did not answer in time") from error
        try:
            value = js_json_loads(text)
        except JsonSyntaxError as error:
            raise DownloadError("not valid JSON") from error
        parsed = parse_announcement_feed(value, now_ms=self.now())
        if isinstance(parsed, FeedError):
            raise DownloadError(parsed.error)
        return parsed.feed, parsed.skipped

    async def _read_capped(self, reply: Reply) -> str:
        total = 0
        parts: list[bytes] = []
        async for chunk in reply.chunks():
            total += len(chunk)
            if total > self.max_bytes:
                raise DownloadError(f"larger than {self.max_bytes} bytes")
            parts.append(chunk)
        return utf8_decode(b"".join(parts), strip_bom=True)


def write_file_atomic(path: Path, data: bytes) -> None:
    """The Node server's writeFileAtomic: a temp file beside it, fsync, then rename over the old copy."""
    temp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666)
    try:
        try:
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view) :]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            temp.unlink()
        raise
