"""From samples to chunks: the stretches of speech (VAD), each stretch's language (LID) and the chunks to send, a port
of the placeholder app's speech.py with every threshold an option. Each stretch is a chunk, cut hard when it is longer
than `chunk_seconds`, and one shorter than `merge_seconds` shares a chunk with a neighbour of its language. That holds
for the `stretch_languages` (English by default: one chunk per stretch fixed long dictation, WER 44.6 to 16.3). Any
other language is packed: neighbouring stretches of it share chunks of at most that length (a chunk per stretch
measured worse on Arabic, long Saudi 32.8 to 47.9)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Protocol

import numpy as np
from numpy.typing import NDArray

from .audio import RATE
from .models import FRAME
from .options import LidOptions, SpeechOptions, VadOptions

Samples = NDArray[np.float32]


class VadModel(Protocol):
    def probs(self, samples: Samples) -> NDArray[np.float32]: ...


class LidModel(Protocol):
    def score(self, samples: Samples) -> float: ...


def max_tokens(seconds: float, per_second: float, extra: int) -> int:
    """The output budget for a clip: real speech stays under it, a runaway repeat is cut off."""
    return math.ceil(seconds * per_second) + extra


def speech_spans(probs: NDArray[np.float32], length: int, vad: VadOptions) -> list[tuple[int, int]]:
    """Stretches of speech as sample ranges, padded and merged."""
    gap, shortest = vad.min_gap_seconds * RATE / FRAME, vad.min_speech_seconds * RATE / FRAME
    frames: list[tuple[int, int]] = []
    start, quiet = None, 0
    for i, p in enumerate(probs):
        if start is None:
            if p >= vad.threshold:
                start, quiet = i, 0
        elif p < vad.end_threshold:
            quiet += 1
            if quiet >= gap:
                frames.append((start, i + 1 - quiet))
                start = None
        else:
            quiet = 0
    if start is not None:
        frames.append((start, len(probs) - quiet))
    pad = int(vad.pad_seconds * RATE)
    spans: list[tuple[int, int]] = []
    for s, e in frames:
        if e - s < shortest:
            continue
        s, e = max(0, s * FRAME - pad), min(length, e * FRAME + pad)
        if spans and s <= spans[-1][1]:
            s = spans.pop()[0]
        spans.append((s, e))
    return spans


def grouped(
    samples: Samples,
    spans: Sequence[tuple[int, int]],
    langs: Sequence[str],
    chunk_seconds: float,
    stretch_languages: Sequence[str],
    merge_seconds: float,
) -> list[tuple[Samples, str]]:
    limit = max(1, int(chunk_seconds * RATE))  # chunkSeconds may be under one sample (D-3.2: any number in (0, 32])
    short = merge_seconds * RATE
    pieces = [
        ((p, min(p + limit, e)), lang) for (s, e), lang in zip(spans, langs, strict=True) for p in range(s, e, limit)
    ]
    out: list[tuple[list[tuple[int, int]], str]] = []
    for piece, lang in pieces:
        size, length = (sum(e - s for s, e in out[-1][0]) if out else 0), piece[1] - piece[0]
        packed = lang not in stretch_languages
        joins = (
            packed or length < short or size < short
        )  # in a stretch language, only when one of the two is very short
        if joins and out and out[-1][1] == lang and size + length <= limit:
            out[-1][0].append(piece)
        else:
            out.append(([piece], lang))
    return [(np.concatenate([samples[s:e] for s, e in group]), lang) for group, lang in out]


def assign_languages(
    samples: Samples, spans: Sequence[tuple[int, int]], lid: LidModel, options: LidOptions, fallback: str
) -> list[str]:
    """Each stretch's language, "ar" or "en". A stretch of at least `min_seconds` takes the language that scores higher.
    A shorter one keeps its own only when the score is beyond `sure_margin`, and one under `short_seconds` is not
    scored. The rest take the language of the stretch before, else the one after, else `fallback`."""
    longest = int(options.max_seconds * RATE)

    def language(s: int, e: int) -> str | None:
        if e - s < options.short_seconds * RATE:
            return None
        start = max(s, (s + e - longest) // 2)
        score = lid.score(samples[start : min(e, start + longest)])
        if e - s < options.min_seconds * RATE and abs(score) < options.sure_margin:
            return None
        return "en" if score > 0 else "ar"

    found = [language(s, e) for s, e in spans]
    langs: list[str] = []
    for i, lang in enumerate(found):
        before = next((x for x in reversed(found[:i]) if x), None)
        after = next((x for x in found[i + 1 :] if x), None)
        langs.append(lang or before or after or fallback)
    return langs


def plan_chunks(samples: Samples, vad: VadModel, lid: LidModel, options: SpeechOptions) -> list[tuple[Samples, str]]:
    """The speech as (chunk, language) in order. A chosen language is used as it is, and so is the only configured one,
    with no LID call. Otherwise LID names each stretch's language, and an unclear one falls back to `languages[0]`."""
    spans = speech_spans(vad.probs(samples), len(samples), options.vad)
    if options.language != "auto":
        langs = [options.language] * len(spans)
    elif len(options.languages) == 1:
        langs = [options.languages[0]] * len(spans)
    else:
        langs = assign_languages(samples, spans, lid, options.lid, options.languages[0])
    return grouped(samples, spans, langs, options.chunk_seconds, options.stretch_languages, options.merge_seconds)
