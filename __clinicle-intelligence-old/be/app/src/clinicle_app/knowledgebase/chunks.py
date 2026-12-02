"""A Knowledge Base file cut into passages: a port of `chunk` and what it calls in be/ai/server/knowledge-base/store.ts,
and of the running headers and footers and `pagePassages` in be/ai/server/knowledge-base/pdf.ts.

Every length compared is JavaScript's `.length`, in UTF-16 code units, kept as a count beside each piece rather than
recounted, since a file can hold 2 M characters. A run of text without whitespace longer than a passage is cut every
`max` code points, as the TS `[\\s\\S]{1,max}` under the u flag cuts it: 1,200 characters outside the BMP give a
passage of 2,200 code units and one of 200.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Collection, Sequence
from typing import Final

from ..core.jscompat import js_lower, js_trim
from ..core.jsregex import js_regex
from .privacy import searchable_text
from .tables import csv_fields, csv_records, is_table_start, table_cells

PASSAGE_CHARS: Final = 1100
# The longest table header repeated in each of the table's passages.
TABLE_HEADER_MAX: Final = 4 * PASSAGE_CHARS
BOUNDARIES: Final = (
    js_regex(r"\n\n+", "gu"),
    js_regex("(?<=[.!?\u061f\u3002\u061b])\\s+", "gu"),
    js_regex(r"\n", "gu"),
    js_regex(r"\s+", "gu"),
)
_LINE_BREAK: Final = js_regex(r"\r\n?", "gu")
_WHITESPACE: Final = js_regex(r"\s+", "gu")
_BLANK_LINES: Final = js_regex(r"\n{3,}", "gu")
_TABLE_ROW: Final = js_regex(r"^\|.*\|$", "u")
_SEARCHABLE: Final = js_regex(r"[\p{L}\p{N}]", "u")

# A running header or footer is a line of at least this many characters ("PAGE 2 OF 7" is shorter, and stays), on at
# least this many pages, and on at least this share of the pages that have text.
RUNNING_LINE_MIN: Final = 12
RUNNING_PAGES_MIN: Final = 3
RUNNING_SHARE_MIN: Final = 0.6
_DIGITS: Final = js_regex(r"\p{Nd}+", "gu")

_SURROGATE: Final = re.compile("[\ud800-\udfff]")

# A segment: its text, the joiner before it ("", " ", "\n" or "\n\n") and its `.length`.
_Segment = tuple[str, str, int]


def _as_js_string(text: str) -> str:
    """The text as JavaScript holds it: a high surrogate then a low one, two code points in Python, become the one
    character the u-flag regexes and the code-point cut see. JSON read in Python never splits a pair; a literal can."""
    if not _SURROGATE.search(text):
        return text
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def _length(text: str) -> int:
    """`text.length`, as core.jscompat.js_len counts it (a lone surrogate is one unit), counted in C."""
    return len(text) if text.isascii() else len(text.encode("utf-16-le", "surrogatepass")) >> 1


def node_extname(path: str) -> str:
    """Node's POSIX `path.extname`: from the last dot of the last part, trailing slashes ignored; '' for a part that
    starts with its only dot (`.csv`) or is `..`."""
    start_dot = -1
    start_part = 0
    end = -1
    matched_slash = True
    pre_dot_state = 0  # 0: no character seen before the dot, 1: only dots, -1: something else
    for index in range(len(path) - 1, -1, -1):
        char = path[index]
        if char == "/":
            if not matched_slash:
                start_part = index + 1
                break
            continue
        if end == -1:
            matched_slash = False
            end = index + 1
        if char == ".":
            if start_dot == -1:
                start_dot = index
            elif pre_dot_state != 1:
                pre_dot_state = 1
        elif start_dot != -1:
            pre_dot_state = -1
    if (
        start_dot == -1
        or end == -1
        or pre_dot_state == 0
        or (pre_dot_state == 1 and start_dot == end - 1 and start_dot == start_part + 1)
    ):
        return ""
    return path[start_dot:end]


def _segments(text: str, size: int, limit: int, joiner: str = "", level: int = 0) -> list[_Segment]:
    """`segments(text, limit, joiner, level)`, `size` being `text.length`."""
    if size <= limit:
        return [(text, joiner, size)]
    if level >= len(BOUNDARIES):
        # `text.match(/[\s\S]{1,limit}/gu)`: `limit` code points at a time.
        pieces = [text[start : start + limit] for start in range(0, len(text), limit)]
        return [(piece, joiner if index == 0 else "", _length(piece)) for index, piece in enumerate(pieces)]
    parts: list[_Segment] = []
    start = 0
    before = joiner
    for match in BOUNDARIES[level].finditer(text):
        part = text[start : match.start()]
        if part:
            parts.extend(_segments(part, _length(part), limit, before, level + 1))
        gap = match.group(0)
        before = "\n\n" if "\n\n" in gap else "\n" if "\n" in gap else " "
        start = match.end()
    part = text[start:]
    if part:
        parts.extend(_segments(part, _length(part), limit, before, level + 1))
    return parts


def _pack(units: list[_Segment], limit: int) -> list[str]:
    passages: list[str] = []
    current: list[str] = []
    size = 0  # current.length; current is "" exactly when it is 0
    for text, joiner, text_size in units:
        # The TS measures the joiner as it is ("" for the second cut of a long word) but joins with " " in its place.
        if size and size + len(joiner) + text_size > limit:
            passages.append("".join(current))
            current, size = [], 0
        if size:
            separator = joiner or " "
            current += (separator, text)
            size += len(separator) + text_size
        else:
            current, size = [text], text_size
    if size:
        passages.append("".join(current))
    return passages


def _balanced_pack(units: list[_Segment], limit: int) -> list[str]:
    """Like _pack, but text longer than one passage is cut into as few passages as _pack makes, of near-equal length,
    each cut at the unit boundary nearest its share."""
    remaining = 0
    for index, (_, joiner, text_size) in enumerate(units):
        remaining = remaining + (len(joiner or " ") if index else 0) + text_size
    passages: list[str] = []
    current: list[str] = []
    size = 0
    for text, joiner, text_size in units:
        if size:
            separator_size = len(joiner or " ")
            following = size + separator_size + text_size
            # Float division and comparison, as in JavaScript; remaining is never 0 while current holds text.
            target = remaining / math.ceil(remaining / limit)
            if following > limit or abs(size - target) <= abs(following - target):
                passages.append("".join(current))
                remaining -= size + separator_size
                current, size = [text], text_size
                continue
        if size:
            separator = joiner or " "
            current += (separator, text)
            size += len(separator) + text_size
        else:
            current, size = [text], text_size
    if size:
        passages.append("".join(current))
    return passages


def _normalized_lines(text: str) -> str:
    lines = _LINE_BREAK.sub("\n", text).split("\n")
    joined = "\n".join(js_trim(_WHITESPACE.sub(" ", line)) for line in lines)
    return js_trim(_BLANK_LINES.sub("\n\n", joined))


def _with_repeated_header(header: str, rows: list[str], names: Callable[[], list[str]]) -> list[str]:
    """A table's rows in passages, each under its header. A header too long to repeat, or with a column name longer
    than half a passage, leaves the table out (store.ts withRepeatedHeader says why)."""
    size_of_header = _length(header)
    if size_of_header > TABLE_HEADER_MAX or any(_length(name) > PASSAGE_CHARS // 2 for name in names()):
        return []
    budget = max(PASSAGE_CHARS - size_of_header - 1, PASSAGE_CHARS // 2)
    units: list[_Segment] = []
    for row in rows:
        for index, (text, joiner, size) in enumerate(_segments(row, _length(row), budget, "\n", 1)):
            units.append((text, joiner if index else "\n", size))
    return [f"{header}\n{body}" for body in _pack(units, budget)]


def _chunk_csv(text: str) -> list[str] | None:
    records = csv_records(text)
    if len(records) < 2:
        return None
    return _with_repeated_header(records[0], records[1:], lambda: csv_fields(records[0]))


def _chunk_text(text: str, balanced: bool) -> list[str]:
    lines = _normalized_lines(text).split("\n")
    passages: list[str] = []
    prose: list[str] = []
    pack: Callable[[list[_Segment], int], list[str]] = _balanced_pack if balanced else _pack

    def flush_prose() -> None:
        block = js_trim("\n".join(prose))
        if block:
            passages.extend(pack(_segments(block, _length(block), PASSAGE_CHARS), PASSAGE_CHARS))
        prose.clear()

    index = 0
    while index < len(lines):
        if not is_table_start(lines, index):
            prose.append(lines[index])
            index += 1
            continue
        flush_prose()
        header = f"{lines[index]}\n{lines[index + 1]}"
        rows: list[str] = []
        index += 2
        # The TS steps back one and its loop steps on one: the line that ended the table is read next.
        while index < len(lines) and _TABLE_ROW.search(lines[index]):
            rows.append(lines[index])
            index += 1
        if rows:
            names = header.split("\n")[0]
            passages.extend(_with_repeated_header(header, rows, lambda names=names: table_cells(names)))
        else:
            passages.append(header)
    flush_prose()
    return passages


def chunk(name: str, text: str, *, balanced: bool = False) -> list[str]:
    """The passages of a file: a CSV's records under its header, other text by paragraph, sentence, line and word, and
    Markdown tables under their header. A passage with no letter or digit once de-identified is left out.

    `balanced`: prose longer than a passage is cut into passages of near-equal length, for a PDF page."""
    text = _as_js_string(text)
    passages = _chunk_csv(text) if js_lower(node_extname(name)) == ".csv" else None
    if passages is None:
        passages = _chunk_text(text, balanced)
    return [passage for passage in passages if _SEARCHABLE.search(searchable_text(passage))]


def _running_key(line: str) -> str:
    """A line as it repeats from page to page: a page number or date in it may change."""
    return _DIGITS.sub("#", js_trim(_WHITESPACE.sub(" ", line)))


def running_lines(texts: Sequence[str]) -> list[str]:
    """The running headers and footers of a PDF's pages, as _running_key gives them, in the order Node's Set holds
    them (each key's first page)."""
    counts: dict[str, int] = {}
    pages = [page for page in map(_as_js_string, texts) if _SEARCHABLE.search(page)]
    for text in pages:
        for key in dict.fromkeys(_running_key(line) for line in text.split("\n")):
            if _length(key) >= RUNNING_LINE_MIN and not key.startswith("|"):
                counts[key] = counts.get(key, 0) + 1
    # The float product, as in JavaScript; for up to 2,000,000 pages its ceiling is that of the exact 3n/5 (5 * 0.6 is
    # 3.0, so 3 of 5 pages are enough).
    needed = max(RUNNING_PAGES_MIN, math.ceil(len(pages) * RUNNING_SHARE_MIN))
    return [key for key, count in counts.items() if count >= needed]


def without_running_lines(text: str, running: Collection[str]) -> str:
    text = _as_js_string(text)
    if len(running) == 0:
        return text
    keys = set(running)
    return "\n".join(line for line in text.split("\n") if _running_key(line) not in keys)


def page_passages(name: str, texts: Sequence[str]) -> tuple[list[str], list[int]]:
    """Each page cut into passages on its own, its running lines left out: (passages, the 1-based page of each)."""
    passages: list[str] = []
    pages: list[int] = []
    running = running_lines(texts)
    for index, text in enumerate(texts):
        for passage in chunk(name, without_running_lines(text, running), balanced=True):
            passages.append(passage)
            pages.append(index + 1)
    return passages, pages
