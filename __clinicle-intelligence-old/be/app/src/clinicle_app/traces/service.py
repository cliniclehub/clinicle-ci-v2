"""The trace routes' answers: a port of be/ai/server/usage-trace/service.ts.

What the Node server keeps in memory is asked on its host socket, in the order its service reads it: the ledger rows
first, then the recorder's live turns (read once; the read also closes turns gone quiet), which threads the reader may
read, and the titles of the roots shown, asked only for the roots service.ts would title before any root it fails on.
"""

from __future__ import annotations

import threading
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, Protocol, cast

from ..core.jscompat import UNDEFINED, js_truthy
from ..core.jsvalues import JsTypeError, JsURIError, decode_uri_component, js_get, js_math_max, js_math_min
from ..core.threads import in_thread
from ..records.common import DAY_MS, DateRange, now_ms
from ..records.files import Row
from ..records.views import odd_thread_key
from .build import TurnNode, add_totals, empty_totals, link_turns, subtree, summarize_root, trace_turn
from .files import RowTimes, TraceLedger, days_between, read_spans

LINK_SLACK_MS: Final = 3 * DAY_MS
PAGE_MAX: Final = 100


class TraceHost(Protocol):
    async def trace_live(self, rid: str) -> tuple[list[dict[str, object]], dict[str, object]]: ...

    async def threads_shown(
        self, rid: str, threads: Sequence[str], odd: Sequence[object] = ()
    ) -> tuple[frozenset[str], dict[str, bool]]: ...

    async def trace_titles(self, rid: str, roots: Sequence[dict[str, object]]) -> tuple[list[str], str | None]: ...


class TitleError(Exception):
    """The server could not read a root's conversation for its title: its route fails with that error's message."""


def _title_ask(root: TurnNode) -> dict[str, object]:
    ask: dict[str, object] = {"startedAt": root.started_at}
    if root.thread_id is not UNDEFINED:
        ask["threadId"] = root.thread_id
    if root.turn_id is not UNDEFINED:
        ask["turnId"] = root.turn_id
    return ask


def _routine_title(root: TurnNode) -> object:
    """A routine root's title, or UNDEFINED for a root whose title comes from its conversation."""
    trigger = root.trigger
    if not js_truthy(trigger) or js_get(trigger, "kind") != "routine":
        return UNDEFINED
    label = js_get(trigger, "label")
    if label is not None and label is not UNDEFINED:
        return label
    routine_id = js_get(trigger, "routineId")
    return "" if routine_id is None or routine_id is UNDEFINED else routine_id


Wanted = Callable[[], Awaitable[None]]


async def _always_wanted() -> None:
    return None


def _shown_roots(
    roots: Sequence[TurnNode], visible: Callable[[object], bool], from_ms: float, to_ms: float
) -> list[TurnNode]:
    """The visible roots in the range, newest first, each limited to the turns in threads the reader may see."""

    def prune(node: TurnNode) -> None:
        node.children = [child for child in node.children if visible(child.thread_id)]
        for child in node.children:
            prune(child)

    found = [root for root in roots if from_ms <= root.started_at <= to_ms and visible(root.thread_id)]
    for root in found:
        prune(root)
    found.sort(key=lambda root: root.started_at, reverse=True)
    return found


@dataclass(frozen=True, slots=True)
class _Summarized:
    """Each root's summary (untitled) up to the first that fails, and where and how that one failed. service.ts titles
    each root of the page just before it summarizes it, so a root that fails stops the titling."""

    summaries: list[dict[str, object]]
    failed_at: int | None = None
    failure: Exception | None = None


def _summarized(found: Sequence[TurnNode], at: int) -> _Summarized:
    summaries: list[dict[str, object]] = []
    for index, root in enumerate(found):
        try:
            summaries.append(summarize_root(root, "", at))
        except (JsTypeError, JsURIError) as error:
            return _Summarized(summaries, index, error)
    return _Summarized(summaries)


def _listed(
    date_range: DateRange,
    summarized: Sequence[dict[str, object]],
    titles: Mapping[int, object],
    offset: int,
    limit: int,
) -> dict[str, object]:
    """The page, titled, and the totals of every root (`summarized` holds them all: none failed)."""
    totals = empty_totals()
    summaries: list[dict[str, object]] = []
    for index, summary in enumerate(summarized):
        in_page = index in titles
        if in_page:
            summary["title"] = titles[index]
        add_totals(totals, summary)
        if in_page:
            summaries.append(summary)
    body: dict[str, object] = {
        "from": date_range.from_iso,
        "to": date_range.to_iso,
        "totals": totals,
        "roots": summaries,
    }
    if offset + limit < len(summarized):
        body["next"] = offset + limit
    return body


@dataclass
class TraceService:
    """The list and one trace. What it reads and builds runs in worker threads; `wanted` is awaited after each question
    to the host, and raises to stop for a caller who is gone."""

    data_dir: Path
    host: TraceHost
    now: Callable[[], int] = now_ms
    ledger: TraceLedger = field(default_factory=TraceLedger)
    # The ledger's cache is one per process, as Node's is, and grows its month lists in place: one reader at a time.
    _reading: threading.Lock = field(default_factory=threading.Lock)

    def _rows(self, from_ms: float, to_ms: float) -> tuple[list[Row], list[RowTimes]]:
        with self._reading:
            return self.ledger.entries(self.data_dir, from_ms, to_ms)

    async def _visible(self, rid: str, nodes: Sequence[TurnNode], wanted: Wanted) -> Callable[[object], bool]:
        threads = [node.thread_id for node in nodes if isinstance(node.thread_id, str)]
        odd = [node.thread_id for node in nodes if not isinstance(node.thread_id, str)]
        shown, odd_shown = await self.host.threads_shown(rid, threads, odd)
        await wanted()

        def visible(thread_id: object) -> bool:
            if isinstance(thread_id, str):
                return thread_id in shown
            return odd_shown.get(odd_thread_key(thread_id), False)

        return visible

    async def _roots(self, rid: str, from_ms: float, to_ms: float, wanted: Wanted) -> list[TurnNode]:
        """Visible roots, newest first, each limited to the turns in threads the reader may see."""
        rows, times = await in_thread(self._rows, from_ms - LINK_SLACK_MS, to_ms + LINK_SLACK_MS)
        live, bots = await self.host.trace_live(rid)
        await wanted()

        def live_bot(thread_id: object) -> Mapping[str, object] | None:
            bot = bots.get(thread_id) if isinstance(thread_id, str) else None
            return cast(Mapping[str, object], bot) if isinstance(bot, dict) else None

        roots, nodes = await in_thread(link_turns, rows, live, live_bot, times)
        visible = await self._visible(rid, nodes, wanted)
        return await in_thread(_shown_roots, roots, visible, from_ms, to_ms)

    async def _titles(
        self, rid: str, roots: Sequence[TurnNode], wanted: Wanted
    ) -> tuple[list[object], int | None, str]:
        """The roots' titles in order; a routine's is its own. If the server could not read a conversation: the
        position of that root, its titles stopping there, and the error."""
        conversations = [root for root in roots if _routine_title(root) is UNDEFINED]
        answered, error = await self.host.trace_titles(rid, [_title_ask(root) for root in conversations])
        await wanted()
        asked = iter(answered)
        titles: list[object] = []
        for position, root in enumerate(roots):
            own = _routine_title(root)
            if own is not UNDEFINED:
                titles.append(own)
                continue
            title = next(asked, None)
            if title is None:
                return titles, position, error or ""
            titles.append(title)
        return titles, None, ""

    async def list(
        self, rid: str, date_range: DateRange, offset: int, limit: int, wanted: Wanted = _always_wanted
    ) -> dict[str, object]:
        found = await self._roots(rid, date_range.from_ms, date_range.to_ms, wanted)
        at = self.now()
        summarized = await in_thread(_summarized, found, at)
        failed_at, failure = summarized.failed_at, summarized.failure
        last = len(found) if failed_at is None else failed_at + 1
        page = [(index, root) for index, root in enumerate(found[:last]) if offset <= index < offset + limit]
        answered, unread, error = await self._titles(rid, [root for _, root in page], wanted)
        # A title is read just before its root is summarized: whichever fails first in that order fails the list.
        if unread is not None and (failed_at is None or page[unread][0] <= failed_at):
            raise TitleError(error)
        if failure is not None:
            raise failure
        titles = dict(zip((index for index, _ in page), answered, strict=True))
        return await in_thread(_listed, date_range, summarized.summaries, titles, offset, limit)

    def _located(self, found: Sequence[TurnNode], key: str, at: int) -> tuple[TurnNode | None, dict[str, list[Row]]]:
        """The root holding the turn `key`, and the spans its turns recorded."""
        root = next((candidate for candidate in found if any(node.key == key for node in subtree(candidate))), None)
        if root is None:
            return None, {}
        nodes = subtree(root)
        end = js_math_max(*(at if node.running else _ended(node) for node in nodes))
        turns = {node.key for node in nodes if js_truthy(node.turn_id) and node.live_spans is None}
        return root, read_spans(
            self.data_dir, days_between(js_math_min(*(node.started_at for node in nodes)), end), turns
        )

    async def detail(
        self, rid: str, trace_id: str, around: int | None, wanted: Wanted = _always_wanted
    ) -> dict[str, object] | None:
        """The tree of the root holding `trace_id` (a root's id or any turn's under one); `around` is when it ran."""
        at = self.now()
        center = at if around is None else around
        found = await self._roots(rid, center - LINK_SLACK_MS, min(at, center + DAY_MS), wanted)
        if trace_id.startswith("row~"):
            key = f"row:{decode_uri_component(trace_id[4:])}"
        else:
            key = ":".join(decode_uri_component(part) for part in trace_id.split("~"))
        root, spans = await in_thread(self._located, found, key, at)
        if root is None:
            return None
        answered, unread, error = await self._titles(rid, [root], wanted)
        if unread is not None:
            raise TitleError(error)
        title = cast(str, answered[0])
        return await in_thread(lambda: {"root": summarize_root(root, title, at), "turns": [trace_turn(root, spans)]})


def _ended(node: TurnNode) -> object:
    return node.started_at if node.ended_at is None or node.ended_at is UNDEFINED else node.ended_at
