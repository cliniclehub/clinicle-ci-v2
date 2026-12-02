"""The months and years a question is limited to: a port of be/ai/server/knowledge-base/months.ts.

    months_in(text: str) -> list[int]          # a Set's insertion order
    asked_years(question: str) -> list[str]    # a Set's insertion order
    matches_question_month(asked: str, quote: str, passage: str, file_name: str = "") -> bool

A question about one reporting month must not be answered from another month's figures. Months are read in English,
Spanish and Arabic and compared by number. Indexes are code points here, UTF-16 units in Node: the text is cut only at
a match's ends, which no surrogate pair straddles, so the pieces are the same.
"""

from __future__ import annotations

from typing import Final

from ..core.jscompat import js_lower
from ..core.jsregex import js_regex
from ..core.jssort import js_sort
from .language import ascii_digits

NAMES: Final = (
    (
        1,
        (
            "january",
            "enero",
            "\u064a\u0646\u0627\u064a\u0631",
            "\u0643\u0627\u0646\u0648\u0646 \u0627\u0644\u062b\u0627\u0646\u064a",
        ),
    ),
    (2, ("february", "febrero", "\u0641\u0628\u0631\u0627\u064a\u0631", "\u0634\u0628\u0627\u0637")),
    (3, ("march", "marzo", "\u0645\u0627\u0631\u0633", "\u0622\u0630\u0627\u0631")),
    (
        4,
        (
            "april",
            "abril",
            "\u0623\u0628\u0631\u064a\u0644",
            "\u0627\u0628\u0631\u064a\u0644",
            "\u0646\u064a\u0633\u0627\u0646",
        ),
    ),
    (5, ("may", "mayo", "\u0645\u0627\u064a\u0648", "\u0623\u064a\u0627\u0631")),
    (6, ("june", "junio", "\u064a\u0648\u0646\u064a\u0648", "\u062d\u0632\u064a\u0631\u0627\u0646")),
    (7, ("july", "julio", "\u064a\u0648\u0644\u064a\u0648", "\u062a\u0645\u0648\u0632")),
    (8, ("august", "agosto", "\u0623\u063a\u0633\u0637\u0633", "\u0622\u0628")),
    (
        9,
        (
            "september",
            "septiembre",
            "setiembre",
            "\u0633\u0628\u062a\u0645\u0628\u0631",
            "\u0623\u064a\u0644\u0648\u0644",
        ),
    ),
    (
        10,
        (
            "october",
            "octubre",
            "\u0623\u0643\u062a\u0648\u0628\u0631",
            "\u0627\u0643\u062a\u0648\u0628\u0631",
            "\u062a\u0634\u0631\u064a\u0646 \u0627\u0644\u0623\u0648\u0644",
        ),
    ),
    (
        11,
        (
            "november",
            "noviembre",
            "\u0646\u0648\u0641\u0645\u0628\u0631",
            "\u062a\u0634\u0631\u064a\u0646 \u0627\u0644\u062b\u0627\u0646\u064a",
        ),
    ),
    (
        12,
        (
            "december",
            "diciembre",
            "\u062f\u064a\u0633\u0645\u0628\u0631",
            "\u0643\u0627\u0646\u0648\u0646 \u0627\u0644\u0623\u0648\u0644",
        ),
    ),
)
NUMBER: Final = {name: month for month, names in NAMES for name in names}
# Words that are a month only in a month's company: "May I...", "may be", the Arabic verb for "practised", and the
# Arabic August that is also a word.
AMBIGUOUS: Final = frozenset({"may", "\u0645\u0627\u0631\u0633", "\u0622\u0628"})


def _longer(left: str, right: str) -> float:
    return len(right) - len(left)  # every name is in the BMP: code points are UTF-16 units


# Longest names first, so a two-word Arabic name wins over a shorter overlap.
NAME: Final = "|".join(name.replace(" ", "\\s+") for name in js_sort(list(NUMBER), _longer))
MONTH: Final = js_regex(f"(?<![\\p{{L}}\\p{{N}}])({NAME})(?![\\p{{L}}])", "giu")
_BEFORE: Final = js_regex(
    "(?:\\b(?:in|for|during|through|throughout|from|of|since|until|till|by|before|after|en|de|desde|hasta|durante)\\s+(?:the\\s+month\\s+of\\s+|el\\s+mes\\s+de\\s+)?|(?:\u0634\u0647\u0631|\u0641\u064a)\\s+|\\d\\s*)$",
    "iu",
)
_AFTER: Final = js_regex(
    "^(?:\\s*,?\\s*\\d|\\s+(?:report|update|figures|data|rota|audit|review|census|summary|meeting|returns?)\\b)", "iu"
)
_SPACES: Final = js_regex(r"\s+", "gu")
YEAR: Final = js_regex(r"(?<![\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])", "gu")
# A year the question limits itself to: after a month ("November 2025"), or after in, for, during, from, fiscal year
# and the like in English, Spanish or Arabic. "Since 2020" or a policy number is not a reporting period.
DATED_YEAR: Final = js_regex(
    f"(?:(?<![\\p{{L}}])(?:{NAME})\\s*,?\\s*|(?<![\\p{{L}}])(?:in|for|during|from|fiscal\\s+year|calendar\\s+year|fy|en|del|durante|a\u00f1o|\u0639\u0627\u0645|\u0633\u0646\u0629|\u0644\u0639\u0627\u0645|\u0644\u0633\u0646\u0629|\u0641\u064a)\\s+)((?:19|20)\\d{{2}})(?![\\p{{L}}\\p{{N}}])",
    "giu",
)


def months_in(text: str) -> list[int]:
    """The months a text names, as numbers 1-12, in the order first named."""
    found: dict[int, None] = {}
    for match in MONTH.finditer(text):
        name = _SPACES.sub(" ", js_lower(match[1]))
        month = NUMBER.get(name)
        if not month:
            continue
        if name in AMBIGUOUS and not _BEFORE.search(text[: match.start()]) and not _AFTER.search(text[match.end() :]):
            continue
        found[month] = None
    return list(found)


def asked_years(question: str) -> list[str]:
    """The years a question limits itself to."""
    return list(dict.fromkeys(match[1] for match in DATED_YEAR.finditer(question)))


def matches_question_month(asked: str, quote: str, passage: str, file_name: str = "") -> bool:
    """False when the question asks about exactly one month (or one year) and the quote, or failing that its passage,
    or failing that its file's name, names months (or years) but not that one."""
    # 2025 in Arabic-Indic digits in an Arabic question is the year 2025 of an English report.
    question = ascii_digits(asked)
    months = months_in(question)
    if len(months) == 1:
        wanted = months[0]
        for text in (quote, passage, file_name):
            named = months_in(text)
            if named:
                if wanted not in named:
                    return False
                break
    years = asked_years(question)
    if len(years) == 1:
        wanted_year = years[0]
        for text in (quote, passage, file_name):
            named_years = YEAR.findall(text)
            if named_years:
                return wanted_year in named_years
    return True
