"""What is done to the text the model returns, a port of the placeholder app's speech.py: runaway repeats collapse, and
a chunk the model makes up on noise (credits, "thanks for watching", a held vowel) is dropped.

The phrase list is `invented_phrases.txt` in this package. A folder can hold a file of the same name that replaces it.
That folder is a read-only mount for the speech service alone (SPEC.md, C flaw 10), and not under the data volume,
where a bot could rewrite what the filter drops.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections.abc import Iterable
from importlib import resources
from pathlib import Path
from typing import Final

from .options import RepeatOptions, SpeechOptions

_logger = logging.getLogger("clinicle_app.speech")

PHRASES_FILE: Final = "invented_phrases.txt"
_Phrases = tuple[set[str], tuple[str, ...], tuple[str, ...]]


def collapse_repeats(text: str, options: RepeatOptions) -> str:
    """One character (not a digit) more than `char_max` times in a row -> once; the same word more than `word_max`
    times in a row -> once; a phrase of two or three words more than `phrase_max` times in a row is cut to that many.
    A phrase has two different words in it, so one word repeated is the word rule's alone, whatever `word_max` is."""
    text = re.sub(rf"([^\d\s])\1{{{options.char_max},}}", r"\1", text)
    text = re.sub(rf"(?<!\S)(\S+)(?:\s+\1(?!\S)){{{options.word_max},}}", r"\1", text)
    return re.sub(
        rf"(?<!\S)((\S+)(?:\s+(?!\2(?!\S))\S+(?:\s+\S+)?|\s+\2\s+(?!\2(?!\S))\S+))(?:\s+\1(?!\S)){{{options.phrase_max},}}",
        lambda m: " ".join([m[1]] * options.phrase_max),
        text,
    )


def fold(text: str) -> str:
    """Lowercase, no diacritics, tatweel, punctuation or symbols, Arabic spelling variants folded."""
    t = unicodedata.normalize("NFKC", text).lower()
    t = re.sub(r"[ً-ْٰـ]", "", t)
    t = re.sub("[إأآٱ]", "ا", t).replace("ى", "ي").replace("ة", "ه")
    return " ".join(re.sub(r"[^\w]+|_", " ", t).split())


def parse_phrases(text: str) -> _Phrases:
    """The list's lines: "= phrase" (a chunk that is only this, maybe repeated, is invented) and "^ phrase" (a chunk
    that starts with this is invented: subtitle credits with any names) and "~ tag" (taken as written and removed from
    inside text, see `strip_tags`). Any other line that is not blank or a comment
    is ignored, and its number logged."""
    exact: set[str] = set()
    starts: list[str] = []
    tags: list[str] = []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        kind, _, phrase = line.partition(" ")
        folded = fold(phrase)
        if kind == "~" and phrase.strip():
            tags.append(phrase.strip())
        elif kind == "=" and folded:
            exact.add(folded)
        elif kind == "^" and folded:
            starts.append(folded)
        else:
            _logger.warning("invented phrase list: line %d ignored", number)
    return exact, tuple(starts), tuple(tags)


def strip_tags(text: str, tags: tuple[str, ...]) -> str:
    """The text without the listed tags (a run of one too), the words around them kept. A one-character tag right
    before a digit stays: "#" is listed for the model's "###", and "bed #4" is dictated."""
    out = text
    for tag in tags:
        keep = r"(?!\d)" if len(tag) == 1 else ""
        out = re.sub(f"(?:{re.escape(tag)})+{keep}", " ", out, flags=re.IGNORECASE)
    return text if out == text else " ".join(out.split())


def invented(text: str, exact: set[str], starts: tuple[str, ...], tags: tuple[str, ...] = ()) -> bool:
    """Whether a chunk's text is one the model makes up on noise rather than speech, once its listed tags are out."""
    t = re.sub(r"(\w)\1{2,}", r"\1", fold(strip_tags(text, tags)))  # a held letter: "اااا" -> "ا"
    if any(t == s or t.startswith(s + " ") for s in starts):
        return True
    for phrase in sorted(exact, key=len, reverse=True):  # what is left after the listed phrases
        while f" {phrase} " in f" {t} ":
            t = f" {t} ".replace(f" {phrase} ", " ").strip()
    return not t


class PhraseList:
    """The bundled phrases, or the override file's when `override_dir` holds one. The override is checked with a `stat`
    on every call and read again when its modification time or size changes. A missing or unreadable one gives the
    bundled list, and an error is logged once for that state."""

    def __init__(self, override_dir: Path | None = None) -> None:
        self._bundled = parse_phrases((resources.files(__package__) / PHRASES_FILE).read_text(encoding="utf-8"))
        self._path = None if override_dir is None else override_dir / PHRASES_FILE
        self._seen: object = object()  # what the last call saw of the override: (mtime_ns, size), or None if absent
        self._phrases = self._bundled

    def current(self) -> _Phrases:
        if self._path is None:
            return self._bundled
        try:
            stat = self._path.stat()
            seen: tuple[int, int] | None = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            seen = None
        if seen != self._seen:
            self._seen = seen
            self._phrases = self._load(self._path, seen is not None)
        return self._phrases

    def _load(self, path: Path, present: bool) -> _Phrases:
        if present:
            try:
                return parse_phrases(path.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError):
                pass
        _logger.error("the invented phrase list override %s is missing or unreadable: using the bundled list", path)
        return self._bundled


def clean(texts: Iterable[str], options: SpeechOptions, phrases: PhraseList) -> str:
    """The chunks' texts, in order, as one: invented chunks are dropped (unless `phrase_filter` is off), then repeats
    collapse across the joined text. Listed tags are removed from each chunk first."""
    exact, starts, tags = phrases.current() if options.phrase_filter else (set[str](), (), ())
    kept = [
        t
        for t in (strip_tags(t.strip(), tags) for t in texts)
        if t and not (options.phrase_filter and invented(t, exact, starts))
    ]
    return collapse_repeats(" ".join(kept), options.repeats)
