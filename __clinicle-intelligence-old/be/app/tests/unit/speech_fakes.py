"""Stand-ins for the speech models: generated audio, an energy VAD, and a language ID that reads a tone's pitch."""

from __future__ import annotations

import io
import wave

import numpy as np
from numpy.typing import NDArray

RATE = 16000
FRAME = 512


def tone(seconds: float, freq: float = 440.0) -> NDArray[np.float32]:
    t = np.arange(int(seconds * RATE)) / RATE
    return (0.5 * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def silence(seconds: float) -> NDArray[np.float32]:
    return np.zeros(int(seconds * RATE), np.float32)


def wav_bytes(samples: NDArray[np.float32], rate: int = RATE, channels: int = 1, width: int = 2) -> bytes:
    """A PCM WAV of the samples; `width` 1 writes 8-bit, `channels` 2 repeats the samples on both."""
    if width == 1:
        pcm = (np.clip(samples, -1, 1) * 127 + 128).astype(np.uint8)  # 8-bit WAV is unsigned
    else:
        pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        w.writeframes(np.repeat(pcm, channels).tobytes())
    return out.getvalue()


class EnergyVad:
    """Stands in for Silero, which does not call a pure tone speech: 1 per loud frame."""

    def probs(self, samples: NDArray[np.float32]) -> NDArray[np.float32]:
        padded = np.pad(samples, (0, -len(samples) % FRAME))
        rms = np.sqrt((padded.reshape(-1, FRAME) ** 2).mean(axis=1))
        return (rms > 0.01).astype(np.float32)


class FakeLid:
    """English-minus-Arabic score by the stretch's tone: 880 Hz is clearly English (+9), 660 Hz leans English but not
    clearly (+3), anything else is clearly Arabic (-9)."""

    def __init__(self) -> None:
        self.calls: list[float] = []

    def score(self, samples: NDArray[np.float32]) -> float:
        self.calls.append(len(samples) / RATE)
        spectrum = np.abs(np.fft.rfft(samples))
        freq = float(np.argmax(spectrum)) * RATE / len(samples)
        if abs(freq - 880) < 20:
            return 9.0
        return 3.0 if abs(freq - 660) < 20 else -9.0
