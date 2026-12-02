"""The PDF reading corpus of test_kb_pdf_parity.py and how a reading of it is scored.

tests/fixtures/pdf holds real PDFs from four producers with their ground truth (make_corpus.py writes both); the damaged
and hostile PDFs are built here. A reading is scored against the truth word by word, after NFKC, case folding, the
removal of Arabic marks and tatweel, and the folding of the Persian-shaped yeh, heh and kaf fonts often map Arabic to;
and by retrieval: each question (a sentence of the truth) is ranked with the app's own chunker and lexical ranking over
the whole library as that reader read it, and must find its document and page.
"""

from __future__ import annotations

import json
import re
import time
import unicodedata
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

from clinicle_app.knowledgebase.chunks import page_passages
from clinicle_app.knowledgebase.ranking import lexical_scores, retrieve, searchable_passages

FIXTURES: Final = Path(__file__).parent.parent / "fixtures" / "pdf"
MAX_PAGES: Final = 2_000
BOMB_PAGES: Final = 10**6

Doc = dict[str, Any]

_FOLD: Final = {0x06CC: 0x064A, 0x0649: 0x064A, 0x06BE: 0x0647, 0x06C1: 0x0647, 0x06A9: 0x0643, 0x0640: None}
_WORD: Final = re.compile(r"\w+")


def words(text: str) -> list[str]:
    decomposed = unicodedata.normalize("NFKD", unicodedata.normalize("NFKC", text).casefold())
    plain = "".join(char for char in decomposed if unicodedata.category(char) != "Mn")
    return _WORD.findall(unicodedata.normalize("NFC", plain).translate(_FOLD))


@dataclass
class Overlap:
    truth: int = 0
    read: int = 0
    common: int = 0

    def add(self, truth: str, read: str) -> None:
        wanted, got = Counter(words(truth)), Counter(words(read))
        self.truth += sum(wanted.values())
        self.read += sum(got.values())
        self.common += sum((wanted & got).values())

    @property
    def precision(self) -> float:
        return self.common / self.read if self.read else 0.0

    @property
    def recall(self) -> float:
        return self.common / self.truth if self.truth else 0.0

    @property
    def f1(self) -> float:
        total = self.precision + self.recall
        return 2 * self.precision * self.recall / total if total else 0.0


def _object_pdf(objects: Sequence[str], root: int = 1) -> bytes:
    out = "%PDF-1.4\n"
    offsets: list[int] = []
    for index, body in enumerate(objects):
        offsets.append(len(out))
        out += f"{index + 1} 0 obj\n{body}\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n" + "".join(f"{at:010d} 00000 n \n" for at in offsets)
    out += f"trailer\n<< /Size {len(objects) + 1} /Root {root} 0 R >>\nstartxref\n{xref}\n%%EOF"
    return out.encode("latin-1")


def page_bomb(levels: int = 6, fan: int = 10) -> bytes:
    """About 1 KB claiming fan**levels pages: every level's kids are the same node."""
    objects = ["<< /Type /Catalog /Pages 2 0 R >>"]
    for level in range(levels):
        kids = " ".join([f"{3 + level} 0 R"] * fan)
        objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {fan ** (levels - level)} >>")
    objects.append("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>")
    return _object_pdf(objects)


def built_pdfs() -> dict[str, bytes]:
    """The damaged and hostile PDFs, made here: none of them has text worth scoring."""
    chrome = (FIXTURES / "en_policy_chrome.pdf").read_bytes()
    hand = (FIXTURES / "en_policy_hand.pdf").read_bytes()
    return {
        "damaged_truncated": chrome[: len(chrome) // 2],
        "damaged_bad_xref": re.sub(rb"\d{10} 00000 n", b"0000000000 00000 n", hand),
        "damaged_garbage": b"%PDF-1.7\n" + bytes((index * 7919) % 251 for index in range(4096)),
        "hostile_page_bomb": page_bomb(),
        "hostile_empty": b"",
    }


def corpus() -> list[Doc]:
    return json.loads((FIXTURES / "corpus.json").read_text("utf-8"))  # type: ignore[no-any-return]


def sources() -> dict[str, bytes]:
    return {doc["name"]: (FIXTURES / f"{doc['name']}.pdf").read_bytes() for doc in corpus()} | built_pdfs()


@dataclass
class Reading:
    texts: list[str] | None
    ms: float
    error: str | None = None


@dataclass
class Score:
    overlap: Overlap = field(default_factory=Overlap)
    pages: int = 0
    pages_with_text: int = 0
    chars: int = 0
    ms: float = 0.0
    per_page_f1: list[float] = field(default_factory=list)


def timed(read: Callable[[], list[str] | None]) -> Reading:
    start = time.perf_counter()
    try:
        return Reading(read(), (time.perf_counter() - start) * 1000)
    except Exception as error:
        return Reading(None, (time.perf_counter() - start) * 1000, type(error).__name__)


def score(doc: Doc, reading: Reading) -> Score:
    result = Score(ms=reading.ms, pages=len(doc["pages"]))
    texts = reading.texts or []
    for index, truth in enumerate(doc["pages"]):
        text = texts[index] if index < len(texts) else ""
        page = Overlap()
        page.add(truth, text)
        result.overlap.add(truth, text)
        result.per_page_f1.append(page.f1)
        result.chars += len(unicodedata.normalize("NFKC", " ".join(text.split())))
        result.pages_with_text += bool(words(text))
    return result


@dataclass
class Hits:
    asked: int = 0
    first: int = 0
    top3: int = 0
    missed: list[str] = field(default_factory=list)


def retrieval(docs: Sequence[Doc], readings: dict[str, Reading], kinds: Callable[[Doc], bool] = lambda _: True) -> Hits:
    """Every question of the documents `kinds` keeps, ranked over the passages of its own document as read (the corpus
    holds the same text from several producers, so a wider library would make the first hit a coin toss)."""
    hits = Hits()
    for doc in docs:
        if not kinds(doc) or not doc["questions"]:
            continue
        passages, pages = page_passages(f"{doc['name']}.pdf", readings[doc["name"]].texts or [])
        prepared = searchable_passages([{"id": doc["name"], "name": f"{doc['name']}.pdf", "passages": passages}])
        for question in doc["questions"]:
            found = [pages[evidence["passage"] - 1]
                     for evidence in retrieve(lexical_scores(question["q"], prepared), prepared)]  # fmt: skip
            hits.asked += 1
            hits.first += found[:1] == [question["page"]]
            hits.top3 += question["page"] in found
            if question["page"] not in found:
                hits.missed.append(f"{doc['name']} p{question['page']}: {question['q'][:60]}")
    return hits
