"""What is done to the model's text: runaway repeats collapse, and chunks the model invents on noise are dropped. Ported
from the placeholder app's tests/test_speech.py, with the thresholds as options and the list override added."""

from __future__ import annotations

import logging
import os
from pathlib import Path

import pytest

from clinicle_app.speech.options import RepeatOptions, SpeechOptions
from clinicle_app.speech.text import PhraseList, clean, collapse_repeats, invented, parse_phrases, strip_tags


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("ههههههههههههههههههه", "ه"),
        ("نعممممممممممم أكيد", "نعم أكيد"),
        ("soooooooo good", "so good"),
        ("aaaaa ok", "aaaaa ok"),  # 5 in a row is still allowed
        ("رقم 1000000", "رقم 1000000"),  # digits are kept
        ("لا لا لا لا لا لا", "لا"),
        ("yes yes yes no", "yes yes yes no"),  # 3 in a row is still allowed
        ("the the the the end", "the end"),
        ("", ""),
    ],
)
def test_collapse_repeats(text: str, expected: str) -> None:
    assert collapse_repeats(text, RepeatOptions()) == expected


def test_collapse_repeats_honours_the_options() -> None:
    assert collapse_repeats("ههه", RepeatOptions(char_max=2)) == "ه"
    assert collapse_repeats("هه", RepeatOptions(char_max=2)) == "هه"
    assert collapse_repeats("لا لا", RepeatOptions(word_max=1)) == "لا"
    assert collapse_repeats("لا", RepeatOptions(word_max=1)) == "لا"
    assert collapse_repeats("a b a b", RepeatOptions(phrase_max=1)) == "a b"
    assert collapse_repeats("a b a b", RepeatOptions(phrase_max=2)) == "a b a b"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("thank you thank you thank you thank you", "thank you thank you thank you"),
        ("ok thank you thank you thank you thank you thank you bye", "ok thank you thank you thank you bye"),
        ("شكرا لكم شكرا لكم شكرا لكم شكرا لكم شكرا لكم", "شكرا لكم شكرا لكم شكرا لكم"),
        ("المريض يشكو من ألم في الصدر في الصدر في الصدر في الصدر", "المريض يشكو من ألم في الصدر في الصدر في الصدر"),
        ("take one tablet twice a day a day a day a day", "take one tablet twice a day a day a day"),
        ("one two three one two three one two three one two three", "one two three one two three one two three"),
        ("no no no no no", "no"),  # one word: the word rule decides
        ("thank you thank you thank you", "thank you thank you thank you"),  # said three times: real emphasis stays
        ("يا رب يا رب يا رب", "يا رب يا رب يا رب"),
        ("بطيء بطيء جدا جدا", "بطيء بطيء جدا جدا"),  # a legitimate stutter of words stays
        ("one by one by one", "one by one by one"),  # overlapping, not a repeated phrase
        ("take it easy take it easy", "take it easy take it easy"),
        ("", ""),
    ],
)
def test_collapse_repeats_cuts_a_repeated_phrase_to_the_limit(text: str, expected: str) -> None:
    assert collapse_repeats(text, RepeatOptions()) == expected


@pytest.mark.parametrize(
    ("text", "options", "expected"),
    [
        ("لا لا لا لا لا لا", RepeatOptions(word_max=10, phrase_max=2), "لا لا لا لا لا لا"),
        ("20 20 20 20 20 20", RepeatOptions(word_max=10, phrase_max=2), "20 20 20 20 20 20"),
        ("لا لا لا لا", RepeatOptions(word_max=10, phrase_max=1), "لا لا لا لا"),
        ("a a b a a b", RepeatOptions(word_max=10, phrase_max=1), "a a b"),  # two different words: a phrase
        ("a b b a b b", RepeatOptions(word_max=10, phrase_max=1), "a b b"),
    ],
)
def test_one_word_repeated_is_left_to_the_word_rule(text: str, options: RepeatOptions, expected: str) -> None:
    assert collapse_repeats(text, options) == expected


def test_the_phrase_list_has_both_kinds_and_skips_comments() -> None:
    exact, starts, tags = parse_phrases(
        "# comment\n\n= شكراً للمشاهدة!\n^ التفريغ والتدقيق\n= Thanks for watching.\n~ ###\n~ غير_واضح\n"
    )
    assert exact == {"شكرا للمشاهده", "thanks for watching"}
    assert starts == ("التفريغ والتدقيق",)
    assert tags == ("###", "غير_واضح")


def test_a_malformed_line_is_ignored_and_its_number_logged(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.WARNING, logger="clinicle_app.speech"):
        exact, starts, tags = parse_phrases("= one\nno marker\n\n= ♪\n^ two\n~\n")
    assert (exact, starts, tags) == ({"one"}, ("two",), ())
    assert [r.getMessage() for r in caplog.records] == [
        "invented phrase list: line 2 ignored",
        "invented phrase list: line 4 ignored",
        "invented phrase list: line 6 ignored",
    ]


EXACT = {"ضوضاء", "شكرا للمشاهده"}
STARTS = ("التفريغ والتدقيق",)


@pytest.mark.parametrize(
    "text",
    [
        " التفريغ والتدقيق قصي البياتي ..عبد الناصر عاشور ..جواد الخف",  # credits, any names
        " @@@ضوضاء",
        "شكرا للمشاهدة. شكرا للمشاهدة",  # a listed phrase, repeated
        "  ",
    ],
)
def test_invented_chunks_are_recognised(text: str) -> None:
    assert invented(text, EXACT, STARTS)


@pytest.mark.parametrize(
    "text",
    [
        "شكرا",  # part of a listed phrase is real speech
        "شكرا للمشاهدة ونراكم في الجلسة القادمة",  # a listed phrase inside real speech
        "طلبت التفريغ والتدقيق للملف",  # the credits words, not at the start
        "the patient has noise sensitivity",
    ],
)
def test_real_speech_is_kept(text: str) -> None:
    assert not invented(text, EXACT, STARTS)


@pytest.mark.parametrize(
    "text",
    [
        " التفريغ والتدقيق قصي البياتي ..عبد الناصر عاشور ..جواد الخف",
        "@@@ضوضاء", "@@@فراغ", "[♪]", "♫", "(تحذير حرق)", "موقع الدراسة الجزائري : www.eddirasa.com",
        "نهاية الدرس", "Thanks for watching!", "آآآآآآآآآآآآ", "أووووووووووووووو", "Oh, oh, oh.",
        "Ha ha ha ha!", "Uh oh.", "you", "[ موسيقى]",
    ],
)  # fmt: skip
def test_the_bundled_list_drops_what_cohere_wrote_on_noise(text: str) -> None:
    assert invented(text, *PhraseList().current())


@pytest.mark.parametrize(
    "text",
    [
        "Thank you.",
        "Bye.",
        "ونخلص منه",
        "آه يا دكتور الألم شديد",
        "oh no the dose was wrong",
        "الموسيقى هادئة",
    ],
)
def test_the_bundled_list_keeps_real_speech(text: str) -> None:
    assert not invented(text, *PhraseList().current())


def test_the_override_replaces_the_bundled_list(tmp_path: Path) -> None:
    (tmp_path / "invented_phrases.txt").write_text("= hello there\n", encoding="utf-8")
    exact, starts, tags = PhraseList(tmp_path).current()
    assert (exact, starts, tags) == ({"hello there"}, (), ())
    assert not invented("ضوضاء", exact, starts)


def test_a_changed_override_is_reloaded(tmp_path: Path) -> None:
    path = tmp_path / "invented_phrases.txt"
    path.write_text("= one\n", encoding="utf-8")
    phrases = PhraseList(tmp_path)
    assert phrases.current()[0] == {"one"}
    path.write_text("= two\n", encoding="utf-8")
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))  # same size, later mtime
    assert phrases.current()[0] == {"two"}
    path.write_text("= three three\n", encoding="utf-8")  # another size
    assert phrases.current()[0] == {"three three"}


def test_an_unchanged_override_is_not_read_again(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "invented_phrases.txt").write_text("= one\n", encoding="utf-8")
    phrases = PhraseList(tmp_path)
    phrases.current()
    monkeypatch.setattr(Path, "read_text", lambda *a, **k: pytest.fail("read again"))  # pyright: ignore[reportUnknownLambdaType]
    assert phrases.current()[0] == {"one"}


def test_a_missing_override_falls_back_to_the_bundled_list_and_logs_once(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    phrases = PhraseList(tmp_path)
    with caplog.at_level(logging.ERROR, logger="clinicle_app.speech"):
        assert phrases.current() == PhraseList().current()
        phrases.current()
    assert [r.levelno for r in caplog.records] == [logging.ERROR]


def test_an_unreadable_override_falls_back_to_the_bundled_list(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    (tmp_path / "invented_phrases.txt").write_bytes(b"= \xff\xfe\n")
    with caplog.at_level(logging.ERROR, logger="clinicle_app.speech"):
        assert PhraseList(tmp_path).current() == PhraseList().current()
    assert len(caplog.records) == 1


def test_clean_drops_only_the_invented_chunk_and_joins_the_rest() -> None:
    texts = [" مرحبا بكم", " التفريغ والتدقيق قصي البياتي", " في العيادة هههههههههههه"]
    assert clean(texts, SpeechOptions(), PhraseList()) == "مرحبا بكم في العيادة ه"


def test_clean_keeps_an_invented_chunk_when_the_filter_is_off() -> None:
    texts = [" مرحبا", " @@@ضوضاء", " ♪", "  ", " بكم"]
    assert clean(texts, SpeechOptions(phrase_filter=False), PhraseList()) == "مرحبا @@@ضوضاء ♪ بكم"


def test_clean_collapses_across_chunks_after_filtering() -> None:
    assert clean(["the the", "the the end"], SpeechOptions(), PhraseList()) == "the end"


def test_listed_tags_are_removed_from_inside_the_text() -> None:
    """S5: Cohere writes "###غلطت# غلطت# ... غير_واضح" on unclear audio; the tags go and the words stay."""
    options = SpeechOptions()
    phrases = PhraseList()
    assert clean(["###غلطت# غلطت# كلام غير_واضح... نكمل"], options, phrases) == "غلطت غلطت كلام ... نكمل"
    assert clean(["### hello", "world #"], options, phrases) == "hello world"
    assert clean(["###", "غير_واضح", "real words"], options, phrases) == "real words"


def test_tags_stay_when_the_filter_is_off_and_a_tag_line_is_taken_as_written(tmp_path: Path) -> None:
    assert clean(["### hello"], SpeechOptions(phrase_filter=False), PhraseList()) == "### hello"
    (tmp_path / "invented_phrases.txt").write_text("~ [x]\n", encoding="utf-8")
    assert clean(["a [x] b [X]"], SpeechOptions(), PhraseList(tmp_path)) == "a b"


def test_a_one_character_tag_before_a_digit_stays() -> None:
    """A dictated number sign ("bed #4") is not the "###" the model writes on unclear audio."""
    assert clean(["bed #4 and dose #12, ### then #"], SpeechOptions(), PhraseList()) == "bed #4 and dose #12, then"
    assert strip_tags("[x]4 a[x]", ("[x]",)) == "4 a"
