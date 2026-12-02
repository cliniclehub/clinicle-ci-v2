"""The service on the real models and a real vLLM, with the model-eval clips (synthetic or public, no patient audio).

Opt-in and local only:

    OMB_TEST_STT_URL='http://127.0.0.1:8651/v1'
    OMB_TEST_STT_MODEL='cohere-transcribe-arabic'            (the default)
    OMB_TEST_SPEECH_MODELS='<folder with silero_vad.onnx and voxlingua107.onnx>'
    OMB_TEST_STT_CLIPS='~/model-eval/stt-set:~/model-eval/stt-mixed'    (folders with manifest.jsonl and clips/)

and skipped unless the server answers. The clips go up one at a time, and the server is not touched otherwise. The word
error rates are counted on folded words, so the bounds are loose wiring checks and not an evaluation.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest

np = pytest.importorskip("numpy")

from fastapi.testclient import TestClient  # noqa: E402

from clinicle_app.speech.audio import read_wav, to_wav  # noqa: E402
from clinicle_app.speech.models import Lid, Vad  # noqa: E402
from clinicle_app.speech.options import ServiceSettings  # noqa: E402
from clinicle_app.speech.service import create_app  # noqa: E402
from clinicle_app.speech.text import fold  # noqa: E402

STT_URL = (os.environ.get("OMB_TEST_STT_URL") or "").rstrip("/")
STT_MODEL = os.environ.get("OMB_TEST_STT_MODEL") or "cohere-transcribe-arabic"
MODELS = os.environ.get("OMB_TEST_SPEECH_MODELS") or ""
CLIPS = [Path(p).expanduser() for p in (os.environ.get("OMB_TEST_STT_CLIPS") or "").split(":") if p]
TOKEN = "live-test-token"  # noqa: S105


def _answers() -> bool:
    try:
        return bool(STT_URL and MODELS and CLIPS and httpx.get(f"{STT_URL}/models", timeout=5).is_success)
    except httpx.HTTPError:
        return False


pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(not _answers(), reason="needs the OMB_TEST_STT_* variables and a speech server"),
]


def clips(name: str, count: int) -> list[tuple[Path, str]]:
    """The first `count` clips of a set, as (file, reference text), from whichever folder has the set."""
    for folder in CLIPS:
        rows = [json.loads(line) for line in (folder / "manifest.jsonl").read_text(encoding="utf-8").splitlines()]
        found = [(folder / "clips" / r["file"], r["ref"]) for r in rows if r["set"] == name]
        if found:
            return found[:count]
    raise AssertionError(f"no clip set {name}")


def wer(reference: str, hypothesis: str) -> float:
    ref, hyp = fold(reference).split(), fold(hypothesis).split()
    row = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        prev, row[0] = row[0], i
        for j, h in enumerate(hyp, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (r != h))
    return row[-1] / max(len(ref), 1)


@pytest.fixture(scope="module")
def client() -> Iterator[TestClient]:
    folder = Path(MODELS)
    settings = ServiceSettings(
        token=TOKEN, vad_model=folder / "silero_vad.onnx", lid_model=folder / "voxlingua107.onnx"
    )
    app = create_app(settings, Vad(settings.vad_model), Lid(settings.lid_model))
    with TestClient(app) as c:
        yield c


def transcribe(client: TestClient, wav: bytes) -> dict[str, object]:
    options = {"language": "auto", "stt": {"url": STT_URL, "model": STT_MODEL}}
    response = client.post(
        "/v1/transcribe",
        content=wav,
        headers={
            "authorization": f"Bearer {TOKEN}",
            "content-type": "audio/wav",
            "x-clinicle-speech-options": json.dumps(options),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize(("name", "bound"), [("msa_fleurs", 0.10), ("english_fleurs", 0.10), ("mixed_between", 0.15)])
def test_the_mean_word_error_rate_stays_within_a_loose_bound(client: TestClient, name: str, bound: float) -> None:
    rates = [wer(ref, str(transcribe(client, path.read_bytes())["text"])) for path, ref in clips(name, 10)]
    assert sum(rates) / len(rates) <= bound


def test_clips_without_speech_give_at_most_one_non_empty_text(client: TestClient) -> None:
    texts = [str(transcribe(client, path.read_bytes())["text"]) for path, _ in clips("nospeech", 8)]
    assert sum(1 for t in texts if t.strip()) <= 1


def test_a_clip_past_thirty_seconds_goes_up_in_two_or_more_chunks(client: TestClient) -> None:
    samples = np.concatenate([read_wav(path.read_bytes(), 300) for path, _ in clips("msa_fleurs", 6)])
    assert len(samples) / 16000 > 30
    assert int(str(transcribe(client, to_wav(samples))["chunks"])) >= 2
