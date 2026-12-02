"""`String.prototype.normalize("NFD")` and `normalize("NFC")` as Node runs them, from Node's own tables
(core/jsnormaltable*.py, written by tests/fixtures/gen-jsnormal.mjs, one for each Unicode version; core/nodetables.py
picks it).

Python's `unicodedata.normalize` does the same on Unicode 15.1, so characters that decompose since (about 20) normalise
only in Node. NFD replaces each character by its full decomposition, then sorts each run of combining characters by
class, keeping equal classes in order; NFC composes that again, each character with the last starter before it unless
a character between has class 0 or one at least its own. A combining class is held as its place among the classes
(COMBINING's order), which orders them as the classes do. A lone surrogate is left as it is.

A text holding none of the characters Node's tables give other data than Python's (`_DRIFT`: those Python has not
assigned, and any whose decomposition, class or pairing differs) is normalised by `unicodedata`, in C: Unicode never
changes how an assigned character normalises, and the rest are left alone by both. Node's own run over every code
point and seeded texts agrees either way (tests/crosslang/test_jsnormal.py).
"""

from __future__ import annotations

import re
import unicodedata
from typing import Final

from .nodetables import jsnormaltable

_HANGUL_FIRST: Final = 0xAC00
_LEADS: Final = 0x1100
_VOWELS: Final = 0x1161
_TRAILS: Final = 0x11A7
_LEAD_COUNT: Final = 19
_VOWEL_COUNT: Final = 21
_TRAIL_COUNT: Final = 28
_SYLLABLES: Final = _LEAD_COUNT * _VOWEL_COUNT * _TRAIL_COUNT
_PER_LEAD: Final = _VOWEL_COUNT * _TRAIL_COUNT


def _chars(codes: str) -> str:
    return "".join(chr(int(code, 16)) for code in codes.split("+"))


def _code_ranges(ranges: str) -> list[int]:
    out: list[int] = []
    for entry in ranges.split():
        first, _, last = entry.partition("-")
        out.extend(range(int(first, 16), int(last or first, 16) + 1))
    return out


def _decompositions() -> dict[str, str]:
    table: dict[str, str] = {}
    for entry in jsnormaltable.DECOMPOSE.split():
        source, target = entry.split(":")
        table[chr(int(source, 16))] = _chars(target)
    for index in range(_SYLLABLES):
        lead, vowel, trail = (
            _LEADS + index // _PER_LEAD,
            _VOWELS + index % _PER_LEAD // _TRAIL_COUNT,
            index % _TRAIL_COUNT,
        )
        table[chr(_HANGUL_FIRST + index)] = chr(lead) + chr(vowel) + (chr(_TRAILS + trail) if trail else "")
    return table


_DECOMPOSE: Final = _decompositions()
_CLASS: Final = {
    chr(code): place for place, ranges in enumerate(jsnormaltable.COMBINING, 1) for code in _code_ranges(ranges)
}
_COMPOSE: Final = {
    _chars(pair): chr(int(composite, 16))
    for pair, composite in (entry.split(":") for entry in jsnormaltable.COMPOSE.split())
}
_SECONDS: Final = frozenset(pair[1] for pair in _COMPOSE) | frozenset(
    chr(code) for code in range(_VOWELS, _TRAILS + _TRAIL_COUNT)
)


def _class_body(chars: set[str] | frozenset[str]) -> str:
    """A regular expression class of `chars`, as ranges."""
    codes = sorted(ord(char) for char in chars)
    out: list[str] = []
    start = previous = codes[0]
    for code in [*codes[1:], -1]:
        if code == previous + 1:
            previous = code
            continue
        first, last = re.escape(chr(start)), re.escape(chr(previous))
        out.append(first if start == previous else f"{first}-{last}")
        start = previous = code
    return "".join(out)


def _drift() -> set[str]:
    """The characters Node's tables give other normalisation data than Python's: any Python has not assigned, any it
    decomposes otherwise or gives another (zero or nonzero) class, the members of a pair one of them composes
    otherwise, and every character of a class whose order among the classes is not Python's."""
    named = set(_DECOMPOSE) | set(_CLASS)
    named |= {char for pair, composite in _COMPOSE.items() for char in (*pair, composite)}
    named |= {char for decomposed in _DECOMPOSE.values() for char in decomposed}
    drift = {char for char in named if unicodedata.category(char) == "Cn"}
    drift |= {char for char, decomposed in _DECOMPOSE.items() if unicodedata.normalize("NFD", char) != decomposed}
    drift |= {char for char in named if (unicodedata.combining(char) != 0) != (char in _CLASS)}
    for pair, composite in _COMPOSE.items():
        if unicodedata.normalize("NFC", pair) != composite:
            drift |= {*pair, composite}
    places: dict[int, set[int]] = {}
    for char, place in _CLASS.items():
        if char not in drift:
            places.setdefault(unicodedata.combining(char), set()).add(place)
    ordered = sorted(places.items())
    for index, (python_class, node_places) in enumerate(ordered):
        lower = ordered[index - 1][1] if index else set[int]()
        if len(node_places) != 1 or (lower and max(lower) >= min(node_places)):
            drift |= {char for char, place in _CLASS.items() if place in node_places}
            drift |= {char for char in _CLASS if unicodedata.combining(char) == python_class}
    return drift


# A text holding one of these is normalised from Node's tables; any other by unicodedata, which agrees on it.
_DRIFT: Final = re.compile(f"[{_class_body(_drift())}]")
_DECOMPOSABLE: Final = re.compile(f"[{_class_body(set(_DECOMPOSE))}]")
_COMBINING: Final = re.compile(f"[{_class_body(set(_CLASS))}]")
# A run of combining characters and second halves of a pair: NFC composes only within one and the character before it.
_COMPOSING: Final = re.compile(f"[{_class_body(set(_CLASS) | _SECONDS)}]+")


def _decomposed(match: re.Match[str]) -> str:
    return _DECOMPOSE[match[0]]


def _ordered(text: str) -> str:
    """Each run of two or more combining characters sorted by class, equal classes in order."""
    out: list[str] = []
    at = 0
    for mark in _COMBINING.finditer(text):
        start = mark.start()
        if start < at:
            continue
        end = start + 1
        while end < len(text) and text[end] in _CLASS:
            end += 1
        if end - start > 1:
            out.append(text[at:start])
            out.append("".join(sorted(text[start:end], key=_CLASS.__getitem__)))
            at = end
    if not out:
        return text
    out.append(text[at:])
    return "".join(out)


def _table_nfd(text: str) -> str:
    return _ordered(_DECOMPOSABLE.sub(_decomposed, text))


def nfd(text: str) -> str:
    """`text.normalize("NFD")`."""
    if text.isascii():
        return text
    if _DRIFT.search(text) is None:
        return unicodedata.normalize("NFD", text)
    return _table_nfd(text)


def _pair(first: str, second: str) -> str | None:
    lead, vowel = ord(first) - _LEADS, ord(second) - _VOWELS
    if 0 <= lead < _LEAD_COUNT and 0 <= vowel < _VOWEL_COUNT:
        return chr(_HANGUL_FIRST + (lead * _VOWEL_COUNT + vowel) * _TRAIL_COUNT)
    syllable, trail = ord(first) - _HANGUL_FIRST, ord(second) - _TRAILS
    if 0 <= syllable < _SYLLABLES and syllable % _TRAIL_COUNT == 0 and 0 < trail < _TRAIL_COUNT:
        return chr(ord(first) + trail)
    return _COMPOSE.get(first + second)


def _composed(span: str) -> str:
    """Canonical composition of a span: the character before a run of combining characters and second halves, and the
    run."""
    out = [span[0]]
    starter = 0
    # 256 past every class: nothing composes with a combining character that opens the span.
    last = 256 if span[0] in _CLASS else 0
    for char in span[1:]:
        place = _CLASS.get(char, 0)
        composite = _pair(out[starter], char)
        if composite is not None and (last < place or last == 0):
            out[starter] = composite
            continue
        if place == 0:
            starter = len(out)
        last = place
        out.append(char)
    return "".join(out)


def nfc(text: str) -> str:
    """`text.normalize("NFC")`."""
    if text.isascii():
        return text
    if _DRIFT.search(text) is None:
        return unicodedata.normalize("NFC", text)
    decomposed = _table_nfd(text)
    out: list[str] = []
    at = 0
    for run in _COMPOSING.finditer(decomposed):
        start = max(run.start() - 1, 0)
        out.append(decomposed[at:start])
        out.append(_composed(decomposed[start : run.end()]))
        at = run.end()
    out.append(decomposed[at:])
    return "".join(out)
