"""The speech service's option defaults (speech/options.py) against Node's `stt` defaults (stt-config.ts STT_DEFAULTS),
under D-3.2's names (SPEC.md C-4 test 27).

`provider` is Node's alone. `serviceUrl` and `engineUrl` come from Node's environment, so STT_DEFAULTS holds neither.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import pytest

from clinicle_app.speech.options import SpeechOptions

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("speech_defaults_driver.ts")


def _python_defaults() -> dict[str, Any]:
    d = SpeechOptions()
    return {
        "model": d.stt.model,
        "languages": list(d.languages),
        "defaultLanguage": d.language,
        "maxClipSeconds": d.max_seconds,
        "timeoutMs": d.timeout_ms,
        "chunkSeconds": d.chunk_seconds,
        "stretchLanguages": list(d.stretch_languages),
        "retries": d.retries,
        "runawayRatio": d.runaway_ratio,
        "splitMinSeconds": d.split_min_seconds,
        "mergeSeconds": d.merge_seconds,
        "tokensPerSecond": d.tokens_per_second,
        "tokensExtra": d.tokens_extra,
        "vad": {
            "threshold": d.vad.threshold,
            "endThreshold": d.vad.end_threshold,
            "minGapSeconds": d.vad.min_gap_seconds,
            "minSpeechSeconds": d.vad.min_speech_seconds,
            "padSeconds": d.vad.pad_seconds,
        },
        "lid": {
            "minSeconds": d.lid.min_seconds,
            "shortSeconds": d.lid.short_seconds,
            "sureMargin": d.lid.sure_margin,
            "maxSeconds": d.lid.max_seconds,
        },
        "repeats": {"charMax": d.repeats.char_max, "wordMax": d.repeats.word_max, "phraseMax": d.repeats.phrase_max},
        "phraseFilter": d.phrase_filter,
    }


def test_the_speech_defaults_are_nodes() -> None:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    with tempfile.TemporaryDirectory(prefix="omb-speech-defaults-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=120, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    defaults: dict[str, Any] = json.loads(result.stdout)
    assert defaults.pop("provider") == "local"
    assert defaults.pop("capWarningSeconds") == 15  # the browser's recording-cap warning: the service never reads it
    assert defaults.pop("livePauseMs") == 900  # the browser's live-text pause: the service never reads it
    assert defaults == _python_defaults()
