"""The two ONNX models, on CPU: Silero VAD (a speech probability per 512-sample frame) and VoxLingua107 language ID
narrowed to Arabic against English. The window sizes and class indexes are the models' contract, not settings."""

# onnxruntime ships no type stubs, so what it returns is unknown to pyright. Each call is cast where its result is used.
# pyright: reportMissingTypeStubs=false, reportUnknownMemberType=false, reportUnknownVariableType=false
# pyright: reportUnknownArgumentType=false

from __future__ import annotations

from pathlib import Path
from typing import Any, Final, cast

import numpy as np
import onnxruntime
from numpy.typing import NDArray

from .audio import RATE

FRAME: Final = 512  # Silero's window at 16 kHz (32 ms)
CONTEXT: Final = 64  # samples of the previous window Silero expects in front of each one
LID_CLASS: Final = {"ar": 3, "en": 20}  # class indexes in the VoxLingua107 model's lang_map.json


def _session(path: Path, threads: int) -> onnxruntime.InferenceSession:
    options = onnxruntime.SessionOptions()
    options.inter_op_num_threads, options.intra_op_num_threads = 1, threads
    return onnxruntime.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class Vad:
    """Silero VAD 6.3. `InferenceSession.run` is thread-safe, and the state here is per call."""

    def __init__(self, path: Path, threads: int = 1) -> None:
        self.session = _session(path, threads)

    def probs(self, samples: NDArray[np.float32]) -> NDArray[np.float32]:
        padded = np.pad(samples.astype(np.float32), (CONTEXT, -len(samples) % FRAME))
        state = np.zeros((2, 1, 128), np.float32)
        rate = np.array(RATE, np.int64)
        out: list[float] = []
        for i in range(0, len(padded) - CONTEXT, FRAME):
            window = padded[None, i : i + CONTEXT + FRAME]
            prob, state = cast("list[Any]", self.session.run(None, {"input": window, "state": state, "sr": rate}))
            out.append(float(prob[0, 0]))
        return np.array(out, np.float32)


class Lid:
    """VoxLingua107 ECAPA: raw 16 kHz audio in."""

    def __init__(self, path: Path, threads: int = 4) -> None:
        self.session = _session(path, threads)
        self.score(np.zeros(RATE, np.float32))  # the first run is slow; not on a user's request

    def score(self, samples: NDArray[np.float32]) -> float:
        """English minus Arabic: above 0 means English."""
        logits = cast("list[Any]", self.session.run(["logits"], {"audio": samples[None].astype(np.float32)}))[0][0]
        return float(logits[LID_CLASS["en"]] - logits[LID_CLASS["ar"]])
