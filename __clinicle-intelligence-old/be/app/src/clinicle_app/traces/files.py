"""The files a trace reads: the usage ledger as be/ai/server/usage-trace/ledger.ts reads it (streamed by lines, cached
per month file, a later read parsing only what was appended), and the span lines beside it as usage-trace/spans.ts
reads them. Only the Node server writes either.

Both read lines as Node's readline splits them (`\\n`, `\\r\\n`, and a lone `\\r`) from a UTF-8 stream that keeps a
leading BOM. The ledger cache keeps ledger.ts's byte arithmetic exactly, its quirks included: a line counts one byte
for its ending, so a CRLF file is re-read from a little earlier each time it grows.
"""

from __future__ import annotations

import math
import os
import re
import threading
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final, cast

from ..core.filecache import register, sweep_kept
from ..core.jscompat import (
    UNDEFINED,
    JsonSyntaxError,
    has_long_digit_run,
    iso_ms,
    js_date_parse,
    js_json_loads,
    js_to_string,
    js_truthy,
    utf8_decode,
)
from ..core.shared import SharedStrings
from ..records.files import Row
from ..usage.ledger import USAGE_DIR, is_usage_row, months_between

DAY_MS: Final = 24 * 60 * 60_000
MAX_CACHED_MONTHS: Final = 24
SPANS_DIR: Final = ("usage", "spans")
_LINE_END: Final = re.compile(r"\r?\n|\r(?!\n)|\u2028|\u2029")
_SPAN_KEY: Final = re.compile(r'"threadId":"([^"]*)","turnId":"([^"]*)"')


class NodeReadError(OSError):
    """A read the Node server's stream would fail, with its message: the route then fails as Node's does (500)."""


def _read_from(path: str, start: int) -> bytes:
    if os.path.isdir(path):
        raise NodeReadError("EISDIR: illegal operation on a directory, read")
    with open(path, "rb") as file:
        file.seek(start)
        return file.read()


def readline_lines(text: str) -> list[str]:
    """The lines Node 24's readline gives for a whole stream: split at \\n, \\r\\n, a lone \\r, U+2028 and U+2029,
    and no line after a final line ending."""
    parts = _LINE_END.split(text)
    if parts and parts[-1] == "":
        parts.pop()
    return parts


RowTimes = tuple[float, float | None, float | None]


def parse_time(value: object) -> float | None:
    """`value ? Date.parse(value) : NaN`, finite or None."""
    if not js_truthy(value):
        return None
    parsed = js_date_parse(js_to_string(value))
    return parsed if math.isfinite(parsed) else None


def row_times(row: Row) -> RowTimes:
    """A ledger row's `Date.parse(at)`, and its startedAt and endedAt as parse_time reads them."""
    return (
        js_date_parse(cast(str, row["at"])),
        parse_time(row.get("startedAt", UNDEFINED)),
        parse_time(row.get("endedAt", UNDEFINED)),
    )


@dataclass
class _Month:
    size: int
    rows: list[Row]
    times: list[RowTimes]
    shared: SharedStrings = field(default_factory=SharedStrings)


class TraceLedger:
    """ledger.ts's cache, one per process as Node's is: a month file's rows, kept by the size read so far (each as
    its shared copy, core/shared.py, never changed), with their times. A month's lists grow in place, so reads, and
    sweeps from other reports' threads, take turns.

    A month whose file is gone, or is now shorter than what was read of it (rows removed), is forgotten at the next
    report of any kind: its next read starts from the beginning. A rewrite that leaves the file as long or longer
    cannot be told from appends by its size, which is all ledger.ts keeps: its rows stay, as Node's do."""

    def __init__(self) -> None:
        self._cache: dict[str, _Month] = {}
        self._lock = threading.Lock()
        register(self)

    def forget_stale(self) -> None:
        """The sweep of another report (core/filecache.py). A read in progress is not waited for: it swept as it
        began, and another report must not wait on its parse."""
        if self._lock.acquire(blocking=False):
            try:
                self._forget_stale()
            finally:
                self._lock.release()

    def _forget_stale(self) -> None:
        for path, month in list(self._cache.items()):
            try:
                shorter = os.stat(path).st_size < month.size
            except OSError:
                shorter = True
            if shorter:
                del self._cache[path]

    def _read(self, path: str, start: int, month: _Month) -> int:
        """Reads the file from `start` into `month`, which gets every row and its times or, if this raises, none."""
        data = _read_from(path, start)
        short = not has_long_digit_run(data)
        rows: list[Row] = []
        times: list[RowTimes] = []
        consumed = start
        unparsed = 0  # a line that does not parse counts only once another follows it: it may be mid-append
        for line in readline_lines(utf8_decode(data, strip_bom=False)):
            consumed += unparsed
            unparsed = 0
            size = len(line.encode("utf-8", "surrogatepass")) + 1
            if not line:
                consumed += size
                continue
            try:
                value = js_json_loads(line, short_integers=short)
            except JsonSyntaxError:
                unparsed = size
                continue
            if is_usage_row(value):
                row = cast(Row, month.shared.row(value))
                times.append(row_times(row))
                rows.append(row)
            consumed += size
        month.rows.extend(rows)
        month.times.extend(times)
        return min(consumed, start + len(data))

    def _month(self, path: str) -> _Month:
        try:
            size = os.stat(path).st_size
        except OSError:
            self._cache.pop(path, None)
            return _Month(0, [], [])
        cached = self._cache.get(path)
        if cached is not None and cached.size == size:
            return cached
        grown = cached is not None and cached.size < size
        month = cached if grown and cached is not None else _Month(0, [], [])
        month.size = self._read(path, month.size, month)
        self._cache.pop(path, None)
        self._cache[path] = month
        if len(self._cache) > MAX_CACHED_MONTHS:
            del self._cache[next(iter(self._cache))]
        return month

    def entries(self, data_dir: Path, from_ms: float, to_ms: float) -> tuple[list[Row], list[RowTimes]]:
        """Ledger rows booked between `from_ms` and `to_ms`, oldest first (ledger.ts ledgerRows), and their times."""
        rows: list[Row] = []
        times: list[RowTimes] = []
        sweep_kept()
        with self._lock:
            # Again, now that this read has its turn: the sweep above passes by a ledger another read holds.
            self._forget_stale()
            if not (math.isfinite(from_ms) and math.isfinite(to_ms)):
                return rows, times
            for key in months_between(int(from_ms), int(to_ms)):
                month = self._month(str(data_dir / USAGE_DIR / f"{key}.jsonl"))
                for row, at in zip(month.rows, month.times, strict=True):
                    if from_ms <= at[0] <= to_ms:
                        rows.append(row)
                        times.append(at)
        return rows, times

    def rows(self, data_dir: Path, from_ms: float, to_ms: float) -> list[Row]:
        """Ledger rows booked between `from_ms` and `to_ms`, oldest first (ledger.ts ledgerRows)."""
        return self.entries(data_dir, from_ms, to_ms)[0]


def span_day(at: float) -> str:
    return iso_ms(int(at))[:10]


def days_between(from_ms: float, to_ms: float) -> list[str]:
    """Every UTC day from `from_ms` to `to_ms`, inclusive (spans.ts daysBetween)."""
    days: list[str] = []
    if math.isnan(from_ms) or math.isinf(from_ms):
        return days
    day = math.floor(from_ms / DAY_MS) * DAY_MS
    while day <= to_ms:
        days.append(span_day(day))
        day += DAY_MS
    return days


def is_span(value: object) -> bool:
    if not isinstance(value, dict):
        return False
    span = cast(Row, value)
    started = span.get("startedAt")
    return (
        span.get("kind") in ("step", "tool")
        and all(isinstance(span.get(name), str) for name in ("id", "threadId", "turnId"))
        and isinstance(started, int | float)
        and not isinstance(started, bool)
        and math.isfinite(started)
    )


def read_spans(data_dir: Path, days: Iterable[str], turns: frozenset[str] | set[str]) -> dict[str, list[Row]]:
    """The spans of `turns` (`threadId:turnId`) in the given days' files, the last line per span id winning."""
    latest: dict[str, Row] = {}
    folder = data_dir.joinpath(*SPANS_DIR)
    for day in dict.fromkeys(days):
        path = str(folder / f"{day}.jsonl")
        try:
            data = _read_from(path, 0)
        except NodeReadError:
            raise
        except OSError:
            continue
        for line in readline_lines(utf8_decode(data, strip_bom=False)):
            if not line:
                continue
            key = _SPAN_KEY.search(line)
            if key and f"{key[1]}:{key[2]}" not in turns:
                continue
            try:
                value = js_json_loads(line)
            except JsonSyntaxError:
                continue
            if not is_span(value):
                continue
            span = cast(Row, value)
            if f"{span['threadId']}:{span['turnId']}" not in turns:
                continue
            latest.pop(cast(str, span["id"]), None)
            latest[cast(str, span["id"])] = span
    by_turn: dict[str, list[Row]] = {}
    for span in latest.values():
        by_turn.setdefault(f"{span['threadId']}:{span['turnId']}", []).append(span)
    return by_turn
