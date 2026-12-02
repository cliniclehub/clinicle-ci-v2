"""analytics/resolver.ts: what a question names in the granted catalogs, without a model.

Every pattern is the TypeScript literal, compiled with Node's meaning by core/jsregex.py (ASCII `\\d` and `\\b`, Node's
own `\\p{L}`, `\\p{N}` and `\\p{M}`). Lengths, `word[0]` and the edit distance count UTF-16 units, as Node does; the
phrase patterns' positions are code points, which is the same token wherever a match falls, since a token is a whole
run of characters. A table read with a question's word (`COUNT_WORDS[word]`, `PERIOD_WORDS[word]`) finds what
Object.prototype holds when the table does not (core.jsvalues.object_lookup): "constructor" is the Object function.
Lower-casing and NFKD use Python's Unicode tables (15.1), Node's ICU 18.0: a letter newer than 15.1 may fold apart.
"""

from __future__ import annotations

import unicodedata
from collections.abc import Sequence
from dataclasses import dataclass, field
from functools import cache
from re import Match, Pattern
from typing import Final, cast

from ..core.jscase import to_lower
from ..core.jscompat import UNDEFINED, iso_ms, js_json_dumps, js_len, js_trim, utf16_units
from ..core.jsregex import js_regex
from ..core.jssort import js_sort
from ..core.jsvalues import object_lookup
from .dates import date_utc
from .jsonish import Json, items
from .language import language_of

_ARABIC: Final = js_regex("[\U00000600-\U000006ff]", "u")


@cache
def _pattern(source: str, flags: str) -> Pattern[str]:
    return js_regex(source, flags)


_CAMEL: Final = js_regex("([a-z])([A-Z])", "gu")
_ARABIC_INDIC: Final = js_regex("[\U00000660-\U00000669]", "gu")
_EXTENDED_INDIC: Final = js_regex("[\U000006f0-\U000006f9]", "gu")
_MARK: Final = js_regex("\\p{M}", "gu")
_TATWEEL: Final = js_regex("\U00000640", "gu")
_WASLA: Final = js_regex("\U00000671", "gu")
_YA: Final = js_regex("[\U00000649\U000006cc]", "gu")
_TA_MARBUTA: Final = js_regex("\U00000629", "gu")
_KAF: Final = js_regex("\U000006a9", "gu")
_ARABIC_DIGIT: Final = js_regex("([\U00000600-\U000006ff])(\\d)", "gu")
_DIGIT_ARABIC: Final = js_regex("(\\d)([\U00000600-\U000006ff])", "gu")
_NOT_WORD: Final = js_regex("[^\\p{L}\\p{N}-]+", "gu")
_SPACES: Final = js_regex("\\s+", "gu")


def _pair(match: Match[str]) -> str:
    return f"{match.group(1)} {match.group(2)}"


def normalize(text: str) -> str:
    """Lowercase words without marks, punctuation or letter-form variants (resolver.ts `normalize`)."""
    text = _CAMEL.sub(_pair, text)
    text = _ARABIC_INDIC.sub(lambda digit: str(ord(digit.group(0)) - 0x0660), text)
    text = _EXTENDED_INDIC.sub(lambda digit: str(ord(digit.group(0)) - 0x06F0), text)
    text = _MARK.sub("", unicodedata.normalize("NFKD", to_lower(text)))
    text = _TATWEEL.sub("", text)
    text = _WASLA.sub("\U00000627", text)
    text = _YA.sub("\U0000064a", text)
    text = _TA_MARBUTA.sub("\U00000647", text)
    text = _KAF.sub("\U00000643", text)
    text = _ARABIC_DIGIT.sub(_pair, text)
    text = _DIGIT_ARABIC.sub(_pair, text)
    text = _NOT_WORD.sub(" ", text)
    return js_trim(_SPACES.sub(" ", text))


_PREFIXES: Final = ("وال", "فال", "بال", "كال", "لل", "ال")
_SUFFIXES: Final = ("ات", "ون", "ين", "ان", "يه", "ها", "ه", "ي")  # noqa: RUF001


def _arabic_stem(word: str) -> str:
    stemmed = word
    for prefix in _PREFIXES:
        if stemmed.startswith(prefix) and js_len(stemmed) - len(prefix) >= 2:
            stemmed = stemmed[len(prefix) :]
            break
    if stemmed == word and stemmed.startswith("و") and js_len(stemmed) >= 5:
        stemmed = stemmed[1:]
    for suffix in _SUFFIXES:
        if stemmed.endswith(suffix) and js_len(stemmed) - len(suffix) >= 3:
            stemmed = stemmed[: -len(suffix)]
            break
    return stemmed


def stem(word: str) -> str:
    if _ARABIC.search(word):
        return _arabic_stem(word)
    if js_len(word) > 4 and word.endswith("ies"):
        return f"{word[:-3]}y"
    if js_len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word


def stems(text: str) -> list[str]:
    return [stem(word) for word in normalize(text).split(" ") if word]


def _stem_of(word: str) -> str:
    return stem(normalize(word))


_CLITIC_TEST: Final = js_regex("^[وف]?[بلك]?ال.", "u")
_CLITIC: Final = js_regex("^[وف]?[بلك]?ال", "u")
_LAM_TEST: Final = js_regex("^[وف]?لل.", "u")
_LAM: Final = js_regex("^[وف]?لل", "u")


def clitic(word: str) -> str:
    if not _ARABIC.search(word):
        return word
    if _CLITIC_TEST.search(word):
        return _CLITIC.sub("ال", word, count=1)
    if _LAM_TEST.search(word):
        return _LAM.sub("ال", word, count=1)
    return word


def edit_distance(a: str, b: str) -> int:
    """Optimal string alignment distance over UTF-16 units."""
    left, right = utf16_units(a), utf16_units(b)
    rows = [[j if i == 0 else i if j == 0 else 0 for j in range(len(right) + 1)] for i in range(len(left) + 1)]
    for i in range(1, len(left) + 1):
        for j in range(1, len(right) + 1):
            cost = 0 if left[i - 1] == right[j - 1] else 1
            rows[i][j] = min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost)
            if i > 1 and j > 1 and left[i - 1] == right[j - 2] and left[i - 2] == right[j - 1]:
                rows[i][j] = min(rows[i][j], rows[i - 2][j - 2] + 1)
    return rows[len(left)][len(right)]


def _typo_close(word: str, target: str) -> bool:
    if js_len(target) < 5 or js_len(word) < 4 or utf16_units(word)[0] != utf16_units(target)[0]:
        return False
    return edit_distance(word, target) <= (2 if js_len(target) >= 10 else 1)


@dataclass
class Found:
    how: str
    tokens: list[int]


def locate(question: Sequence[str], phrase: Sequence[str]) -> Found | None:
    """How a phrase occurs in the question (a run, all of its words, or a near miss) and which words it used."""
    if not phrase:
        return None
    for start in range(len(question) - len(phrase) + 1):
        if all(question[start + offset] == word for offset, word in enumerate(phrase)):
            return Found("exact", [start + offset for offset in range(len(phrase))])
    if all(word in question for word in phrase):
        return Found("loose", [question.index(word) for word in phrase])
    near: list[int] = []
    for word in phrase:
        if word in question:
            near.append(question.index(word))
        else:
            near.append(next((at for at, candidate in enumerate(question) if _typo_close(candidate, word)), -1))
    return Found("typo", near) if all(index >= 0 for index in near) else None


def phrase_match(question: Sequence[str], phrase: Sequence[str]) -> str | None:
    found = locate(question, phrase)
    return found.how if found else None


SCORE: Final = {"exact": 100, "loose": 50, "typo": 30}
_FILLER_WORDS: Final = [
    "what", "whats", "which", "who", "how", "many", "much", "is", "are", "was", "were", "be", "been", "the", "a",
    "an", "of", "our", "my", "your", "their",
    "its", "it", "this", "that", "these", "those", "there", "here", "do", "does", "did", "have", "has", "had", "show",
    "me", "give", "tell", "list", "get",
    "find", "i", "we", "us", "you", "please", "and", "or", "but", "also", "only", "just", "then", "so", "about",
    "for", "in", "on", "at", "by", "per", "with",
    "to", "from", "into", "as", "than", "each", "every", "all", "any", "total", "number", "count", "amount",
    "instead", "same", "again", "now", "more", "less",
    "today", "yesterday", "week", "month", "day", "year", "time", "ever", "overall", "last", "past", "previous",
    "current", "daily", "weekly", "monthly",
    "since", "until", "between", "during", "over", "far", "split", "broken", "down",
    "quarter", "update", "latest", "till", "through", "before", "after", "starting",
    "ما", "ماذا", "كم", "كيف", "هل", "من", "في", "على", "الى", "إلى", "عن", "مع", "هو", "هي", "هم", "هذا", "هذه",
    "ذلك", "تلك", "التي", "الذي", "الذين",
    "و", "او", "أو", "ام", "ثم", "كل", "جميع", "عدد", "مجموع", "اجمالي", "إجمالي", "الكلي", "اعرض", "اعطني", "أعطني",
    "اظهر", "أظهر", "اريد", "أريد", "نريد",
    "لي", "لنا", "يا", "فضلك", "سمحت", "لو", "رجاء", "حسب", "بحسب", "لكل", "خلال", "منذ", "بين", "حتى", "اليوم",
    "أمس", "امس", "البارحة", "الأسبوع",
    "الشهر", "السنة", "العام", "الماضي", "الماضية", "الحالي", "الحالية", "الجاري", "آخر", "الأخير", "الأخيرة", "أيام",
    "يوم", "كان", "كانت", "يكون", "تم",
    "لدينا", "عندنا", "عند", "أن", "ان", "قد", "فقط", "أيضا", "الآن", "موزعة", "مقسمة", "ضمن", "فيها", "فيه", "لها",
    "له", "شهر", "أسبوع", "سنة", "عام",
    "أي", "اي", "لدي", "لديه", "لديها", "لديهم", "حيث", "يوجد", "توجد", "هناك", "حدثني", "أخبرني", "اخبرني", "قل",
    "تفاصيل", "اطلعني",
]  # fmt: skip
FILLER: Final = frozenset(_stem_of(word) for word in _FILLER_WORDS)
_DIGITS_ONLY: Final = js_regex("^[\\d-]+$", "u")


def content_stems(text: str) -> list[str]:
    return [word for word in stems(text) if word not in FILLER and not _DIGITS_ONLY.search(word)]


def _vocabulary(catalog: Json) -> set[str]:
    definition = catalog["definition"]
    phrases: list[str] = []
    for metric in items(definition.get("metrics")):
        phrases.extend([metric["id"].replace("_", " "), metric["name"], *(items(metric.get("synonyms")))])
    for obj in definition["objects"]:
        phrases.append(obj["name"].replace(".", " ").replace("_", " "))
        for column in obj["columns"]:
            phrases.extend([column["name"], *(items(column.get("synonyms")))])
    for value in items(definition.get("values")):
        phrases.extend([value["canonical"], *value["aliases"]])
    return {word for phrase in phrases for word in stems(phrase)}


_WEEKDAYS: Final = frozenset({"day", "daily", "week", "weekly", "month", "monthly"})


@dataclass
class Taken:
    groups: list[str]
    tokens: list[int]
    text: str


class Phrases:
    """Words of a question that phrase patterns can claim; a claimed word is not claimed again."""

    def __init__(self, tokens: list[str]) -> None:
        self.tokens = tokens
        self.taken: set[int] = set()
        self._starts: list[int] = []
        at = 0
        for token in tokens:
            self._starts.append(at)
            at += len(token) + 1
        self.text = " ".join(tokens)

    def _tokens_of(self, start: int, end: int) -> list[int]:
        return [
            index
            for index, token in enumerate(self.tokens)
            if self._starts[index] < end and self._starts[index] + len(token) > start
        ]

    def take(self, pattern: Pattern[str]) -> list[Taken]:
        found: list[Taken] = []
        for match in pattern.finditer(self.text):
            tokens = self._tokens_of(match.start(), match.end())
            if not tokens or any(token in self.taken for token in tokens):
                continue
            self.taken.update(tokens)
            found.append(Taken([group or "" for group in match.groups()], tokens, match.group(0)))
        return found


def _words(pattern: str) -> Pattern[str]:
    return _pattern(f"(?<![^ ])(?:{pattern})(?![^ ])", "gu")


_DATE: Final = "(\\d{4}-\\d{2}-\\d{2})"
_YEAR: Final = "((?:19|20)\\d{2})"
COUNT_WORDS: Final[dict[str, object]] = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
    "eleven": 11, "twelve": 12,
}  # fmt: skip
_MONTHS: Final = [
    ("january|jan", 1), ("february|feb", 2), ("march|mar", 3), ("april|apr", 4), ("may", 5), ("june|jun", 6),
    ("july|jul", 7), ("august|aug", 8),
    ("september|sept|sep", 9), ("october|oct", 10), ("november|nov", 11), ("december|dec", 12),
    ("يناير|كانون الثاني", 1), ("فبراير|شباط", 2), ("مارس|اذار", 3), ("ابريل|نيسان", 4), ("مايو|ايار", 5),
    ("يونيو|حزيران", 6), ("يوليو|تموز", 7),
    ("اغسطس|اب", 8), ("سبتمبر|ايلول", 9), ("اكتوبر|تشرين الاول", 10), ("نوفمبر|تشرين الثاني", 11),
    ("ديسمبر|كانون الاول", 12),
]  # fmt: skip
_SHORT_MONTH: Final = frozenset(
    {"jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "may", "march"}
)
_UNITS: Final = {
    "day": "day", "days": "day", "week": "week", "weeks": "week", "month": "month", "months": "month",
    "year": "year", "years": "year",
    "ايام": "day", "يوم": "day", "يوما": "day", "اسابيع": "week", "اسبوع": "week", "اسبوعا": "week",
    "اشهر": "month", "شهور": "month", "شهر": "month", "شهرا": "month",
    "سنوات": "year", "سنين": "year", "سنه": "year", "اعوام": "year", "عام": "year", "عاما": "year",
}  # fmt: skip
_DUALS: Final = {"يومين": "day", "اسبوعين": "week", "شهرين": "month", "سنتين": "year", "عامين": "year"}


def _shift_iso(iso: str, days: int) -> str:
    """`new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)` of a matched YYYY-MM-DD."""
    y, m, d = (int(part) for part in iso.split("-"))
    return iso_ms(date_utc(y, m - 1, d + days))[:10]


def _ask_key(ask: dict[str, object]) -> str:
    return cast(str, js_json_dumps(ask))


def _periods(text: Phrases) -> dict[str, object] | None:
    """Every period phrase of the question; more than one distinct period is reported, not resolved."""
    found: list[tuple[dict[str, object], str]] = []

    def add(ask: dict[str, object], matched: str) -> None:
        found.append((ask, matched))

    since = "since|from|starting|starting from|beginning|as of|منذ|من|ابتداء من|اعتبارا من|بدءا من|بدء من"
    until = "until|till|up to|through|before|by|حتى|لغايه|الى|قبل"
    between = "between|from|بين|من"
    and_ = "and|to|until|till|through|-|و|الى|حتى|لغايه"
    for taken in text.take(_words(f"(?:{between}) {_DATE} (?:{and_}) {_DATE}")):
        a, b = sorted([taken.groups[0], taken.groups[1]])
        add({"from": a, "to": b}, taken.text)
    loose = text.take(_words(f"(?:(?:{since}|{until}|after|بعد|on|في|يوم|بتاريخ) )?{_DATE}"))
    if len(loose) >= 2:
        a, b = sorted(taken.groups[0] for taken in loose)[:2]
        add({"from": a, "to": b}, " ".join(taken.text for taken in loose))
    elif len(loose) == 1:
        matched, groups = loose[0].text, loose[0].groups
        lead = js_trim(matched[: len(matched) - len(groups[0])])
        if _pattern(f"^(?:{since})$", "u").search(lead):
            add({"since": groups[0]}, matched)
        elif lead in ("after", "بعد"):
            add({"since": _shift_iso(groups[0], 1)}, matched)
        elif _pattern(f"^(?:{until})$", "u").search(lead):
            add({"until": groups[0]}, matched)
        else:
            add({"from": groups[0], "to": groups[0]}, matched)
    years = f"(?:{between}) (?:(?:the )?years? |عام |سنه |العام )?{_YEAR} (?:{and_}) {_YEAR}"
    for taken in text.take(_words(years)):
        a, b = sorted([taken.groups[0], taken.groups[1]])
        add({"from": f"{a}-01-01", "to": f"{b}-12-31"}, taken.text)
    for taken in text.take(_words(f"(?:since|منذ|من) (?:(?:the )?year |عام |سنه |العام |السنه )?{_YEAR}")):
        add({"since": f"{taken.groups[0]}-01-01"}, taken.text)
    bare_lead = _pattern("^(?:in|during|for|of|the|month|في|خلال|شهر|لشهر) ", "u")
    for names, month in _MONTHS:
        month_pattern = f"(?:(?:in|during|for|of|the|month|month of|في|خلال|شهر|لشهر) )*({names})(?: {_YEAR})?"
        for taken in text.take(_words(month_pattern)):
            name = taken.groups[0]
            bare = not taken.groups[1] and not bare_lead.search(taken.text)
            if bare and name in _SHORT_MONTH:
                continue
            add({"month": month, "year": int(taken.groups[1])} if taken.groups[1] else {"month": month}, taken.text)
    year_pattern = f"(?:(?:in|during|for|of|the|year|في|خلال|عام|سنه|العام|السنه|لعام|لسنه) )*{_YEAR}"
    for taken in text.take(_words(year_pattern)):
        add({"from": f"{taken.groups[0]}-01-01", "to": f"{taken.groups[0]}-12-31"}, taken.text)

    def rolling(count: object, unit: str, matched: str) -> None:
        # A count is a number here (digits or a count word; never a prototype function: the patterns name the words).
        number = cast(int, count)
        if number < 1 or number > 999:
            return
        if unit == "day":
            if number == 7:
                add({"preset": "last_7_days"}, matched)
            elif number == 30:
                add({"preset": "last_30_days"}, matched)
            else:
                add({"lastDays": number}, matched)
        elif unit == "week":
            add({"lastDays": number * 7}, matched)
        else:
            add({"last": number, "unit": unit}, matched)

    english = f"(\\d{{1,3}}|{'|'.join(COUNT_WORDS)}) (days?|weeks?|months?|years?)"
    digits = _pattern("^\\d+$", "u")
    for taken in text.take(_words(f"(?:the )?(?:last|past|previous) {english}")):
        count = int(taken.groups[0]) if digits.search(taken.groups[0]) else COUNT_WORDS[taken.groups[0]]
        rolling(count, _UNITS[taken.groups[1]], taken.text)
    arabic_units = "|".join(unit for unit in _UNITS if _ARABIC.search(unit))
    tail = "(?: (?:الاخيره|الماضيه|الاخير|الماضي))?"
    for taken in text.take(
        _words(f"(?:(?:خلال|في) )?(?:الاخير |الماضي )?(?:اخر|الاخيره) (\\d{{1,3}}) ({arabic_units}){tail}")
    ):
        rolling(int(taken.groups[0]), _UNITS[taken.groups[1]], taken.text)
    for taken in text.take(_words(f"(?:(?:خلال|في) )?(\\d{{1,3}}) ({arabic_units}) (?:الاخيره|الماضيه|الاخير|الماضي)")):
        rolling(int(taken.groups[0]), _UNITS[taken.groups[1]], taken.text)
    duals = "|".join(_DUALS)
    recent = _pattern("اخر|الاخير|الماضي|خلال", "u")
    for taken in text.take(
        _words(f"(?:(?:خلال|في) )?(?:(?:اخر|الاخيره) )?({duals})(?: (?:الاخيرين|الماضيين|الماضيه|الاخيره))?")
    ):
        if recent.search(taken.text):
            rolling(2, _DUALS[taken.groups[0]], taken.text)
    presets: list[tuple[str, dict[str, object]]] = [
        ("today|اليوم", {"preset": "today"}),
        ("yesterday|امس|الامس|البارحه", {"preset": "yesterday"}),
        ("(?:this|current) week|هذا الاسبوع|الاسبوع الحالي|الاسبوع الجاري", {"preset": "this_week"}),
        ("(?:last|previous|past) week|الاسبوع الماضي|الاسبوع السابق|الاسبوع المنصرم", {"preset": "last_week"}),
        ("(?:this|current) month|هذا الشهر|الشهر الحالي|الشهر الجاري", {"preset": "this_month"}),
        ("(?:last|previous|past) month|الشهر الماضي|الشهر السابق|الشهر المنصرم", {"preset": "last_month"}),
        ("(?:this|current) year|هذه السنه|هذا العام|هذه العام|السنه الحاليه|العام الحالي|العام الجاري|السنه الجاريه", {"calendar": "year", "offset": 0}),  # noqa: E501
        ("(?:last|previous|past) year|السنه الماضيه|العام الماضي|العام السابق|السنه السابقه|العام المنصرم", {"calendar": "year", "offset": -1}),  # noqa: E501
        ("(?:this|current) quarter|هذا الربع|الربع الحالي|الربع الجاري", {"calendar": "quarter", "offset": 0}),
        ("(?:last|previous|past) quarter|الربع الماضي|الربع السابق", {"calendar": "quarter", "offset": -1}),
    ]  # fmt: skip
    for pattern, ask in presets:
        for taken in text.take(_words(pattern)):
            add(ask, taken.text)
    for taken in text.take(_words("year to date|ytd|منذ بدايه السنه|منذ بدايه العام")):
        add({"calendar": "year", "offset": 0}, taken.text)
    for taken in text.take(_words("all time|ever|in total|overall|طوال الوقت|كل الوقت|على الاطلاق|منذ البدايه")):
        add({"preset": "all_time"}, taken.text)

    distinct: dict[str, tuple[dict[str, object], str]] = {}
    for ask, matched in found:
        distinct[_ask_key(ask)] = (ask, matched)
    if len(distinct) > 1:
        distinct.pop(_ask_key({"preset": "all_time"}), None)
    if len(distinct) > 1:
        return {"ambiguous": [matched for _, matched in distinct.values()]}
    return next(iter(distinct.values()))[0] if distinct else None


_SERIES_EN: Final = (
    "(daily|weekly|monthly)|(?:per|each|every|by|for each|split by|broken down by) (?:the )?(day|week|month)"
)
_SERIES_AR: Final = "(يوميا|يومي|يوميه|اسبوعيا|اسبوعي|اسبوعيه|شهريا|شهري|شهريه)|(?:حسب|بحسب|لكل|كل|على مستوى) (يوم|اليوم|اسبوع|الاسبوع|شهر|الشهر)"  # noqa: E501
_SERIES_DAY: Final = js_regex("^(?:day|daily)|^(?:ال)?يوم", "u")
_SERIES_WEEK: Final = js_regex("^week|^(?:ال)?اسبوع", "u")


def _series_of(text: Phrases) -> str | None:
    english = text.take(_words(_SERIES_EN))
    arabic = text.take(_words(_SERIES_AR))
    shown = [next((group for group in taken.groups if group), "") for taken in [*english, *arabic]]
    word = shown[0] if shown else ""
    if not word:
        return None
    if _SERIES_DAY.search(word):
        return "day"
    if _SERIES_WEEK.search(word):
        return "week"
    return "month"


def _stem_set(words: Sequence[str]) -> frozenset[str]:
    return frozenset(_stem_of(word) for word in words)


HIGH: Final = _stem_set(
    [
        "top",
        "highest",
        "most",
        "largest",
        "biggest",
        "greatest",
        "best",
        "اعلى",
        "الاعلى",
        "اكثر",
        "الاكثر",
        "اكبر",
        "الاكبر",
        "افضل",
        "الافضل",
    ]
)
LOW: Final = _stem_set(
    [
        "lowest",
        "least",
        "fewest",
        "smallest",
        "worst",
        "bottom",
        "اقل",
        "الاقل",
        "ادنى",
        "الادنى",
        "اصغر",
        "الاصغر",
        "اسوا",
    ]
)
_AVERAGE: Final = _stem_set(["average", "avg", "mean", "متوسط", "معدل"])
_MAXIMUM: Final = _stem_set(["maximum", "max", "longest", "اقصى", "اطول"])
_MINIMUM: Final = _stem_set(["minimum", "min", "shortest", "ادنى", "اقصر"])
PERIOD_WORDS: Final[dict[str, object]] = {
    "day": "day",
    "week": "week",
    "month": "month",
    "يوم": "day",
    "اسبوع": "week",
    "شهر": "month",
}
_UNCLEAR_PERIOD: Final = _stem_set(
    [
        "week",
        "month",
        "year",
        "quarter",
        "fortnight",
        "fiscal",
        "fy",
        "اسبوع",
        "اسابيع",
        "شهر",
        "اشهر",
        "شهور",
        "سنه",
        "سنو",
        "عام",
        "اعوام",
        "ربع",
    ]
)


def _truthy(value: object) -> bool:
    """JavaScript truthiness of a table lookup: undefined is falsy, a number or string as it is, a function true."""
    if value is UNDEFINED or value is None:
        return False
    if isinstance(value, int | float | str):
        return bool(value)
    return True


@dataclass
class Rank:
    order: str
    limit: object  # a number, or Object.prototype's function a count word "constructor" finds
    tokens: list[int]
    period: object  # "day", "week", "month", None, or the function PERIOD_WORDS["constructor"] finds


_SMALL_NUMBER: Final = js_regex("^\\d{1,3}$", "u")


def _rank_of(text: Phrases, stemmed: list[str]) -> Rank | None:
    index = next((at for at, word in enumerate(stemmed) if at not in text.taken and (word in HIGH or word in LOW)), -1)
    if index < 0:
        return None
    order = "desc" if stemmed[index] in HIGH else "asc"
    tokens = [index]
    limit: object = 1
    for neighbour in (index + 1, index - 1):
        word = text.tokens[neighbour] if 0 <= neighbour < len(text.tokens) else ""
        if word and _SMALL_NUMBER.search(word) and neighbour not in text.taken:
            limit = min(max(int(word), 1), 100)
            tokens.append(neighbour)
            break
        if word and _truthy(object_lookup(COUNT_WORDS, word)) and neighbour not in text.taken:
            limit = object_lookup(COUNT_WORDS, word)
            tokens.append(neighbour)
            break
    text.taken.update(tokens)
    period = next(
        (at for at, word in enumerate(stemmed) if at not in text.taken and _truthy(object_lookup(PERIOD_WORDS, word))),
        -1,
    )
    period_of: object = None
    if period >= 0:
        period_of = object_lookup(PERIOD_WORDS, stemmed[period])
        text.taken.add(period)
        tokens.append(period)
    return Rank(order, limit, tokens, period_of)


def parse_time(text: str) -> dict[str, object] | None:
    tokens = [word for word in normalize(text).split(" ") if word]
    phrases = Phrases([clitic(token) for token in tokens])
    _series_of(phrases)
    return _periods(phrases)


_ENGLISH_GROUPING: Final = js_regex(
    "\\b(?:by|per|each|for each|split by|broken down by)\\s+([\\p{L}\\p{N} ]+?)(?=\\s+(?:today|yesterday|this|last|past|in|for|during|over|since|between|from|on)\\b|$)",  # noqa: E501
    "u",
)
_ARABIC_GROUPING: Final = js_regex(
    "(?<![^ ])(?:حسب|بحسب|لكل|في كل|موزعه حسب|مقسمه حسب|على مستوى)\\s+([\\p{L}\\p{N} ]+?)(?=\\s+(?:اليوم|امس|الامس|هذا|هذه|الشهر|الاسبوع|السنه|العام|في|خلال|منذ|من|بين|اخر|الماضي|الحالي|عن)(?![^ ])|$)",  # noqa: E501
    "u",
)


@dataclass
class Resolution:
    language: str
    metrics: list[dict[str, Json]] = field(default_factory=list[dict[str, Json]])
    values: list[dict[str, Json]] = field(default_factory=list[dict[str, Json]])
    group_by: list[dict[str, Json]] = field(default_factory=list[dict[str, Json]])
    mentions: list[dict[str, Json]] = field(default_factory=list[dict[str, Json]])
    series: object = None
    rank: Rank | None = None
    time: dict[str, object] | None = None
    unclear_time: list[str] = field(default_factory=list[str])
    unexplained: list[str] = field(default_factory=list[str])


def resolve(question: str, catalogs: Sequence[Json]) -> Resolution:
    """What the question names among the granted catalogs (resolver.ts `resolve`)."""
    asked = [word for word in normalize(question).split(" ") if word]
    stemmed = [stem(word) for word in asked]
    text = Phrases([clitic(word) for word in asked])
    series = _series_of(text)
    time = _periods(text)
    rank = _rank_of(text, stemmed)
    resolution = Resolution(language_of(question), series=series, rank=rank, time=time)
    if rank and _truthy(rank.period) and not series:
        resolution.series = rank.period
    known: set[str] = set()
    normalized = normalize(question)
    grouping = _ENGLISH_GROUPING.search(normalized) or _ARABIC_GROUPING.search(" ".join(clitic(word) for word in asked))
    for catalog in catalogs:
        definition = catalog["definition"]
        known.update(_vocabulary(catalog))
        for metric in items(definition.get("metrics")):
            best: dict[str, Json] | None = None
            for phrase in [metric["name"], metric["id"].replace("_", " "), *(items(metric.get("synonyms")))]:
                tokens = stems(phrase)
                found = locate(stemmed, tokens)
                score = SCORE[found.how] + 10 * sum(1 for token in tokens if token not in FILLER) if found else 0
                if found and (best is None or score > best["score"]):
                    best = {"score": score, "matched": phrase, "how": found.how, "tokens": found.tokens}
            if best is not None:
                resolution.metrics.append({"catalog": catalog, "metric": metric, **best})
        for value in items(definition.get("values")):
            for phrase in [value["canonical"], *value["aliases"]]:
                found = locate(stemmed, stems(phrase))
                if found:
                    resolution.values.append(
                        {
                            "catalog": catalog,
                            "value": value,
                            "matched": phrase,
                            "how": found.how,
                            "tokens": found.tokens,
                        }
                    )
                    break
        if grouping:
            phrase = stems(grouping.group(1))
            first = phrase[0] if phrase else ""
            if len(phrase) == 1 and (first in _WEEKDAYS or _truthy(object_lookup(PERIOD_WORDS, first))):
                if resolution.series is None:
                    period = object_lookup(PERIOD_WORDS, first)
                    if period is UNDEFINED:
                        period = (
                            "day"
                            if first.startswith("day") or first == "daily"
                            else "week"
                            if first.startswith("week")
                            else "month"
                        )
                    resolution.series = period
            else:
                for obj in definition["objects"]:
                    columns = [column for column in obj["columns"] if column.get("role") != "text"]

                    def named(column: Json, contains: bool) -> str | None:
                        for name in [column["name"], *(items(column.get("synonyms")))]:
                            how = phrase_match(stems(name), phrase) if contains else phrase_match(phrase, stems(name))  # noqa: B023
                            if how == "exact":
                                return cast(str, name)
                        return None

                    matched = [(column, match) for column in columns if (match := named(column, False)) is not None]
                    if not matched:
                        matched = [
                            (column, match)
                            for column in columns
                            if column.get("role") not in ("identifier", "time")
                            and (match := named(column, True)) is not None
                        ]
                    for column, match in matched:
                        located = locate(stemmed, phrase)
                        resolution.group_by.append(
                            {
                                "catalog": catalog,
                                "object": obj["name"],
                                "column": column["name"],
                                "matched": match,
                                "tokens": located.tokens if located else [],
                            }
                        )
        if rank:
            for obj in definition["objects"]:
                for column in obj["columns"]:
                    if column.get("role") in ("text", "identifier", "time"):
                        continue
                    for name in [column["name"], *(items(column.get("synonyms")))]:
                        found = locate(stemmed, stems(name))
                        if found and found.how == "exact" and not any(token in text.taken for token in found.tokens):
                            resolution.mentions.append(
                                {
                                    "catalog": catalog,
                                    "object": obj["name"],
                                    "column": column["name"],
                                    "matched": name,
                                    "tokens": found.tokens,
                                }
                            )
                            break
    values = resolution.values
    resolution.values = [
        entry
        for entry in values
        if not any(
            other is not entry
            and len(other["tokens"]) > len(entry["tokens"])
            and all(token in other["tokens"] for token in entry["tokens"])
            for other in values
        )
    ]
    resolution.metrics = js_sort(resolution.metrics, lambda a, b: b["score"] - a["score"])
    resolution.mentions = js_sort(resolution.mentions, lambda a, b: min(a["tokens"]) - min(b["tokens"]))
    used = {token for entry in [*resolution.metrics, *resolution.values] for token in entry["tokens"]}
    aggregations = {entry["metric"]["aggregation"] for entry in resolution.metrics}
    ranked = bool(rank and (_truthy(rank.period) or resolution.mentions or resolution.group_by))

    def explained(word: str, index: int) -> bool:
        if index in used or (index in text.taken and (not (rank and index in rank.tokens) or ranked)):
            return True
        if word in _AVERAGE:
            return "avg" in aggregations
        if word in _MAXIMUM:
            return "max" in aggregations
        if word in _MINIMUM:
            return "min" in aggregations
        return (
            word in FILLER
            or word in known
            or (word in HIGH and "max" in aggregations)
            or (word in LOW and "min" in aggregations)
        )

    resolution.unexplained = [
        word
        for index, word in enumerate(asked)
        if not explained(stemmed[index], index) and not _DIGITS_ONLY.search(word)
    ]
    grouped = set(stems(grouping.group(1))) if grouping else set[str]()
    resolution.unclear_time = [
        asked[index]
        for index in range(len(asked))
        if stemmed[index] in _UNCLEAR_PERIOD
        and index not in text.taken
        and index not in used
        and stemmed[index] not in grouped
    ]
    return resolution


_SQL_BRACKETS: Final = js_regex("^\\[(.*)\\]$", "u")


def sql_object_key(name: str) -> str:
    """sql-guard.ts `sqlObjectKey`: `schema.object` lower-cased without brackets, `dbo` when no schema is named."""
    parts = [_SQL_BRACKETS.sub(lambda match: match.group(1), js_trim(part), count=1) for part in name.split(".")]
    return ".".join(to_lower(part) for part in (["dbo", parts[0]] if len(parts) == 1 else parts))


def same_object(a: str, b: str) -> bool:
    return sql_object_key(a) == sql_object_key(b)
