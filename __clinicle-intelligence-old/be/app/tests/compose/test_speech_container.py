"""The speech service in its compose container, on the model-eval clips (synthetic or public, no patient audio), with
the STT engine that already runs on this box (SPEC.md C-31). Opt-in, besides OMB_TEST_COMPOSE_PROJECT:

    OMB_TEST_COMPOSE_STT_URL='http://host.docker.internal:8651/v1'   (the engine as the speech container reaches it)
    OMB_TEST_STT_CLIPS='~/model-eval/stt-set:~/model-eval/stt-mixed'

The clips go up one at a time, each from a client container on the project's network, as `omb` sends them. After them
the service's log holds none of the transcripts, none of the reference texts and not the token."""

import json
import os
import textwrap
from pathlib import Path

import pytest

from .conftest import container, docker, inspect, needs

STT_URL = os.environ.get("OMB_TEST_COMPOSE_STT_URL") or ""
STT_MODEL = os.environ.get("OMB_TEST_STT_MODEL") or "cohere-transcribe-arabic"
CLIPS = [Path(p).expanduser() for p in (os.environ.get("OMB_TEST_STT_CLIPS") or "").split(":") if p]

pytestmark = [
    pytest.mark.live,
    needs("speech"),
    pytest.mark.skipif(not (STT_URL and CLIPS), reason="needs OMB_TEST_COMPOSE_STT_URL and OMB_TEST_STT_CLIPS"),
]

# `omb`'s side: one WAV from stdin to http://speech:8000, the answer on stdout.
CLIENT = textwrap.dedent(
    """
    import sys, httpx
    response = httpx.post(
        "http://speech:8000/v1/transcribe",
        content=sys.stdin.buffer.read(),
        headers={
            "authorization": "Bearer " + sys.argv[1],
            "content-type": "audio/wav",
            "x-clinicle-speech-options": sys.argv[2],
        },
        timeout=120,
    )
    print(response.status_code, response.text)
    """
)


def clips(name: str, count: int) -> list[tuple[Path, str]]:
    for folder in CLIPS:
        rows = [json.loads(line) for line in (folder / "manifest.jsonl").read_text(encoding="utf-8").splitlines()]
        found = [(folder / "clips" / r["file"], r["ref"]) for r in rows if r["set"] == name]
        if found:
            return found[:count]
    raise AssertionError(f"no clip set {name}")


def test_the_speech_log_holds_no_transcript_reference_text_or_token():
    speech = container("speech")
    config = inspect(speech)
    token = next(v.split("=", 1)[1] for v in config["Config"]["Env"] if v.startswith("OMB_SPEECH_TOKEN="))
    network = next(iter(config["NetworkSettings"]["Networks"]))
    options = json.dumps({"language": "auto", "stt": {"url": STT_URL, "model": STT_MODEL}})
    sent = [*clips("msa_fleurs", 10), *clips("english_fleurs", 10), *clips("mixed_between", 8)]
    texts: list[str] = []

    for path, reference in sent:
        done = docker(
            "run",
            "--rm",
            "-i",
            "--network",
            network,
            "--entrypoint",
            "/opt/speech/app/.venv/bin/python",
            config["Config"]["Image"],
            "-I",
            "-c",
            CLIENT,
            token,
            options,
            stdin=path.read_bytes(),
        )
        status, _, body = done.stdout.decode().partition(" ")
        assert (done.returncode, status) == (0, "200"), done.stderr.decode() + body
        texts += [json.loads(body)["text"], reference]

    logs = docker("logs", speech)
    log = (logs.stdout + logs.stderr).decode()
    assert len(sent) == 28
    assert sum(1 for t in texts[::2] if t.strip()) >= 20  # the engine answered with words
    assert [t for t in texts if t.strip() and t.strip() in log] == []
    assert token not in log
