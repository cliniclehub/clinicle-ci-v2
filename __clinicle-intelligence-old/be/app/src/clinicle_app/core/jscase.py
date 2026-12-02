"""`String.prototype.toLowerCase` and `toUpperCase` as Node runs them, from Node's own tables (core/jscasetable*.py,
written by tests/fixtures/gen-jscase.mjs, one for each Unicode version; core/nodetables.py picks it).

Python's `str.lower` and `str.upper` do the same thing on Unicode 15.1, so about 75 letters encoded since (U+019B,
U+A7CB, the Garay and Kirat Rai scripts) change case only in Node: these never use Python's tables. Both runtimes map
one character at a time without context, except a capital sigma, which lowercases to the final form when a cased
letter comes before it and none after it (skipping case-ignorable characters either way, which win over cased for
the characters that are both); Node's own run over every neighbour agrees (tests/crosslang/test_jscase.py). A lone
surrogate is left as it is.
"""

from __future__ import annotations

import bisect
from typing import Final

from .nodetables import jscasetable

_SIGMA: Final = "\u03a3"


def _mapping(table: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for entry in table.split():
        source, target = entry.split(":")
        out[chr(int(source, 16))] = "".join(chr(int(code, 16)) for code in target.split("+"))
    return out


def _ranges(table: str) -> tuple[list[int], list[int]]:
    starts: list[int] = []
    ends: list[int] = []
    for entry in table.split():
        first, _, last = entry.partition("-")
        starts.append(int(first, 16))
        ends.append(int(last or first, 16))
    return starts, ends


_LOWER: Final = _mapping(jscasetable.LOWER)
_UPPER: Final = _mapping(jscasetable.UPPER)
_CASED: Final = _ranges(jscasetable.CASED)
_CASE_IGNORABLE: Final = _ranges(jscasetable.CASE_IGNORABLE)


def _within(char: str, ranges: tuple[list[int], list[int]]) -> bool:
    code = ord(char)
    starts, ends = ranges
    index = bisect.bisect_right(starts, code) - 1
    return index >= 0 and code <= ends[index]


def _cased_beside(text: str, index: int, step: int) -> bool:
    """Whether the first character from `index` on, going `step`, that is not case-ignorable is cased."""
    while 0 <= index < len(text):
        char = text[index]
        if not _within(char, _CASE_IGNORABLE):
            return _within(char, _CASED)
        index += step
    return False


def _final_sigma(text: str, index: int) -> bool:
    return _cased_beside(text, index - 1, -1) and not _cased_beside(text, index + 1, 1)


def to_lower(text: str) -> str:
    """`text.toLowerCase()`."""
    if text.isascii():
        return text.lower()  # A to Z only, in both runtimes
    out: list[str] = []
    for index, char in enumerate(text):
        if char == _SIGMA:
            out.append("\u03c2" if _final_sigma(text, index) else "\u03c3")
        else:
            out.append(_LOWER.get(char, char))
    return "".join(out)


def to_upper(text: str) -> str:
    """`text.toUpperCase()`."""
    if text.isascii():
        return text.upper()  # a to z only, in both runtimes
    return "".join(_UPPER.get(char, char) for char in text)
