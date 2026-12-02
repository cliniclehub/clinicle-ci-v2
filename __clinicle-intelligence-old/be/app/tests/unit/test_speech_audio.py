"""The clip as the service reads it: 16 kHz mono PCM16 WAV only, in memory, under a length cap."""

from __future__ import annotations

import io
import struct
import wave

import pytest

np = pytest.importorskip("numpy")

from clinicle_app.speech.audio import (  # noqa: E402
    BadAudio,
    TooLong,
    UnsupportedAudio,
    max_body_bytes,
    read_wav,
    to_wav,
)

from .speech_fakes import RATE, silence, tone, wav_bytes  # noqa: E402


def peak_hz(samples: object) -> float:
    spectrum = np.abs(np.fft.rfft(samples))
    return float(np.fft.rfftfreq(len(samples), 1 / RATE)[spectrum.argmax()])  # pyright: ignore[reportArgumentType]


def float_wav(samples: object) -> bytes:
    """A 32-bit float WAV (format tag 3), which the stdlib `wave` module refuses to open."""
    data = np.asarray(samples, "<f4").tobytes()
    fmt = struct.pack("<HHIIHH", 3, 1, RATE, RATE * 4, 4, 32)
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(data)) + data
    return b"RIFF" + struct.pack("<I", len(body)) + body


def extensible_float_wav(samples: object) -> bytes:
    """A 32-bit float WAV under WAVE_FORMAT_EXTENSIBLE (tag 0xFFFE, SubFormat IEEE float), as DAWs and some Web Audio
    encoders write it."""
    data = np.asarray(samples, "<f4").tobytes()
    guid = struct.pack("<IHH", 3, 0x0000, 0x0010) + bytes.fromhex("800000aa00389b71")
    fmt = struct.pack("<HHIIHHHHI", 0xFFFE, 1, RATE, RATE * 4, 4, 32, 22, 32, 0x4) + guid
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(data)) + data
    return b"RIFF" + struct.pack("<I", len(body)) + body


def test_a_16k_mono_pcm16_file_reads_as_float32_of_the_right_length() -> None:
    samples = read_wav(wav_bytes(tone(1.0)), max_seconds=10)
    assert samples.dtype == np.float32 and samples.ndim == 1
    assert len(samples) == RATE
    assert abs(peak_hz(samples) - 440) < 5
    assert 0.45 < float(np.abs(samples).max()) < 0.55


def test_an_empty_clip_reads_as_no_samples() -> None:
    assert len(read_wav(wav_bytes(silence(0)), max_seconds=10)) == 0


@pytest.mark.parametrize(
    "data",
    [
        wav_bytes(tone(0.5), channels=2),
        wav_bytes(tone(0.5), rate=48000),
        wav_bytes(tone(0.5), width=1),
        float_wav(tone(0.5)),
        extensible_float_wav(tone(0.5)),
    ],
    ids=["stereo", "48 kHz", "8-bit", "float", "extensible float"],
)
def test_any_other_format_is_unsupported(data: bytes) -> None:
    with pytest.raises(UnsupportedAudio):
        read_wav(data, max_seconds=10)


@pytest.mark.parametrize(
    "data",
    [b"not audio at all" * 100, b"", wav_bytes(tone(0.5))[:30], wav_bytes(tone(0.5))[:-1]],
    ids=["text", "empty", "cut header", "cut mid-sample"],
)
def test_what_is_not_a_wav_file_is_bad_audio(data: bytes) -> None:
    with pytest.raises(BadAudio):
        read_wav(data, max_seconds=10)


def test_a_clip_over_the_length_cap_is_too_long() -> None:
    assert len(read_wav(wav_bytes(tone(2.0)), max_seconds=2)) == 2 * RATE
    with pytest.raises(TooLong):
        read_wav(wav_bytes(tone(2.1)), max_seconds=2)


def test_the_header_cannot_make_the_reader_allocate_more_than_the_cap() -> None:
    data = bytearray(wav_bytes(tone(0.5)))
    data[40:44] = struct.pack("<I", 0xFFFFFFF0)  # the data chunk claims 4 GB
    with pytest.raises(TooLong):
        read_wav(bytes(data), max_seconds=10)


def test_the_byte_cap_follows_the_length() -> None:
    assert max_body_bytes(1) == 44 + 32000 + 4096
    assert max_body_bytes(300) == 44 + 300 * 32000 + 4096
    assert len(wav_bytes(tone(2.0))) <= max_body_bytes(2)


def test_to_wav_writes_16k_mono_pcm16_and_clips() -> None:
    samples = np.concatenate([tone(0.5), np.array([3.0, -3.0], np.float32)])
    data = to_wav(samples)
    with wave.open(io.BytesIO(data)) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (RATE, 1, 2)
        assert w.getnframes() == len(samples)
    back = read_wav(data, max_seconds=10)
    assert abs(float(back[-2]) - 1.0) < 1e-3 and abs(float(back[-1]) + 1.0) < 1e-3
    assert abs(peak_hz(back[: RATE // 2]) - 440) < 5
