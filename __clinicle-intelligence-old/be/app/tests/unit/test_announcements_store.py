"""be/ai/server/announcements/feed.test.ts, case for case, against the Python store.

tests/crosslang/test_announcements_parity.py then runs both stores through the same scripts and compares every answer.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Coroutine, Iterator
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.announcements.schema import ANNOUNCEMENTS_URL, Feed, iso_datetime_ms
from clinicle_app.announcements.store import (
    ANNOUNCEMENTS_DISABLE_ENV,
    ANNOUNCEMENTS_ENABLE_ENV,
    ANNOUNCEMENTS_RETRY_MS,
    ANNOUNCEMENTS_TTL_MS,
    AnnouncementStore,
    announcements_cache_path,
    load_bundled,
)
from clinicle_app.settings import DEFAULT_ANNOUNCEMENTS_BUNDLE

from .fake_feed import Answer, FakeTransport, reply

NOW = int(iso_datetime_ms("2026-12-01T10:00:00Z"))


def card(card_id: str, **extra: object) -> dict[str, object]:
    return {
        "id": card_id,
        "kind": "product",
        "title": "Title",
        "body": "Body.",
        "primary": {"label": "Open", "action": {"open_url": "https://example.com/"}},
        "ends": "2026-12-31T00:00:00Z",
        **extra,
    }


def feed_json(updated_at: str, cards: list[dict[str, object]]) -> str:
    return json.dumps({"version": 1, "updatedAt": updated_at, "cards": cards})


BUNDLED = Feed("2026-11-01T00:00:00Z", ())


class Subject:
    def __init__(
        self, data_dir: Path, transport: FakeTransport, env: dict[str, str] | None = None, bundled: Feed = BUNDLED
    ):
        self.time = NOW
        self.logs: list[str] = []
        self.transport = transport
        self.store = AnnouncementStore(
            data_dir=data_dir,
            bundled=bundled,
            transport=transport,
            env={ANNOUNCEMENTS_ENABLE_ENV: "1"} if env is None else env,
            now=lambda: self.time,
            log=self.logs.append,
        )

    def advance(self, ms: int) -> None:
        self.time += ms


@pytest.fixture
def data_dir(tmp_path: Path) -> Iterator[Path]:
    yield tmp_path


def run[T](coroutine: Coroutine[Any, Any, T]) -> T:
    return asyncio.run(coroutine)


def ids(cards: list[dict[str, object]]) -> list[object]:
    return [entry["id"] for entry in cards]


# The file is the upstream project's: nothing of it is read or shown unless someone asks for it.
@pytest.mark.parametrize("env", [{}, {ANNOUNCEMENTS_ENABLE_ENV: "true"}, {ANNOUNCEMENTS_ENABLE_ENV: ""}])
def test_stays_off_unless_switched_on(data_dir: Path, env: dict[str, str]) -> None:
    saved = announcements_cache_path(data_dir)
    saved.parent.mkdir(parents=True)
    feed = {"version": 1, "updatedAt": "2026-11-20T09:00:00Z", "cards": [card("saved-card")]}
    saved.write_text(json.dumps({"fetchedAtMs": NOW - 1000, "feed": feed}))
    transport = FakeTransport()
    bundled = Feed("2026-11-01T00:00:00Z", (card("bundled-card"),))
    subject = Subject(data_dir, transport, env=env, bundled=bundled)

    async def scenario() -> list[dict[str, object]]:
        cards = await subject.store.cards_for_page()
        await subject.store.refresh(force=True)
        return cards + subject.store.cards()

    assert run(scenario()) == []
    assert transport.calls == []
    assert subject.store.disabled is True


def test_bundles_the_repository_file_and_never_fetches_while_switched_off(data_dir: Path) -> None:
    assert load_bundled(DEFAULT_ANNOUNCEMENTS_BUNDLE).to_json()["version"] == 1
    transport = FakeTransport()
    bundled = Feed("2026-11-01T00:00:00Z", (card("bundled-card"),))
    on = {ANNOUNCEMENTS_ENABLE_ENV: "1", ANNOUNCEMENTS_DISABLE_ENV: "1"}
    subject = Subject(data_dir, transport, env=on, bundled=bundled)

    async def scenario() -> list[dict[str, object]]:
        cards = await subject.store.cards_for_page()
        await subject.store.refresh(force=True)
        return cards

    assert run(scenario()) == []
    assert transport.calls == []
    assert subject.store.disabled is True


def test_asks_mains_raw_file_with_a_plain_get_and_keeps_what_it_got(data_dir: Path) -> None:
    transport = FakeTransport([reply(feed_json("2026-12-01T09:00:00Z", [card("phone-app")]))])
    subject = Subject(data_dir, transport)
    assert ids(run(subject.store.cards_for_page())) == ["phone-app"]
    url, headers = transport.calls[0]
    assert url == ANNOUNCEMENTS_URL
    assert sorted(headers) == ["accept", "user-agent"]
    assert "?" not in url and "#" not in url
    assert announcements_cache_path(data_dir).exists()
    # A later start reads the copy on disk before any download.
    assert ids(Subject(data_dir, FakeTransport()).store.cards()) == ["phone-app"]


def test_fetches_at_most_hourly_however_many_pages_ask(data_dir: Path) -> None:
    transport = FakeTransport([reply(feed_json("2026-12-01T09:00:00Z", []))])
    subject = Subject(data_dir, transport)

    async def scenario() -> None:
        await asyncio.gather(*(subject.store.cards_for_page() for _ in range(3)))
        subject.advance(ANNOUNCEMENTS_TTL_MS - 1000)
        await subject.store.cards_for_page()
        assert len(transport.calls) == 1
        subject.advance(2000)
        await subject.store.refresh()
        assert len(transport.calls) == 2

    run(scenario())


FAILURES = [
    Answer(error="fetch failed"),
    reply("rate limited", status=429),
    reply("x" * (70 * 1024)),
    reply("<html>"),
    reply(json.dumps({"version": 2, "updatedAt": "2026-12-01T00:00:00Z", "cards": []})),
]


@pytest.mark.parametrize("failure", FAILURES, ids=["offline", "rate-limited", "too-large", "not-json", "wrong-version"])
def test_keeps_the_last_good_copy_says_nothing_to_the_page_and_retries_later(data_dir: Path, failure: Answer) -> None:
    cache = announcements_cache_path(data_dir)
    cache.parent.mkdir(parents=True)
    kept = {"version": 1, "updatedAt": "2026-11-20T00:00:00Z", "cards": [card("kept")]}
    cache.write_text(json.dumps({"fetchedAtMs": NOW - ANNOUNCEMENTS_TTL_MS * 2, "feed": kept}))
    subject = Subject(data_dir, FakeTransport([failure]))

    async def scenario() -> None:
        assert ids(await subject.store.cards_for_page()) == ["kept"], "the page is not kept waiting on a copy it has"
        await subject.store.refresh()
        assert ids(subject.store.cards()) == ["kept"]

    run(scenario())
    assert any("keeping the current copy" in line for line in subject.logs)


def test_backs_off_after_a_failure(data_dir: Path) -> None:
    transport = FakeTransport([Answer(error="offline")])
    subject = Subject(data_dir, transport)

    async def scenario() -> None:
        await subject.store.refresh()
        await subject.store.refresh()
        assert len(transport.calls) == 1, "backs off after a failure"
        subject.advance(ANNOUNCEMENTS_RETRY_MS + 1)
        await subject.store.refresh()
        assert len(transport.calls) == 2

    run(scenario())


def test_a_pages_first_ask_waits_a_moment_for_the_first_download_never_longer(data_dir: Path) -> None:
    subject = Subject(data_dir, FakeTransport([Answer(hang=True)]))
    started = time.monotonic()
    assert run(subject.store.cards_for_page(50)) == []
    assert time.monotonic() - started < 2


def test_an_older_copy_from_githubs_cache_cannot_bring_back_a_card_a_newer_one_removed(data_dir: Path) -> None:
    newer = Subject(data_dir, FakeTransport([reply(feed_json("2026-12-01T09:00:00Z", []))]))

    async def refresh() -> None:
        await newer.store.refresh()

    run(refresh())
    stale = Subject(data_dir, FakeTransport([reply(feed_json("2026-11-30T00:00:00Z", [card("pulled-back")]))]))
    assert run(stale.store.cards_for_page()) == []
    saved = json.loads(announcements_cache_path(data_dir).read_text())
    assert saved["feed"]["updatedAt"] == "2026-12-01T09:00:00Z"


def test_skips_a_card_it_cannot_read_and_one_whose_time_has_passed(data_dir: Path) -> None:
    cards = [
        card("good"),
        card("bad", primary={"label": "Go", "action": {"run": "x"}}),
        card("over", ends="2026-11-30T00:00:00Z"),
    ]
    subject = Subject(data_dir, FakeTransport([reply(feed_json("2026-12-01T09:00:00Z", cards))]))
    assert ids(run(subject.store.cards_for_page())) == ["good"]
    assert any(line.startswith("[announcements] skipping cards.1") for line in subject.logs)


def test_the_cache_is_its_own_file_beside_the_node_servers(data_dir: Path) -> None:
    """Python never writes the Node server's announcements.json, so the two runtimes never share a writer."""
    path = announcements_cache_path(data_dir)
    assert path.parent == data_dir / "providers" / "announcements"
    assert path.name == "announcements-py.json"
