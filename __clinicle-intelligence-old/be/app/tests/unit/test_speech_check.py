"""The speech-check script's normaliser, error counts and reference file, on tiny inputs. No network."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import httpx
import pytest

from clinicle_app.speech.options import DEFAULT_MODEL, parse_options

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "speech_check.py"
spec = importlib.util.spec_from_file_location("speech_check", SCRIPT)
assert spec is not None and spec.loader is not None
check = importlib.util.module_from_spec(spec)
sys.modules["speech_check"] = check
spec.loader.exec_module(check)


def test_arabic_letters_marks_digits_and_punctuation_fold() -> None:
    assert check.norm("أَحمد، إلى المدرسة ٣", "ar") == "احمد الي المدرسه 3"
    assert check.norm("مَدْرَسَـة", "ar") == "مدرسه"


def test_english_keeps_arabic_folding_off_and_drops_punctuation() -> None:
    assert check.norm("Take 2 tablets, daily!", "en") == "take 2 tablets daily"
    assert check.norm("أ", "en") == "أ"


def test_edit_distance_is_plain_levenshtein() -> None:
    assert check.edit_distance(list("kitten"), list("sitting")) == 3
    assert check.edit_distance([], ["a"]) == 1
    assert check.edit_distance(["a"], ["a"]) == 0


def test_errors_counts_words_and_characters_after_normalising() -> None:
    assert check.errors("Take two tablets.", "take too tablets", "en") == (1, 3, 1, 16)
    assert check.errors("same", "SAME!", "en") == (0, 1, 0, 4)
    assert check.errors("one two", "", "en") == (2, 2, 7, 7)


def test_rate_of_nothing_is_zero() -> None:
    assert check.rate(3, 0) == 0.0
    assert check.rate(1, 4) == 0.25


def test_references_infer_language_and_skip_comments(tmp_path: Path) -> None:
    path = tmp_path / "references.tsv"
    path.write_text("# header\na.wav\tTake two\nb.wav\tمرحبا\nc.wav\tمرحبا\ten\n\n", encoding="utf-8")
    assert check.read_references(path) == [
        ("a.wav", "Take two", "en"),
        ("b.wav", "مرحبا", "ar"),
        ("c.wav", "مرحبا", "en"),
    ]


@pytest.mark.parametrize("line", ["a.wav", "a.wav\t \n", "a.wav\ttext\tfr"])
def test_references_reject_bad_lines(tmp_path: Path, line: str) -> None:
    path = tmp_path / "references.tsv"
    path.write_text(line, encoding="utf-8")
    with pytest.raises(ValueError):
        check.read_references(path)


def _client(seen: list[httpx.Request]) -> httpx.Client:
    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"text": "heard"})

    return httpx.Client(transport=httpx.MockTransport(answer))


def test_service_mode_sends_options_the_service_accepts(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    token = tmp_path / "token"
    token.write_text("secret\n", encoding="utf-8")
    monkeypatch.setenv("OMB_STT_KEY", "engine-key")
    args = check.parse_args(
        [
            "clips",
            "--url",
            "http://127.0.0.1:8899/",
            "--token-file",
            str(token),
            "--engine-url",
            "http://127.0.0.1:8000",
        ]
    )
    seen: list[httpx.Request] = []
    assert check.transcribe(_client(seen), args, b"RIFF", "en") == "heard"
    [request] = seen
    assert str(request.url) == "http://127.0.0.1:8899/v1/transcribe"
    assert request.headers["authorization"] == "Bearer secret"
    assert request.headers["x-clinicle-stt-key"] == "engine-key"
    options = parse_options(request.headers["x-clinicle-speech-options"])
    assert (options.language, options.languages, options.stt.url, options.stt.model) == (
        "en",
        ("ar", "en"),
        "http://127.0.0.1:8000",
        DEFAULT_MODEL,
    )


def test_service_mode_needs_the_engine_url(tmp_path: Path) -> None:
    with pytest.raises(SystemExit):
        check.parse_args(["clips", "--url", "http://127.0.0.1:8899", "--token-file", str(tmp_path / "t")])


@pytest.mark.parametrize(
    ("app", "origin"),
    [("http://127.0.0.1:3000/", "http://127.0.0.1:3000"), ("https://Clinic.Local", "https://clinic.local")],
)
def test_app_mode_proves_the_cookie_session_is_on_its_own_origin(tmp_path: Path, app: str, origin: str) -> None:
    cookie = tmp_path / "cookie"
    cookie.write_text("omb_session=abc\n", encoding="utf-8")
    args = check.parse_args(["clips", "--app", app, "--cookie-file", str(cookie)])
    seen: list[httpx.Request] = []
    assert check.transcribe(_client(seen), args, b"RIFF", "ar") == "heard"
    [request] = seen
    assert request.url.path == "/api/speech/transcribe" and request.url.params["language"] == "ar"
    assert request.headers["cookie"] == "omb_session=abc"
    assert request.headers["origin"] == origin
