"""The clip: 16 kHz mono PCM16 WAV only, decoded in memory with the stdlib `wave` module (no PyAV, whose wheel bundles
GPL codecs, and no temporary file). The only client already sends this format (SPEC.md, C flaw 2)."""

from __future__ import annotations

import io
import wave
from typing import Final

import numpy as np
from numpy.typing import NDArray

RATE: Final = 16000
_BYTES_PER_SECOND: Final = RATE * 2
_HEADER_SLACK: Final = 4096


class BadAudio(Exception):
    """Not a WAV file the reader can parse."""


class UnsupportedAudio(Exception):
    """A WAV file, but not 16 kHz mono PCM16."""


class TooLong(Exception):
    pass


def max_body_bytes(max_seconds: int) -> int:
    """The largest body a clip of `max_seconds` can be: its header, its samples and some slack. Node does the same."""
    return 44 + max_seconds * _BYTES_PER_SECOND + _HEADER_SLACK


def read_wav(data: bytes, max_seconds: int) -> NDArray[np.float32]:
    """The clip as float32 in [-1, 1). The length is checked from the header, before any sample is read."""
    try:
        with wave.open(io.BytesIO(data)) as w:
            if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (RATE, 1, 2):
                raise UnsupportedAudio
            if w.getnframes() > max_seconds * RATE:
                raise TooLong
            raw = w.readframes(w.getnframes())
    except wave.Error as e:
        # The module opens only PCM; another format (float, a-law, or either under WAVE_FORMAT_EXTENSIBLE) is a WAV
        # file that is not ours to read.
        if str(e).startswith(("unknown format", "unknown extended format")):
            raise UnsupportedAudio from e
        raise BadAudio from e
    except EOFError as e:
        raise BadAudio from e
    if len(raw) % 2:  # the data chunk was cut off mid-sample
        raise BadAudio
    return np.frombuffer(raw, "<i2").astype(np.float32) / np.float32(32768)


def to_wav(samples: NDArray[np.float32]) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return out.getvalue()
