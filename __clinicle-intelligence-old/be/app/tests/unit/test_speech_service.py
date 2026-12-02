"""The speech service: its routes against the fake models and a fake vLLM behind httpx.MockTransport."""

# ruff: noqa: S105, S106  # the secrets here are made up

from __future__ import annotations

import builtins
import json
import logging
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

np = pytest.importorskip("numpy")

from fastapi.testclient import TestClient  # noqa: E402

from clinicle_app import __version__  # noqa: E402
from clinicle_app.speech import service  # noqa: E402
from clinicle_app.speech.options import ServiceSettings, SettingsError  # noqa: E402
from clinicle_app.speech.service import create_app  # noqa: E402

from .speech_fakes import EnergyVad, FakeLid, silence, tone, wav_bytes  # noqa: E402
from .test_speech_stt import FakeServer, field  # noqa: E402

TOKEN = "s3cret-token"
KEY = "engine-key"
STT = "http://stt:8000/v1"


def settings(**changes: object) -> ServiceSettings:
    return ServiceSettings(token=TOKEN, vad_model=Path("vad.onnx"), lid_model=Path("lid.onnx"), **changes)  # pyright: ignore[reportArgumentType]


def options(**changes: object) -> str:
    body: dict[str, object] = {"language": "auto", "stt": {"url": STT, "model": "cohere-transcribe-arabic"}}
    body.update(changes)
    return json.dumps(body)


def headers(opts: str | None = None, token: str | None = TOKEN, content_type: str = "audio/wav") -> dict[str, str]:
    out = {"content-type": content_type, "x-clinicle-speech-options": opts if opts is not None else options()}
    if token is not None:
        out["authorization"] = f"Bearer {token}"
    return out


def two_languages() -> bytes:
    """An Arabic stretch (440 Hz), a pause, an English one (880 Hz), a pause, an Arabic one."""
    gap = silence(1)
    return wav_bytes(np.concatenate([tone(2), gap, tone(2, 880), gap, tone(2)]))


@pytest.fixture
def server() -> FakeServer:
    return FakeServer(*[f" text {i}" for i in range(20)])


@pytest.fixture
def lid() -> FakeLid:
    return FakeLid()


@pytest.fixture
def client(server: FakeServer, lid: FakeLid) -> Iterator[TestClient]:
    app = create_app(settings(), EnergyVad(), lid, http_transport=httpx.MockTransport(server))
    with TestClient(app) as c:
        yield c


def post(client: TestClient, body: bytes, **kw: object) -> Any:  # httpx2's response where installed, else httpx's
    return client.post("/v1/transcribe", content=body, headers=headers(**kw))  # pyright: ignore[reportArgumentType]


def test_health_needs_no_token_and_says_what_it_speaks(client: TestClient) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {
        "ok": True,
        "service": "clinicle-speech",
        "version": __version__,
        "supportedLanguages": ["ar", "en"],
    }


@pytest.mark.parametrize("token", [None, "", "wrong", TOKEN + "x"])
def test_a_missing_or_wrong_bearer_is_401_and_nothing_goes_to_stt(
    client: TestClient, server: FakeServer, token: str | None
) -> None:
    response = post(client, two_languages(), token=token)
    assert response.status_code == 401
    assert response.json()["code"] == "speech.unauthorized" and TOKEN not in response.text
    assert server.requests == []


def test_the_auth_is_checked_before_the_options(client: TestClient) -> None:
    assert post(client, b"", opts="not json", token="wrong").status_code == 401


@pytest.mark.parametrize(
    ("opts", "param"),
    [
        ("not json", "options"),
        ('{"language":"auto","bogus":1,"stt":{"url":"http://s/v1","model":"m"}}', "bogus"),
        (options(language="fr"), "language"),
        (options(languages=["fr"]), "languages"),
        (options(chunkSeconds=33), "chunkSeconds"),
        (options(vad={"threshold": 0.4, "endThreshold": 0.5}), "vad.endThreshold"),
        (json.dumps({"language": "auto"}), "stt.url"),
        (options(stt={"url": "ftp://s/v1", "model": "m"}), "stt.url"),
    ],
)
def test_bad_options_are_400_with_the_field(client: TestClient, server: FakeServer, opts: str, param: str) -> None:
    response = post(client, two_languages(), opts=opts)
    assert response.status_code == 400
    assert response.json()["code"] == "speech.bad-options" and response.json()["errorParams"] == {"field": param}
    assert server.requests == []


def test_a_missing_options_header_is_400(client: TestClient) -> None:
    response = client.post(
        "/v1/transcribe",
        content=two_languages(),
        headers={"authorization": f"Bearer {TOKEN}", "content-type": "audio/wav"},
    )
    assert response.status_code == 400 and response.json()["errorParams"] == {"field": "options"}


def test_the_content_type_must_be_audio_wav(client: TestClient, server: FakeServer) -> None:
    response = post(client, two_languages(), content_type="audio/webm")
    assert response.status_code == 415 and response.json()["code"] == "speech.unsupported-audio"
    assert server.requests == []


@pytest.mark.parametrize(
    "body", [wav_bytes(tone(2), rate=48000), wav_bytes(tone(2), channels=2), wav_bytes(tone(2), width=1)]
)
def test_a_wav_that_is_not_16k_mono_pcm16_is_415(client: TestClient, server: FakeServer, body: bytes) -> None:
    assert post(client, body).status_code == 415
    assert server.requests == []


def test_garbage_is_400_bad_audio(client: TestClient, server: FakeServer) -> None:
    response = post(client, b"this is not a wav file")
    assert response.status_code == 400 and response.json()["code"] == "speech.bad-audio"
    assert server.requests == []


def test_a_clip_longer_than_max_seconds_is_413(client: TestClient, server: FakeServer) -> None:
    response = post(client, wav_bytes(tone(3)), opts=options(maxSeconds=2))
    assert response.status_code == 413
    assert response.json()["code"] == "speech.too-long" and response.json()["errorParams"] == {"maxSeconds": 2}
    assert server.requests == []


def test_a_body_over_the_byte_cap_is_413_by_its_content_length_and_by_its_bytes_read(
    client: TestClient, server: FakeServer
) -> None:
    big = b"\0" * 40_000  # the cap for one second is 44 + 32000 + 4096
    assert post(client, big, opts=options(maxSeconds=1)).status_code == 413  # content-length known
    streamed = client.post(
        "/v1/transcribe", content=iter([big[:20_000], big[20_000:]]), headers=headers(options(maxSeconds=1))
    )
    assert streamed.status_code == 413  # chunked, no content-length
    assert server.requests == []


def test_each_chunk_is_transcribed_in_its_language_and_the_answer_joins_them(
    client: TestClient, server: FakeServer, lid: FakeLid
) -> None:
    response = post(client, two_languages())
    assert response.status_code == 200
    assert response.json() == {
        "text": "text 0 text 1 text 2",
        "languages": ["ar", "en", "ar"],
        "seconds": 8.0,
        "chunks": 3,
    }
    assert sorted(field(r, "language") or "" for r in server.requests) == ["ar", "ar", "en"]
    assert {str(r.url) for r in server.requests} == {f"{STT}/audio/transcriptions"}
    assert {field(r, "model") for r in server.requests} == {"cohere-transcribe-arabic"}
    assert {field(r, "temperature") for r in server.requests} == {"0"}
    assert len(lid.calls) == 3


def test_a_chosen_language_is_used_for_every_chunk_without_language_id(
    client: TestClient, server: FakeServer, lid: FakeLid
) -> None:
    response = post(client, two_languages(), opts=options(language="en", stretchLanguages=[]))
    assert response.json()["languages"] == ["en"] and lid.calls == []  # one chunk: the stretches are one language
    response = post(client, two_languages(), opts=options(language="en"))
    assert response.json()["languages"] == ["en"] * 3 and lid.calls == []  # a chunk per stretch by default


def test_the_key_header_reaches_the_engine_as_a_bearer(client: TestClient, server: FakeServer) -> None:
    client.post("/v1/transcribe", content=wav_bytes(tone(2)), headers={**headers(), "x-clinicle-stt-key": KEY})
    post(client, wav_bytes(tone(2)))
    assert server.requests[0].headers["authorization"] == f"Bearer {KEY}"
    assert "authorization" not in server.requests[1].headers


def test_no_speech_sends_nothing_to_stt(client: TestClient, server: FakeServer) -> None:
    response = post(client, wav_bytes(silence(3)))
    assert response.status_code == 200
    assert response.json() == {"text": "", "languages": [], "seconds": 3.0, "chunks": 0} and server.requests == []


def test_the_invented_phrase_filter_drops_only_the_invented_chunk_and_can_be_turned_off(lid: FakeLid) -> None:
    def run(opts: str) -> str:
        server = FakeServer("hello there", " ضوضاء", "good bye")
        app = create_app(settings(), EnergyVad(), lid, http_transport=httpx.MockTransport(server))
        with TestClient(app) as c:
            return post(c, two_languages(), opts=opts).json()["text"]

    assert run(options()) == "hello there good bye"
    assert run(options(phraseFilter=False)) == "hello there ضوضاء good bye"


def test_the_lists_folder_replaces_the_bundled_phrases(tmp_path: Path, lid: FakeLid) -> None:
    (tmp_path / "invented_phrases.txt").write_text("= hello there\n", encoding="utf-8")
    server = FakeServer("hello there", " ضوضاء", "good bye")
    app = create_app(settings(lists_dir=tmp_path), EnergyVad(), lid, http_transport=httpx.MockTransport(server))
    with TestClient(app) as c:
        assert post(c, two_languages()).json()["text"] == "ضوضاء good bye"


@pytest.mark.parametrize(
    ("answer", "status", "code", "params"),
    [
        (httpx.ConnectError("refused"), 503, "speech.stt-unavailable", None),
        (500, 502, "speech.stt-failed", {"status": 500}),
        (404, 502, "speech.stt-failed", {"status": 404}),
    ],
)
def test_stt_failures_have_their_own_codes(
    lid: FakeLid, answer: Exception | int, status: int, code: str, params: dict[str, int] | None
) -> None:
    app = create_app(
        settings(), EnergyVad(), lid, http_transport=httpx.MockTransport(FakeServer(answer, answer, answer))
    )
    with TestClient(app) as c:
        response = post(c, wav_bytes(tone(2)))
    assert response.status_code == status and response.json()["code"] == code
    assert response.json().get("errorParams") == params and "boom" not in response.text


def test_a_reply_without_text_is_502(lid: FakeLid) -> None:
    app = create_app(
        settings(), EnergyVad(), lid, http_transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"x": 1}))
    )
    with TestClient(app) as c:
        response = post(c, wav_bytes(tone(2)))
    assert response.status_code == 502 and response.json()["errorParams"] == {"status": 200}


def test_a_slow_engine_is_504_after_timeout_ms(lid: FakeLid) -> None:
    import asyncio

    async def slow(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(30)
        return httpx.Response(200, json={"text": "late"})

    app = create_app(settings(), EnergyVad(), lid, http_transport=httpx.MockTransport(slow))
    with TestClient(app) as c:
        response = post(c, wav_bytes(tone(2)), opts=options(timeoutMs=1000))
    assert response.status_code == 504 and response.json()["code"] == "speech.timeout"


def test_nothing_is_written_to_disk(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    def no(*args: object, **kwargs: object) -> object:
        raise AssertionError("wrote to disk")

    real_open = builtins.open

    def guarded_open(file: object, mode: str = "r", *args: object, **kwargs: object) -> object:
        if set(mode) & set("wax+"):
            no()
        return real_open(file, mode, *args, **kwargs)  # pyright: ignore[reportCallIssue, reportArgumentType]

    for name in ("SpooledTemporaryFile", "NamedTemporaryFile", "mkstemp"):
        monkeypatch.setattr(tempfile, name, no)
    monkeypatch.setattr(builtins, "open", guarded_open)

    assert post(client, two_languages()).status_code == 200


def test_the_log_holds_no_text_key_token_or_options(client: TestClient, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    opts = options(stt={"url": STT, "model": "secret-model-name"})
    client.post("/v1/transcribe", content=two_languages(), headers={**headers(opts), "x-clinicle-stt-key": KEY})
    post(client, b"garbage", token="wrong")
    log = caplog.text
    assert "text 0" not in log and KEY not in log and TOKEN not in log and "secret-model-name" not in log
    assert "200" in log and "401" in log  # one line per request


def test_the_service_refuses_an_empty_token_or_a_missing_model(tmp_path: Path) -> None:
    (tmp_path / "silero_vad.onnx").write_bytes(b"x")
    (tmp_path / "voxlingua107.onnx").write_bytes(b"x")
    env = {
        "OMB_SPEECH_TOKEN": TOKEN,
        "OMB_SPEECH_VAD_MODEL": str(tmp_path / "silero_vad.onnx"),
        "OMB_SPEECH_LID_MODEL": str(tmp_path / "voxlingua107.onnx"),
    }
    ok = ServiceSettings.from_environ(env)
    assert (ok.token, ok.host, ok.port, ok.vad_threads, ok.lid_threads, ok.lists_dir) == (
        TOKEN,
        "127.0.0.1",
        8000,
        1,
        4,
        None,
    )
    for bad in (
        {"OMB_SPEECH_TOKEN": ""},
        {"OMB_SPEECH_VAD_MODEL": str(tmp_path / "gone.onnx")},
        {"OMB_SPEECH_PORT": "x"},
    ):
        with pytest.raises(SettingsError):
            ServiceSettings.from_environ({**env, **bad})
    with pytest.raises(SettingsError):
        ServiceSettings.from_environ({k: v for k, v in env.items() if k != "OMB_SPEECH_TOKEN"})


def test_main_exits_2_with_a_message_when_the_settings_are_wrong(capsys: pytest.CaptureFixture[str]) -> None:
    assert service.main({}) == 2
    assert "OMB_SPEECH_TOKEN" in capsys.readouterr().err


def test_main_exits_2_when_a_model_does_not_load(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "m.onnx").write_bytes(b"not a model")
    env = {
        "OMB_SPEECH_TOKEN": TOKEN,
        "OMB_SPEECH_VAD_MODEL": str(tmp_path / "m.onnx"),
        "OMB_SPEECH_LID_MODEL": str(tmp_path / "m.onnx"),
    }
    assert service.main(env) == 2
    assert "model" in capsys.readouterr().err


def test_the_stt_client_ignores_proxy_settings_in_the_environment(
    monkeypatch: pytest.MonkeyPatch, lid: FakeLid
) -> None:
    """Node judged stt.url and nothing else (S-1): a proxy from the environment would be a hop nobody checked."""
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.example:3128")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example:3128")
    monkeypatch.setenv("ALL_PROXY", "http://proxy.example:3128")
    made: list[httpx.AsyncClient] = []

    class Recorded(httpx.AsyncClient):
        def __init__(self, **kw: object) -> None:
            super().__init__(**kw)  # pyright: ignore[reportArgumentType]
            made.append(self)

    monkeypatch.setattr(service.httpx, "AsyncClient", Recorded)
    with TestClient(create_app(settings(), EnergyVad(), lid)):
        (http,) = made
        for url in (f"{STT}/audio/transcriptions", "https://stt.example/v1/audio/transcriptions"):
            assert http._transport_for_url(httpx.URL(url)) is http._transport  # pyright: ignore[reportPrivateUsage]
