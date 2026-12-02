"""Which script and language a text is written in, and digits written in another script read as ASCII: a port of
be/ai/server/knowledge-base/language.ts.

    dominant_script(text: str) -> str | None
    text_language(text: str) -> str | None
    ascii_digits(text: str) -> str

A script is counted by code points, as a `u` pattern counts them; the `\\p{Script=...}` classes are Node's own tables
(core/jsunicode.py), so they do not depend on Python's Unicode version.
"""

from __future__ import annotations

import re
from typing import Final

from ..core.jscompat import js_lower
from ..core.jsregex import js_regex
from ..core.jssort import js_sort

_EASTERN_DIGIT: Final = js_regex("[\u0660-\u0669\u06f0-\u06f9]", "gu")

SCRIPT_LANGUAGES: Final = {
    "Arabic": "Arabic", "Cyrillic": "Russian", "Greek": "Greek", "Hebrew": "Hebrew", "Hangul": "Korean",
    "Devanagari": "Hindi", "Thai": "Thai",
}  # fmt: skip
# Chinese and Japanese share Han characters; Japanese is told apart by its kana.
CJK: Final = "Han"
_KANA: Final = js_regex(r"[\p{Script=Hiragana}\p{Script=Katakana}]", "gu")
LATIN_LANGUAGES: Final = {
    "English": "the and of to is are for with that this from your be not or",
    "French": "le la les des et est une pour dans que du avec sur pas vous",
    "Spanish": "el la los las y es una para que del con por como se sus",
    "German": "der die das und ist nicht mit f\u00fcr den von zu ein eine sie",
    "Portuguese": "o a os as e \u00e9 uma para que do da com n\u00e3o em por",
    "Italian": "il la le gli e \u00e8 una per che del della con non di sono",
}
_LATIN_STOPWORDS: Final = tuple((language, frozenset(words.split(" "))) for language, words in LATIN_LANGUAGES.items())
# language.ts PATTERNS, in its order: a tie goes to the script listed first.
PATTERNS: Final = (
    ("Latin", js_regex(r"\p{Script=Latin}", "gu")),
    (CJK, js_regex(r"[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]", "gu")),
    *((script, js_regex(f"\\p{{Script={script}}}", "gu")) for script in SCRIPT_LANGUAGES),
)
_LETTERS: Final = js_regex(r"\p{L}+", "gu")


def _count(pattern: re.Pattern[str], text: str) -> int:
    """`text.match(pattern)?.length ?? 0` for a pattern of one character."""
    return sum(1 for _ in pattern.finditer(text))


def dominant_script(text: str) -> str | None:
    """The script most of the text's letters are in; None when it has no letters in a known script."""
    best: str | None = None
    most = 0
    for script, pattern in PATTERNS:
        count = _count(pattern, text)
        if count > most:
            best, most = script, count
    return best


def _by_hits(left: tuple[str, int], right: tuple[str, int]) -> float:
    return right[1] - left[1]


def text_language(text: str) -> str | None:
    """The language's English name, for telling a model what to translate into; None when it cannot be told (too few
    words, or a Latin-script language not listed)."""
    script = dominant_script(text)
    if script is None:
        return None
    if script == CJK:
        return "Japanese" if _count(_KANA, text) * 5 >= _count(PATTERNS[1][1], text) else "Chinese"
    if script != "Latin":
        return SCRIPT_LANGUAGES[script]
    words = _LETTERS.findall(js_lower(text))
    ranked = js_sort(
        [(language, sum(1 for word in words if word in stop)) for language, stop in _LATIN_STOPWORDS], _by_hits
    )
    first, second = ranked[0], ranked[1]
    return first[0] if first[1] >= 3 and first[1] > second[1] * 1.5 else None


def _ascii_digit(match: re.Match[str]) -> str:
    # `String(digit.charCodeAt(0) & 0xF)`: U+0660 and U+06F0 both end in a zero nibble.
    return str(ord(match[0]) & 0xF)


def ascii_digits(text: str) -> str:
    """Arabic-Indic and Persian digits as ASCII, and the Arabic decimal and thousands separators as `.` and `,`."""
    return _EASTERN_DIGIT.sub(_ascii_digit, text).replace("\u066b", ".").replace("\u066c", ",")
