"""Reading the decision log and the admin activity log: ports of be/ai/server/decision-log.ts and admin-activity.ts.

Both are append-only NDJSON files, one per UTC month, that only the Node server writes. This app reads them as they
are on disk, as the Node server's own reads do (neither waits for its pending appends). A file's rows are parsed once
and kept while it is unchanged (core/filecache.py): the rows a reader gets are shared, and never changed.
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final, cast

from ..core.filecache import ParsedFiles, sweep_kept
from ..core.jscompat import JsonSyntaxError, has_long_digit_run, js_date_parse, js_json_loads, utf8_decode
from ..core.shared import SharedStrings
from .common import DateRange, month_key

Row = dict[str, object]

_MONTH_FILE: Final = re.compile(r"^([0-9]{4})-([0-9]{2})\.ndjson\Z")
DECISIONS_DIR: Final = "decisions"
LEGACY_DECISIONS: Final = "decisions.ndjson"
ADMIN_DIR: Final = "admin-activity"
# What the kept files may add up to on disk: a busy year of decisions is about 36 MiB.
DECISIONS_KEPT_BYTES: Final = 48 * 2**20
ADMIN_KEPT_BYTES: Final = 8 * 2**20


@dataclass(frozen=True, slots=True)
class FileRows:
    """The rows a file holds, in order, and `Date.parse` of each row's `at`."""

    rows: Sequence[Row]
    at_ms: Sequence[float]


NO_ROWS: Final = FileRows((), ())


def parse_rows(data: bytes, keep: Callable[[object], bool], shared: SharedStrings | None = None) -> FileRows:
    """The rows of an NDJSON file that `keep` accepts, read as `readFileSync(path, "utf8").split("\\n")` and
    `JSON.parse` read them: an empty or unparseable line is skipped. `keep` accepts only rows whose `at` is a string.
    With `shared` (one for this parse only), each row is kept as its shared copy."""
    short = not has_long_digit_run(data)
    rows: list[Row] = []
    for line in utf8_decode(data, strip_bom=False).split("\n"):
        if not line:
            continue
        try:
            value = js_json_loads(line, short_integers=short)
        except JsonSyntaxError:
            continue
        if keep(value):
            rows.append(cast(Row, value if shared is None else shared.row(value)))
    return FileRows(rows, [js_date_parse(cast(str, row["at"])) for row in rows])


def file_rows(files: ParsedFiles[FileRows], path: Path) -> FileRows:
    """A file's rows; a file that cannot be read has none."""
    try:
        return files.read(path)
    except OSError:
        return NO_ROWS


def read_rows(path: Path, keep: Callable[[object], bool]) -> list[Row]:
    """`parse_rows` of a file read now, none for a file that cannot be read."""
    try:
        data = path.read_bytes()
    except OSError:
        return []
    return list(parse_rows(data, keep).rows)


def is_decision_row(value: object) -> bool:
    if not isinstance(value, dict):
        return False
    row = cast(Row, value)
    return all(isinstance(row.get(name), str) for name in ("at", "threadId", "decision", "source"))


def is_admin_row(value: object) -> bool:
    if not isinstance(value, dict):
        return False
    row = cast(Row, value)
    return all(isinstance(row.get(name), str) for name in ("at", "category", "action")) and isinstance(
        row.get("actor"), dict
    )


DECISION_FILES: Final = ParsedFiles(
    lambda data: parse_rows(data, is_decision_row, SharedStrings()), DECISIONS_KEPT_BYTES
)
ADMIN_FILES: Final = ParsedFiles(lambda data: parse_rows(data, is_admin_row, SharedStrings()), ADMIN_KEPT_BYTES)


def _month_files(folder: Path) -> list[str] | None:
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    return sorted((name for name in names if _MONTH_FILE.search(name)), key=lambda name: name.encode("utf-16-be"))


def _decision_sources(data_dir: Path) -> list[Path]:
    months = _month_files(data_dir / DECISIONS_DIR) or []
    return [
        data_dir / f"{LEGACY_DECISIONS}.1",
        data_dir / LEGACY_DECISIONS,
        *(data_dir / DECISIONS_DIR / name for name in months),
    ]


def read_decisions(data_dir: Path, limit: int) -> list[Row]:
    """The last `limit` decisions, oldest first, reading only as many files back as it takes."""
    sweep_kept()
    files = _decision_sources(data_dir)
    chunks: list[list[Row]] = []
    count = 0
    for path in reversed(files):
        if count >= limit:
            break
        rows = file_rows(DECISION_FILES, path).rows
        chunks.insert(0, list(rows))
        count += len(rows)
    flat = [row for chunk in chunks for row in chunk]
    return flat[-limit:] if limit < len(flat) else flat


def _in_range(found: FileRows, date_range: DateRange) -> list[Row]:
    low, high = date_range.from_ms, date_range.to_ms
    return [row for row, at in zip(found.rows, found.at_ms, strict=True) if low <= at <= high]


def read_decision_range(data_dir: Path, date_range: DateRange) -> list[Row]:
    sweep_kept()
    first, last = month_key(date_range.from_ms), month_key(date_range.to_ms)
    rows: list[Row] = []
    for path in _decision_sources(data_dir):
        month = _MONTH_FILE.search(path.name)
        if month and (f"{month[1]}-{month[2]}" < first or f"{month[1]}-{month[2]}" > last):
            continue
        rows.extend(_in_range(file_rows(DECISION_FILES, path), date_range))
    return rows


def read_admin_activity_range(data_dir: Path, date_range: DateRange) -> list[Row]:
    sweep_kept()
    months = _month_files(data_dir / ADMIN_DIR)
    if months is None:
        return []
    first, last = month_key(date_range.from_ms), month_key(date_range.to_ms)
    rows: list[Row] = []
    for name in months:
        month = name.removesuffix(".ndjson")
        if month < first or month > last:
            continue
        rows.extend(_in_range(file_rows(ADMIN_FILES, data_dir / ADMIN_DIR / name), date_range))
    return rows
