# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false, reportUnknownArgumentType=false
"""The outline a designed deck is planned from, and which of its points the slides lost.

A small model drops details (a dose, a price, a step of a protocol) while it designs. So the deck is
planned first (plan_presentation: every slide's key points, taken from the sources), and after each
design every planned point is looked for in the slides' visible text, anywhere in the deck (slides
may be merged or reordered): a point with numbers needs all its numbers ("three", "twice" and "3x"
count as 3, 2 and 3; "08" as 8, "1.50" as 1.5) and a third of its words, so a rewording passes; a
point without numbers needs half its words. Filler words do not count; Arabic prefixes, spelling
variants and English plurals are folded. A point with no countable words ("CT") is covered only when its whole
text is on the slides. The thresholds and the lists come with the request (`Coverage`); this module holds the
reference lists as the defaults the installation may replace."""

import re
import unicodedata
from collections.abc import Collection
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any

NUMBER_WORDS = {
    "one": "1", "once": "1", "two": "2", "twice": "2", "three": "3", "thrice": "3", "four": "4",
    "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9", "ten": "10", "eleven": "11",
    "twelve": "12", "مرتين": "2", "مرتان": "2", "ثلاث": "3", "ثلاثه": "3", "اربع": "4", "اربعه": "4",
}  # fmt: skip
# words too common to show that a point is on the slides
FILLER = {
    "the", "and", "for", "with", "are", "was", "were", "not", "use", "all", "any", "from", "into", "this",
    "that", "per", "each", "its", "has", "have", "can", "may", "will", "must", "should", "only", "also",
    "than", "then", "our", "your", "you", "they", "them", "their", "been", "but", "nor", "yet", "via",
    "who", "what", "على", "الى", "التي", "الذي", "الذين", "هذا", "هذه", "ذلك", "تلك", "مع", "من", "في",
    "عن", "او", "ثم", "كل", "حتى", "لكل", "عند", "كما", "يتم",
}  # fmt: skip
# Arabic prefixes a word may carry on one side and not the other ("الواقي" / "واقي", "بسعر" / "سعر")
PREFIXES = ("وال", "بال", "فال", "كال", "لل", "ال", "و", "ب", "ل", "ف", "ك")


@dataclass(frozen=True)
class Coverage:
    words_needed: float  # a point without numbers
    words_with_numbers: float  # a point whose numbers are all on the slides
    min_word: int  # shorter words ("a", "of", "في") are not looked for
    number_words: dict[str, str] = field(default_factory=lambda: NUMBER_WORDS)
    filler: Collection[str] = frozenset(FILLER)
    prefixes: Collection[str] = PREFIXES


BLOCKS = {
    "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ul", "ol", "br", "tr", "td", "th", "section",
    "article", "header", "footer", "table", "blockquote", "figure", "figcaption", "hr", "main", "aside",
    "nav",
}  # fmt: skip


class _Text(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("style", "script"):
            self.skip += 1
        elif tag in BLOCKS:
            self.parts.append(" ")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("style", "script") and self.skip:
            self.skip -= 1
        elif tag in BLOCKS:
            self.parts.append(" ")

    def handle_data(self, data: str) -> None:
        if not self.skip:
            self.parts.append(data)


def text_of(html: str) -> str:
    """The visible text of a slide's HTML (no CSS, scripts or attributes); inline tags such as
    <b> or <span> stay inside a word, blocks such as <p> or <div> are kept apart."""
    parser = _Text()
    parser.feed(html)
    parser.close()
    return " ".join("".join(parser.parts).split())


def normalised(text: str, number_words: dict[str, str]) -> str:
    t = unicodedata.normalize("NFKC", text).lower()
    t = t.translate(str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫", "01234567890123456789."))
    t = re.sub(r"(?<=\d)[,٬](?=\d{3}\b)", "", t)  # 1,200 -> 1200
    t = re.sub(r"(\d)\s*[x×](?!\w)(?!\s*\d)", r"\1", t)  # 3x daily -> 3 daily; 3×4 stays 3 4
    t = re.sub(r"[ً-ْٰـ]", "", t)  # diacritics, tatweel
    t = re.sub("[إأآٱ]", "ا", t).replace("ى", "ي").replace("ة", "ه")
    t = re.sub(r"[^\w.]+|(?<!\d)\.|\.(?!\d)|_", " ", t)
    return " ".join(_number(number_words.get(w, w)) for w in t.split())


def _number(token: str) -> str:
    """08 -> 8, 1.50 -> 1.5, 2.0 -> 2; other tokens unchanged."""
    if re.fullmatch(r"\d+", token):
        return str(int(token))
    if re.fullmatch(r"\d+\.\d+", token):
        return token.rstrip("0").rstrip(".")
    return token


def _forms(word: str, coverage: Coverage) -> set[str]:
    out = {word, word[:-1]} if len(word) > 4 and word.endswith("s") else {word}
    for p in coverage.prefixes:
        if word.startswith(p) and len(word) - len(p) >= coverage.min_word:
            out.add(word[len(p) :])
    return out


def _covered(point: str, numbers: set[str], forms: set[str], deck: str, coverage: Coverage) -> bool:
    norm = normalised(point, coverage.number_words)
    tokens = norm.split()
    point_numbers = [t for t in tokens if re.fullmatch(r"\d+(\.\d+)?", t)]
    if not all(n in numbers for n in point_numbers):
        return False
    words = [t for t in tokens if len(t) >= coverage.min_word and t not in coverage.filler and t not in point_numbers]
    if not words:  # nothing to count ("CT"): the whole point has to be there
        return bool(point_numbers) or f" {norm} " in f" {deck} "
    found = sum(1 for w in words if _forms(w, coverage) & forms)
    needed = coverage.words_with_numbers if point_numbers else coverage.words_needed
    return found >= needed * len(words)


def missing(plan: list[dict[str, Any]], slides: list[dict[str, Any]], coverage: Coverage) -> list[tuple[int, str]]:
    """(planned slide number, point) for every planned point the slides do not show."""
    deck = normalised(" ".join(text_of(s.get("html", "")) for s in slides), coverage.number_words)
    tokens = deck.split()
    numbers = {t for t in tokens if re.fullmatch(r"\d+(\.\d+)?", t)}
    forms = {f for t in tokens for f in _forms(t, coverage)}
    return [
        (n, point)
        for n, slide in enumerate(plan, 1)
        for point in slide.get("points", [])
        if not _covered(point, numbers, forms, deck, coverage)
    ]
