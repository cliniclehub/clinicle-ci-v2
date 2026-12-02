"""The options header Node sends with each audio clip: defaults, what is accepted and what is refused, by field."""

from __future__ import annotations

import json
from typing import Any

import pytest

from clinicle_app.speech.options import (
    MAX_CHUNK_SECONDS,
    SUPPORTED_LANGUAGES,
    OptionsError,
    SpeechOptions,
    parse_options,
)

# What the spec's C-3.4 shows: the defaults, with the engine URL a request must carry.
FULL: dict[str, Any] = {
    "language": "auto",
    "languages": ["ar", "en"],
    "maxSeconds": 300,
    "timeoutMs": 60000,
    "stt": {"url": "http://stt:8000/v1", "model": "cohere-transcribe-arabic"},
    "chunkSeconds": 30,
    "stretchLanguages": ["en"],
    "retries": 1,
    "runawayRatio": 0.5,
    "splitMinSeconds": 1,
    "mergeSeconds": 1,
    "tokensPerSecond": 12,
    "tokensExtra": 10,
    "vad": {"threshold": 0.5, "endThreshold": 0.35, "minGapSeconds": 0.3, "minSpeechSeconds": 0.25, "padSeconds": 0.1},
    "lid": {"minSeconds": 2, "shortSeconds": 1, "sureMargin": 6, "maxSeconds": 10},
    "repeats": {"charMax": 5, "wordMax": 3, "phraseMax": 3},
    "phraseFilter": True,
}
REQUIRED: dict[str, Any] = {"language": "auto", "stt": {"url": "http://stt:8000/v1", "model": "m"}}


def parse(**changes: Any) -> SpeechOptions:
    return parse_options(json.dumps({**FULL, **changes}))


def refused(raw: str) -> str:
    with pytest.raises(OptionsError) as caught:
        parse_options(raw)
    return caught.value.field


def test_the_constants_are_the_models_contract() -> None:
    assert SUPPORTED_LANGUAGES == ("ar", "en")
    assert MAX_CHUNK_SECONDS == 32.0


def test_the_full_example_is_the_defaults_plus_the_engine_url() -> None:
    options = parse_options(json.dumps(FULL))
    defaults = SpeechOptions()
    assert options.stt.url == "http://stt:8000/v1"
    assert options == SpeechOptions(stt=options.stt)
    assert (defaults.language, defaults.languages, defaults.max_seconds, defaults.timeout_ms) == (
        "auto",
        ("ar", "en"),
        300,
        60000,
    )
    assert (defaults.chunk_seconds, defaults.tokens_per_second, defaults.tokens_extra) == (30, 12, 10)
    assert (defaults.stretch_languages, defaults.retries) == (("en",), 1)
    assert (defaults.runaway_ratio, defaults.split_min_seconds, defaults.merge_seconds) == (0.5, 1, 1)
    assert (defaults.vad.threshold, defaults.vad.end_threshold) == (0.5, 0.35)
    assert (defaults.vad.min_gap_seconds, defaults.vad.min_speech_seconds, defaults.vad.pad_seconds) == (0.3, 0.25, 0.1)
    assert (defaults.lid.min_seconds, defaults.lid.short_seconds) == (2, 1)
    assert (defaults.lid.sure_margin, defaults.lid.max_seconds) == (6, 10)
    assert (defaults.repeats.char_max, defaults.repeats.word_max, defaults.repeats.phrase_max) == (5, 3, 3)
    assert defaults.phrase_filter is True


def test_only_the_language_and_the_engine_are_required() -> None:
    options = parse_options(json.dumps(REQUIRED))
    assert options == SpeechOptions(stt=options.stt)
    assert options.stt.model == "m"


def test_values_are_read_by_their_names() -> None:
    options = parse(
        language="en",
        languages=["en", "ar"],
        maxSeconds=60,
        timeoutMs=5000,
        chunkSeconds=5.5,
        stretchLanguages=[],
        retries=3,
        runawayRatio=0.8,
        splitMinSeconds=2.5,
        mergeSeconds=0,
        tokensPerSecond=20,
        tokensExtra=0,
        vad={"threshold": 0.6, "endThreshold": 0.6, "minGapSeconds": 0.2, "minSpeechSeconds": 0.1, "padSeconds": 0},
        lid={"minSeconds": 3, "shortSeconds": 0.5, "sureMargin": 2, "maxSeconds": 4},
        repeats={"charMax": 2, "wordMax": 1, "phraseMax": 4},
        phraseFilter=False,
    )
    assert (options.language, options.languages, options.max_seconds, options.timeout_ms) == (
        "en",
        ("en", "ar"),
        60,
        5000,
    )
    assert (options.chunk_seconds, options.tokens_per_second, options.tokens_extra) == (5.5, 20, 0)
    assert (options.stretch_languages, options.retries) == ((), 3)
    assert (options.runaway_ratio, options.split_min_seconds, options.merge_seconds) == (0.8, 2.5, 0)
    assert (options.vad.threshold, options.vad.end_threshold, options.vad.pad_seconds) == (0.6, 0.6, 0)
    assert (options.lid.min_seconds, options.lid.short_seconds, options.lid.sure_margin) == (3, 0.5, 2)
    assert (options.lid.max_seconds, options.repeats.char_max, options.repeats.word_max) == (4, 2, 1)
    assert options.repeats.phrase_max == 4
    assert options.phrase_filter is False


def test_a_nested_object_may_be_partial() -> None:
    options = parse_options(json.dumps({**REQUIRED, "vad": {"threshold": 0.7}}))
    assert (options.vad.threshold, options.vad.end_threshold) == (0.7, 0.35)


def test_the_vad_thresholds_take_the_whole_range_settings_allows() -> None:
    """D-3.2: threshold and endThreshold are 0-1 with endThreshold <= threshold, the same bounds as Node's Settings."""
    for threshold, end in ((1, 1), (1, 0), (0, 0)):
        options = parse(vad={"threshold": threshold, "endThreshold": end})
        assert (options.vad.threshold, options.vad.end_threshold) == (threshold, end)


def test_a_missing_or_non_json_header_names_the_options() -> None:
    assert refused("not json") == "options"
    assert refused("[1]") == "options"


@pytest.mark.parametrize(
    ("changes", "field"),
    [
        ({"extra": 1}, "extra"),
        ({"vad": {"threshold": 0.5, "extra": 1}}, "vad.extra"),
        ({"stt": {"url": "http://x/v1", "model": "m", "key": "k"}}, "stt.key"),
        ({"language": "fr"}, "language"),
        ({"language": "en", "languages": ["ar"]}, "language"),
        ({"language": 3}, "language"),
        ({"languages": ["fr"]}, "languages"),
        ({"languages": []}, "languages"),
        ({"languages": "ar"}, "languages"),
        ({"chunkSeconds": 33}, "chunkSeconds"),
        ({"chunkSeconds": 0}, "chunkSeconds"),
        ({"stretchLanguages": ["fr"]}, "stretchLanguages"),
        ({"stretchLanguages": "en"}, "stretchLanguages"),
        ({"stretchLanguages": ["en"] * 21}, "stretchLanguages"),
        ({"retries": -1}, "retries"),
        ({"retries": 4}, "retries"),
        ({"retries": 1.5}, "retries"),
        ({"runawayRatio": 1.1}, "runawayRatio"),
        ({"runawayRatio": -0.1}, "runawayRatio"),
        ({"splitMinSeconds": 33}, "splitMinSeconds"),
        ({"mergeSeconds": 33}, "mergeSeconds"),
        ({"mergeSeconds": True}, "mergeSeconds"),
        ({"maxSeconds": 0}, "maxSeconds"),
        ({"maxSeconds": 3601}, "maxSeconds"),
        ({"maxSeconds": 1.5}, "maxSeconds"),
        ({"maxSeconds": True}, "maxSeconds"),
        ({"timeoutMs": 999}, "timeoutMs"),
        ({"timeoutMs": 290001}, "timeoutMs"),
        ({"tokensPerSecond": 0}, "tokensPerSecond"),
        ({"tokensExtra": -1}, "tokensExtra"),
        ({"tokensExtra": 1.5}, "tokensExtra"),
        ({"vad": {"threshold": 0.3}}, "vad.endThreshold"),
        ({"vad": {"endThreshold": -0.01}}, "vad.endThreshold"),
        ({"vad": {"threshold": 1.01}}, "vad.threshold"),
        ({"vad": {"minGapSeconds": -1}}, "vad.minGapSeconds"),
        ({"vad": {"minSpeechSeconds": 11}}, "vad.minSpeechSeconds"),
        ({"vad": {"padSeconds": "0.1"}}, "vad.padSeconds"),
        ({"vad": []}, "vad"),
        ({"lid": {"minSeconds": 61}}, "lid.minSeconds"),
        ({"lid": {"shortSeconds": -1}}, "lid.shortSeconds"),
        ({"lid": {"sureMargin": 101}}, "lid.sureMargin"),
        ({"lid": {"maxSeconds": 0}}, "lid.maxSeconds"),
        ({"repeats": {"charMax": 0}}, "repeats.charMax"),
        ({"repeats": {"wordMax": 51}}, "repeats.wordMax"),
        ({"repeats": {"phraseMax": 0}}, "repeats.phraseMax"),
        ({"phraseFilter": "yes"}, "phraseFilter"),
        ({"stt": {"model": "m"}}, "stt.url"),
        ({"stt": {"url": "ftp://x/v1", "model": "m"}}, "stt.url"),
        ({"stt": {"url": "http://user:pw@x/v1", "model": "m"}}, "stt.url"),
        ({"stt": {"url": "http:///v1", "model": "m"}}, "stt.url"),
        ({"stt": {"url": "http://x/" + "a" * 2048, "model": "m"}}, "stt.url"),
        ({"stt": {"url": "http://x/v1"}}, "stt.model"),
        ({"stt": {"url": "http://x/v1", "model": ""}}, "stt.model"),
        ({"stt": {"url": "http://x/v1", "model": "modèle"}}, "stt.model"),
        ({"stt": {"url": "http://x/v1", "model": "a\nb"}}, "stt.model"),
        ({"stt": "http://x/v1"}, "stt"),
    ],
)
def test_a_bad_value_is_refused_with_its_field(changes: dict[str, Any], field: str) -> None:
    assert refused(json.dumps({**FULL, **changes})) == field


def test_a_missing_language_or_nan_is_refused() -> None:
    assert refused(json.dumps({"stt": REQUIRED["stt"]})) == "language"
    assert refused('{"language":"auto","stt":{"url":"http://x/v1","model":"m"},"chunkSeconds":NaN}') == "chunkSeconds"
