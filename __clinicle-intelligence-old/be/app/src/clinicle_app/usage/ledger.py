"""Reading the usage ledger: the read side of be/ai/server/usage-ledger.ts.

`<data>/usage/<YYYY-MM>.jsonl` is append-only and only the Node server writes it. Its appends are queued; the server
flushes them before it forwards a usage request (groups.ts `usage`), as its own handler does before it reads.

The report reads a month's rows from what was parsed of the file while it is unchanged (core/filecache.py), kept as
each row's REPORT_FIELDS only, in tuples: a year of a busy ledger is about 84 MB on disk, and its rows as dicts would
take several times that.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, cast

from ..core.filecache import ParsedFiles, sweep_kept
from ..core.jscompat import (
    JsonSyntaxError,
    days_from_civil,
    has_long_digit_run,
    is_js_number,
    js_date_parse,
    js_json_loads,
    utf8_decode,
)
from ..core.shared import SharedStrings
from ..records.common import DAY_MS, DateRange, civil, month_key, utc_ms
from ..records.files import Row, read_rows

USAGE_DIR: Final = "usage"
LEDGER_KEPT_BYTES: Final = 96 * 2**20
# Every field the usage report reads of a ledger row: a row with only these gives the same report.
REPORT_FIELDS: Final = frozenset({
    "at", "botId", "botName", "model", "driverKind", "input", "output", "cachedInput", "costUsd", "costSource",
    "trigger", "section", "threadId",
})  # fmt: skip


def is_usage_row(value: object) -> bool:
    """usage-ledger.ts isUsageRow: the fields every report reads, and a trigger with a kind."""
    if not isinstance(value, dict):
        return False
    row = cast(Row, value)
    if not all(isinstance(row.get(name), str) for name in ("at", "botId", "model")):
        return False
    if not all(is_js_number(row.get(name)) for name in ("input", "output")):
        return False
    trigger = row.get("trigger")
    return isinstance(trigger, dict) and isinstance(cast(Row, trigger).get("kind"), str)


@dataclass(frozen=True, slots=True)
class LedgerMonth:
    """A month file's rows, each as its REPORT_FIELDS (`keys`, in the row's order) and their `values`, and
    `Date.parse` of each row's `at`."""

    keys: Sequence[tuple[str, ...]]
    values: Sequence[tuple[object, ...]]
    at_ms: Sequence[float]


def parse_month(data: bytes, shared: SharedStrings) -> LedgerMonth:
    """A ledger file as readUsage reads it (`split("\\n")`, each line JSON.parse'd, isUsageRow kept)."""
    short = not has_long_digit_run(data)
    keys: list[tuple[str, ...]] = []
    values: list[tuple[object, ...]] = []
    at_ms: list[float] = []
    shapes: dict[tuple[str, ...], tuple[str, ...]] = {}
    for line in utf8_decode(data, strip_bom=False).split("\n"):
        if not line:
            continue
        try:
            value = js_json_loads(line, short_integers=short)
        except JsonSyntaxError:
            continue
        if not is_usage_row(value):
            continue
        row = cast(Row, value)
        fields = tuple(shared.text(key) for key in row if key in REPORT_FIELDS)
        keys.append(shapes.setdefault(fields, fields))
        values.append(tuple(shared.row(row[key], 1) if key != "at" else row[key] for key in fields))
        at_ms.append(js_date_parse(cast(str, row["at"])))
    return LedgerMonth(keys, values, at_ms)


LEDGER_FILES: Final = ParsedFiles(lambda data: parse_month(data, SharedStrings()), LEDGER_KEPT_BYTES)
_NO_MONTH: Final = LedgerMonth((), (), ())


def months_between(from_ms: int, to_ms: int) -> list[str]:
    """The month files a range spans: from the first of `from`'s UTC month while that is no later than `to`."""
    year, month_index, _ = civil(from_ms)
    cursor = utc_ms(year, month_index, 1, 0, 0, 0, 0)  # Date.UTC, whose years 0 to 99 mean 1900 to 1999
    keys: list[str] = []
    while cursor <= to_ms:
        keys.append(month_key(cursor))
        year, month_index, _ = civil(cursor)
        year, month_index = (year + 1, 0) if month_index == 11 else (year, month_index + 1)  # setUTCMonth(+1)
        cursor = days_from_civil(year, month_index + 1, 1) * DAY_MS
    return keys


def read_usage(data_dir: Path, date_range: DateRange) -> list[Row]:
    """usage-ledger.ts readUsage: each month file's rows whose time falls in the range, in file order."""
    rows: list[Row] = []
    for key in months_between(date_range.from_ms, date_range.to_ms):
        for row in read_rows(data_dir / USAGE_DIR / f"{key}.jsonl", is_usage_row):
            at = js_date_parse(cast(str, row["at"]))
            if date_range.from_ms <= at <= date_range.to_ms:
                rows.append(row)
    return rows


def read_report_rows(data_dir: Path, date_range: DateRange) -> list[Row]:
    """read_usage, each row with its REPORT_FIELDS only (new dicts, the caller's own)."""
    sweep_kept()
    rows: list[Row] = []
    low, high = date_range.from_ms, date_range.to_ms
    for key in months_between(low, high):
        try:
            month = LEDGER_FILES.read(data_dir / USAGE_DIR / f"{key}.jsonl")
        except OSError:
            month = _NO_MONTH
        rows.extend(
            dict(zip(fields, values, strict=True))
            for fields, values, at in zip(month.keys, month.values, month.at_ms, strict=True)
            if low <= at <= high
        )
    return rows
