"""The options Node sends with every clip, as JSON in one header (docs/features/documents-and-speech/SPEC.md, C-3.4).

The defaults are the `stt` section's defaults in Node (D-3.2). Bounds are D-3.2's, so a hand-made request cannot ask for
more than the Settings panel allows. A refusal names the field (dotted when nested) for the 400 `speech.bad-options`.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

SUPPORTED_LANGUAGES: Final = ("ar", "en")  # what the Cohere model and the LID class map cover
# vLLM's transcription route spools an upload above 1 MiB to disk. A 32 s chunk of 16 kHz PCM16 is 1,024,044 bytes,
# which is 32.7 s of the 1 MiB less its header.
MAX_CHUNK_SECONDS: Final = 32.0
MAX_STRETCH_LANGUAGES: Final = 20
DEFAULT_MODEL: Final = "cohere-transcribe-arabic"


class OptionsError(ValueError):
    def __init__(self, field: str, message: str) -> None:
        super().__init__(f"{field}: {message}")
        self.field = field


@dataclass(frozen=True, slots=True)
class SttTarget:
    url: str = ""
    model: str = DEFAULT_MODEL


@dataclass(frozen=True, slots=True)
class VadOptions:
    threshold: float = 0.5  # speech starts at this probability ...
    end_threshold: float = 0.35  # ... and ends below this one
    min_gap_seconds: float = 0.3  # shorter pauses stay inside a stretch of speech
    min_speech_seconds: float = 0.25  # shorter blips are dropped
    pad_seconds: float = 0.1  # kept on both sides of each stretch


@dataclass(frozen=True, slots=True)
class LidOptions:
    min_seconds: float = 2.0  # a shorter stretch keeps its language only when the score is clear
    short_seconds: float = 1.0  # a shorter stretch is not scored
    sure_margin: float = 6.0  # "clear": the score is beyond plus or minus this
    max_seconds: float = 10.0  # a longer stretch is scored on its middle part of this length


@dataclass(frozen=True, slots=True)
class RepeatOptions:
    char_max: int = 5  # one character more than this many times in a row becomes one
    word_max: int = 3  # the same for a word
    phrase_max: int = 3  # a phrase of two or three words more than this many times in a row is cut to this many


@dataclass(frozen=True, slots=True)
class SpeechOptions:
    language: str = "auto"
    languages: tuple[str, ...] = SUPPORTED_LANGUAGES
    max_seconds: int = 300
    timeout_ms: int = 60_000
    stt: SttTarget = field(default_factory=SttTarget)
    chunk_seconds: float = 30.0
    stretch_languages: tuple[str, ...] = ("en",)  # these languages' stretches are a chunk each; the rest are packed
    retries: int = 1  # a failed chunk, or a runaway one, is sent again this many times
    runaway_ratio: float = 0.5  # a chunk whose text collapse_repeats cuts to under this share of it is a runaway
    split_min_seconds: float = 1.0  # a runaway chunk shorter than this is not split
    merge_seconds: float = 1.0  # in a stretch language, a shorter stretch shares a chunk with its neighbour
    tokens_per_second: float = 12.0
    tokens_extra: int = 10
    vad: VadOptions = field(default_factory=VadOptions)
    lid: LidOptions = field(default_factory=LidOptions)
    repeats: RepeatOptions = field(default_factory=RepeatOptions)
    phrase_filter: bool = True


def _name(path: str, key: str) -> str:
    return f"{path}.{key}" if path else key


def _object(value: object, path: str, known: tuple[str, ...]) -> Mapping[str, Any]:
    if not isinstance(value, dict):
        raise OptionsError(path or "options", "expected an object")
    raw: dict[str, Any] = value  # pyright: ignore[reportUnknownVariableType]
    for key in raw:
        if key not in known:
            raise OptionsError(_name(path, key), "unknown option")
    return raw


def _number(raw: Mapping[str, Any], path: str, key: str, default: float, low: float, high: float) -> float:
    value = raw.get(key, default)
    # `not low <= value <= high` also refuses NaN. A bool is an int in Python, and not a number here.
    if isinstance(value, bool) or not isinstance(value, int | float) or not low <= value <= high:
        raise OptionsError(_name(path, key), f"expected a number from {low} to {high}")
    return value


def _integer(raw: Mapping[str, Any], path: str, key: str, default: int, low: int, high: int) -> int:
    value = raw.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise OptionsError(_name(path, key), f"expected an integer from {low} to {high}")
    return value


def _vad(value: object) -> VadOptions:
    raw = _object(value, "vad", ("threshold", "endThreshold", "minGapSeconds", "minSpeechSeconds", "padSeconds"))
    d = VadOptions()
    threshold = _number(raw, "vad", "threshold", d.threshold, 0, 1)
    end = _number(raw, "vad", "endThreshold", d.end_threshold, 0, 1)
    if end > threshold:
        raise OptionsError("vad.endThreshold", "expected a number at most threshold")
    return VadOptions(
        threshold,
        end,
        _number(raw, "vad", "minGapSeconds", d.min_gap_seconds, 0, 10),
        _number(raw, "vad", "minSpeechSeconds", d.min_speech_seconds, 0, 10),
        _number(raw, "vad", "padSeconds", d.pad_seconds, 0, 10),
    )


def _lid(value: object) -> LidOptions:
    raw = _object(value, "lid", ("minSeconds", "shortSeconds", "sureMargin", "maxSeconds"))
    d = LidOptions()
    return LidOptions(
        _number(raw, "lid", "minSeconds", d.min_seconds, 0, 60),
        _number(raw, "lid", "shortSeconds", d.short_seconds, 0, 60),
        _number(raw, "lid", "sureMargin", d.sure_margin, 0, 100),
        _number(raw, "lid", "maxSeconds", d.max_seconds, 1, 60),
    )


def _repeats(value: object) -> RepeatOptions:
    raw = _object(value, "repeats", ("charMax", "wordMax", "phraseMax"))
    d = RepeatOptions()
    return RepeatOptions(
        _integer(raw, "repeats", "charMax", d.char_max, 1, 50),
        _integer(raw, "repeats", "wordMax", d.word_max, 1, 50),
        _integer(raw, "repeats", "phraseMax", d.phrase_max, 1, 50),
    )


def _stt(value: object) -> SttTarget:
    raw = _object(value, "stt", ("url", "model"))
    url, model = raw.get("url"), raw.get("model")
    if not isinstance(url, str) or len(url) > 2048:
        raise OptionsError("stt.url", "expected an http or https URL")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        raise OptionsError("stt.url", "expected an http or https URL without a user name")
    if not isinstance(model, str) or not 1 <= len(model) <= 200 or not model.isascii() or not model.isprintable():
        raise OptionsError("stt.model", "expected 1 to 200 printable ASCII characters")
    return SttTarget(url, model)


def parse_options(raw: str) -> SpeechOptions:
    """The header's JSON as options. `language`, `stt.url` and `stt.model` are required; every other field may be left
    out, and then its default applies. Raises OptionsError(field)."""
    try:
        value: object = json.loads(raw)
    except ValueError as e:
        raise OptionsError("options", "not JSON") from e
    top = _object(
        value,
        "",
        (
            "language",
            "languages",
            "maxSeconds",
            "timeoutMs",
            "stt",
            "chunkSeconds",
            "stretchLanguages",
            "retries",
            "runawayRatio",
            "splitMinSeconds",
            "mergeSeconds",
            "tokensPerSecond",
            "tokensExtra",
            "vad",
            "lid",
            "repeats",
            "phraseFilter",
        ),
    )
    d = SpeechOptions()
    languages = top.get("languages", list(d.languages))
    if (
        not isinstance(languages, list)
        or not languages
        or any(not isinstance(x, str) or x not in SUPPORTED_LANGUAGES for x in languages)  # pyright: ignore[reportUnknownVariableType]
    ):
        raise OptionsError("languages", f"expected a non-empty list of {', '.join(SUPPORTED_LANGUAGES)}")
    language = top.get("language")
    if not isinstance(language, str) or (language != "auto" and language not in languages):
        raise OptionsError("language", "expected auto or one of languages")
    chunk_seconds = _number(top, "", "chunkSeconds", d.chunk_seconds, 0, MAX_CHUNK_SECONDS)
    if chunk_seconds <= 0:
        raise OptionsError("chunkSeconds", f"expected a number above 0 up to {MAX_CHUNK_SECONDS}")
    stretch_languages = top.get("stretchLanguages", list(d.stretch_languages))
    if (
        not isinstance(stretch_languages, list)
        or len(stretch_languages) > MAX_STRETCH_LANGUAGES  # pyright: ignore[reportUnknownArgumentType]
        or any(not isinstance(x, str) or x not in SUPPORTED_LANGUAGES for x in stretch_languages)  # pyright: ignore[reportUnknownVariableType]
    ):
        raise OptionsError(
            "stretchLanguages",
            f"expected a list of at most {MAX_STRETCH_LANGUAGES} of {', '.join(SUPPORTED_LANGUAGES)}",
        )
    phrase_filter = top.get("phraseFilter", d.phrase_filter)
    if not isinstance(phrase_filter, bool):
        raise OptionsError("phraseFilter", "expected true or false")
    return SpeechOptions(
        language=language,
        languages=tuple(languages),  # pyright: ignore[reportUnknownArgumentType]
        max_seconds=_integer(top, "", "maxSeconds", d.max_seconds, 1, 3600),
        timeout_ms=_integer(top, "", "timeoutMs", d.timeout_ms, 1000, 290_000),
        stt=_stt(top.get("stt", {})),
        chunk_seconds=chunk_seconds,
        stretch_languages=tuple(stretch_languages),  # pyright: ignore[reportUnknownArgumentType]
        retries=_integer(top, "", "retries", d.retries, 0, 3),
        runaway_ratio=_number(top, "", "runawayRatio", d.runaway_ratio, 0, 1),
        split_min_seconds=_number(top, "", "splitMinSeconds", d.split_min_seconds, 0, MAX_CHUNK_SECONDS),
        merge_seconds=_number(top, "", "mergeSeconds", d.merge_seconds, 0, MAX_CHUNK_SECONDS),
        tokens_per_second=_number(top, "", "tokensPerSecond", d.tokens_per_second, 1, 100),
        tokens_extra=_integer(top, "", "tokensExtra", d.tokens_extra, 0, 1000),
        vad=_vad(top.get("vad", {})),
        lid=_lid(top.get("lid", {})),
        repeats=_repeats(top.get("repeats", {})),
        phrase_filter=phrase_filter,
    )


class SettingsError(ValueError):
    """The service's own environment is wrong; it does not start."""


@dataclass(frozen=True, slots=True)
class ServiceSettings:
    """The deployment knobs, from the environment (C-3.2). Nothing here is per user: every threshold arrives with the
    request."""

    token: str
    vad_model: Path
    lid_model: Path
    host: str = "127.0.0.1"
    port: int = 8000
    vad_threads: int = 1
    lid_threads: int = 4
    lists_dir: Path | None = None

    @classmethod
    def from_environ(cls, env: Mapping[str, str]) -> ServiceSettings:
        """Raises SettingsError for an empty token, a number that is not one, or a model file that is not there."""
        token = env.get("OMB_SPEECH_TOKEN", "")
        if not token:
            raise SettingsError("OMB_SPEECH_TOKEN is required")
        models = Path("/opt/speech/models")
        vad = Path(env.get("OMB_SPEECH_VAD_MODEL") or models / "silero_vad.onnx")
        lid = Path(env.get("OMB_SPEECH_LID_MODEL") or models / "voxlingua107.onnx")
        for path in (vad, lid):
            if not path.is_file():
                raise SettingsError(f"the model file {path} is missing")

        def number(name: str, default: int, low: int, high: int) -> int:
            try:
                value = int(env.get(name) or default)
            except ValueError:
                value = low - 1
            if not low <= value <= high:
                raise SettingsError(f"{name} must be an integer from {low} to {high}")
            return value

        lists = env.get("OMB_SPEECH_LISTS_DIR")
        return cls(
            token=token,
            vad_model=vad,
            lid_model=lid,
            host=env.get("OMB_SPEECH_HOST") or "127.0.0.1",
            port=number("OMB_SPEECH_PORT", 8000, 1, 65535),
            vad_threads=number("OMB_SPEECH_VAD_THREADS", 1, 1, 64),
            lid_threads=number("OMB_SPEECH_LID_THREADS", 4, 1, 64),
            lists_dir=Path(lists) if lists else None,
        )
