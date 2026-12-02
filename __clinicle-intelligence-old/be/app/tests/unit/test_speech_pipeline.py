"""Finding the speech, naming each stretch's language, and cutting chunks, with a stand-in VAD and LID (tones, not
speech). Ported from the placeholder app's tests/test_speech.py with every threshold an option."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

np = pytest.importorskip("numpy")

from clinicle_app.speech.models import Lid, Vad  # noqa: E402
from clinicle_app.speech.options import LidOptions, SpeechOptions, VadOptions  # noqa: E402
from clinicle_app.speech.pipeline import max_tokens, plan_chunks, speech_spans  # noqa: E402

from .speech_fakes import FRAME, RATE, EnergyVad, FakeLid, silence, tone  # noqa: E402

VAD = EnergyVad()


def plan(samples: object, fake: FakeLid | None = None, **changes: object) -> list[tuple[Any, str]]:
    options = SpeechOptions(**changes)  # pyright: ignore[reportArgumentType]
    return plan_chunks(samples, VAD, fake or FakeLid(), options)  # pyright: ignore[reportArgumentType]


def seconds(chunks: list[tuple[Any, str]]) -> list[float]:
    return [len(c) / RATE for c, _ in chunks]  # pyright: ignore[reportArgumentType]


def languages(chunks: list[tuple[Any, str]]) -> list[str]:
    return [lang for _, lang in chunks]


def test_the_token_cap_grows_with_the_clip_length() -> None:
    assert max_tokens(0, 12, 10) == 10
    assert max_tokens(1.01, 12, 10) == 23
    assert max_tokens(30, 12, 10) == 370
    assert max_tokens(30, 5.5, 0) == 165


def test_silence_is_dropped_and_chunks_split_at_pauses() -> None:
    samples = np.concatenate([silence(1), tone(4), silence(2), tone(3), silence(1)])

    one = seconds(plan(samples, language="ar"))
    two = seconds(plan(samples, language="ar", chunk_seconds=5))

    assert len(one) == 1 and 7 < one[0] < 7.6  # 7 s of tone and its padding, no pause
    assert len(two) == 2 and 4 < two[0] < 4.4 and 3 < two[1] < 3.4


def test_each_stretch_is_its_own_chunk_in_stretch_mode() -> None:
    """S1: packing stretches into 30 s chunks lost a third of the words of a long English dictation."""
    samples = np.concatenate([silence(1), tone(4), silence(2), tone(3), silence(1)])
    chunks = seconds(plan(samples, language="ar", stretch_languages=("ar",)))
    assert len(chunks) == 2 and 4 < chunks[0] < 4.4 and 3 < chunks[1] < 3.4


def test_a_stretch_longer_than_the_chunk_length_is_still_split_in_stretch_mode() -> None:
    samples = np.concatenate([tone(7), silence(1), tone(3)])
    assert [round(s) for s in seconds(plan(samples, language="ar", stretch_languages=("ar",), chunk_seconds=5))] == [
        5,
        2,
        3,
    ]


def test_the_default_gives_english_a_chunk_per_stretch_and_packs_arabic() -> None:
    """Measured live: a chunk per stretch fixed long English (WER 44.6 to 16.3) but hurt Arabic (32.8 to 47.9)."""
    samples = np.concatenate([tone(4), silence(2), tone(3)])
    assert len(plan(samples, language="en")) == 2
    assert len(plan(samples, language="ar")) == 1


def test_a_very_short_stretch_joins_its_neighbour_in_stretch_mode() -> None:
    """S1: "merging only very short ones": a cough or an "um" alone is where the model invents text."""
    middle = np.concatenate([tone(4), silence(1), tone(0.5), silence(1), tone(3)])
    first = np.concatenate([tone(0.5), silence(1), tone(3), silence(1), tone(4)])
    assert seconds(plan(middle, language="ar", stretch_languages=("ar",))) == pytest.approx([4.81, 3.1], abs=0.01)
    assert seconds(plan(first, language="ar", stretch_languages=("ar",))) == pytest.approx([3.85, 4.13], abs=0.01)
    unmerged = seconds(plan(middle, language="ar", stretch_languages=("ar",), merge_seconds=0))
    assert unmerged == pytest.approx([4.1, 0.71, 3.1], abs=0.01)
    capped = seconds(plan(middle, language="ar", stretch_languages=("ar",), chunk_seconds=4.5))
    assert capped == pytest.approx([4.1, 3.82], abs=0.01)  # the short one goes where it fits


def test_a_very_short_stretch_does_not_join_another_language() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(0.5, 880), silence(1), tone(3, 880)])
    out = plan(samples, stretch_languages=("ar",), lid=LidOptions(short_seconds=0, min_seconds=0))
    assert languages(out) == ["ar", "en"] and seconds(out) == pytest.approx([4.1, 3.82], abs=0.01)


@pytest.mark.parametrize("stretch", [("ar",), ()])
def test_a_long_stretch_without_pauses_is_cut_at_the_chunk_length(stretch: tuple[str, ...]) -> None:
    assert [round(s) for s in seconds(plan(tone(70), language="ar", stretch_languages=stretch))] == [30, 30, 10]


def test_a_chunk_length_under_one_sample_cuts_one_sample_chunks() -> None:
    """chunkSeconds is any number in (0, 32] (D-3.2): one that rounds to 0 samples must not crash the cutter."""
    chunks = seconds(plan(tone(0.5), language="ar", chunk_seconds=0.00001))
    assert chunks and set(chunks) == {1 / RATE}


def test_no_speech_gives_no_chunks_and_no_language_calls() -> None:
    lid = FakeLid()
    assert plan(silence(2), lid) == []
    assert lid.calls == []


def spans(probs: list[float], **changes: float) -> list[tuple[int, int]]:
    return speech_spans(np.array(probs, np.float32), len(probs) * FRAME, VadOptions(**changes))


def test_min_speech_seconds_drops_a_blip() -> None:
    samples = np.concatenate([silence(1), tone(0.2), silence(1)])
    assert len(speech_spans(VAD.probs(samples), len(samples), VadOptions())) == 0
    assert len(speech_spans(VAD.probs(samples), len(samples), VadOptions(min_speech_seconds=0.1))) == 1


def test_min_gap_seconds_merges_a_short_pause() -> None:
    samples = np.concatenate([tone(3), silence(0.4), tone(3)])
    probs = VAD.probs(samples)
    assert len(speech_spans(probs, len(samples), VadOptions())) == 2
    assert len(speech_spans(probs, len(samples), VadOptions(min_gap_seconds=0.5))) == 1


def test_pad_seconds_widens_each_stretch() -> None:
    samples = np.concatenate([silence(2), tone(3), silence(2)])
    probs = VAD.probs(samples)

    def length(pad: float) -> float:
        ((start, end),) = speech_spans(probs, len(samples), VadOptions(pad_seconds=pad))
        return (end - start) / RATE

    assert 3.1 < length(0.1) < 3.3 and 3.9 < length(0.5) < 4.1
    assert 2.9 < length(0) < 3.1


def test_the_end_threshold_decides_where_a_dip_splits_a_stretch() -> None:
    probs = [0.9] * 40 + [0.4] * 20 + [0.9] * 40 + [0.0] * 20
    assert len(spans(probs)) == 1  # 0.4 is still speech after it began
    assert len(spans(probs, end_threshold=0.45)) == 2


def test_the_threshold_decides_what_begins_speech() -> None:
    probs = [0.0] * 20 + [0.45] * 40 + [0.0] * 20
    assert spans(probs) == []
    assert len(spans(probs, threshold=0.4)) == 1


def test_auto_groups_stretches_of_the_same_language() -> None:
    samples = np.concatenate([tone(3), silence(1), tone(3), silence(1), tone(4, 880), silence(1), tone(3)])
    lid = FakeLid()

    out = plan(samples, lid)

    assert languages(out) == ["ar", "en", "ar"]
    lengths = seconds(out)
    assert 6 < lengths[0] < 6.6 and 4 < lengths[1] < 4.4 and 3 < lengths[2] < 3.4
    assert len(lid.calls) == 4  # one score per stretch


def test_a_short_unclear_stretch_takes_the_language_of_its_neighbour() -> None:
    samples = np.concatenate([tone(1.5, 660), silence(1), tone(4), silence(1), tone(1.5, 660)])
    assert languages(plan(samples)) == ["ar"]  # +3 is not sure enough for 1.5 s of speech


def test_a_short_clear_stretch_keeps_its_language() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(1.5, 880)])
    assert languages(plan(samples)) == ["ar", "en"]


def test_a_stretch_under_a_second_is_not_scored() -> None:
    samples = np.concatenate([tone(0.6, 880), silence(1), tone(4)])
    lid = FakeLid()
    assert languages(plan(samples, lid)) == ["ar"] and len(lid.calls) == 1


def test_only_short_unclear_stretches_use_the_first_language_as_the_fallback() -> None:
    samples = np.concatenate([tone(1, 660), silence(1), tone(1, 660)])
    assert languages(plan(samples)) == ["ar"]
    assert languages(plan(samples, languages=("en", "ar"), stretch_languages=())) == ["en"]


def test_chunks_of_several_languages_keep_the_chunk_length_cap() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(4), silence(1), tone(4)])
    out = plan(samples, chunk_seconds=5)
    assert languages(out) == ["ar"] * 3 and all(s <= 5 for s in seconds(out))


def test_a_long_stretch_is_scored_on_its_middle_part() -> None:
    samples = tone(25, 880)
    lid = FakeLid()
    assert languages(plan(samples, lid)) == ["en"] and lid.calls == [10]
    lid = FakeLid()
    plan(samples, lid, lid=LidOptions(max_seconds=4))
    assert lid.calls == [4]


def test_min_seconds_decides_which_stretches_must_score_clearly() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(2.5, 660)])
    assert languages(plan(samples)) == ["ar", "en"]  # 2.5 s is long enough to trust +3
    assert languages(plan(samples, lid=LidOptions(min_seconds=3))) == ["ar"]


def test_short_seconds_decides_which_stretches_are_not_scored() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(1.5, 880)])
    lid = FakeLid()
    assert languages(plan(samples, lid, lid=LidOptions(short_seconds=2))) == ["ar"] and len(lid.calls) == 1


def test_sure_margin_decides_how_clear_a_short_score_must_be() -> None:
    samples = np.concatenate([tone(4), silence(1), tone(1.5, 660)])
    assert languages(plan(samples)) == ["ar"]
    assert languages(plan(samples, lid=LidOptions(sure_margin=2))) == ["ar", "en"]


def test_a_chosen_language_is_never_scored() -> None:
    samples = np.concatenate([tone(3), silence(1), tone(3, 880)])
    lid = FakeLid()
    assert languages(plan(samples, lid, language="ar")) == ["ar"] and lid.calls == []
    assert languages(plan(samples, lid, language="en", stretch_languages=())) == ["en"] and lid.calls == []


def test_one_configured_language_is_never_scored() -> None:
    samples = np.concatenate([tone(3), silence(1), tone(3, 880)])
    lid = FakeLid()
    assert languages(plan(samples, lid, languages=("en",), stretch_languages=())) == ["en"] and lid.calls == []


MODELS = os.environ.get("OMB_TEST_SPEECH_MODELS")
real = pytest.mark.skipif(not MODELS, reason="OMB_TEST_SPEECH_MODELS names a folder with both ONNX models")


@real
def test_silero_finds_no_speech_in_silence_or_noise() -> None:
    vad = Vad(Path(str(MODELS)) / "silero_vad.onnx", threads=1)
    noise = (0.3 * np.random.default_rng(0).standard_normal(3 * RATE)).astype(np.float32)
    samples = np.concatenate([silence(2), noise])
    probs = vad.probs(samples)
    assert len(probs) == -(-len(samples) // FRAME)
    assert plan_chunks(samples, vad, FakeLid(), SpeechOptions()) == []


@real
def test_the_language_model_scores_speechless_audio_without_failing() -> None:
    score = Lid(Path(str(MODELS)) / "voxlingua107.onnx", threads=4).score(np.concatenate([tone(2), silence(1)]))
    assert isinstance(score, float) and np.isfinite(score)
