"""The call to the vLLM server, against a fake behind httpx.MockTransport."""

from __future__ import annotations

import asyncio
import builtins
import io
import re
import tempfile
import wave
from collections.abc import Callable, Sequence

import httpx
import pytest

np = pytest.importorskip("numpy")

from clinicle_app.speech.options import SpeechOptions, SttTarget  # noqa: E402
from clinicle_app.speech.pipeline import max_tokens  # noqa: E402
from clinicle_app.speech.stt import SttClient, SttFailed, SttUnavailable  # noqa: E402

from .speech_fakes import RATE, tone  # noqa: E402

TARGET = SttTarget("http://stt:8000/v1", "cohere-transcribe-arabic")
Answer = str | int | Exception


class FakeServer:
    """Answers /audio/transcriptions with scripted texts; an exception is raised and a number is an error status."""

    def __init__(self, *answers: Answer) -> None:
        self.answers = list(answers)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            return httpx.Response(answer, json={"error": "boom"})
        return httpx.Response(200, json={"text": answer})


def field(request: httpx.Request, name: str) -> str | None:
    match = re.search(rb'name="%s"\r\n\r\n([^\r]*)' % name.encode(), request.content)
    return match and match.group(1).decode()


def wav_seconds(request: httpx.Request) -> float:
    """Length of the WAV file inside a multipart request."""
    start = request.content.index(b"RIFF")
    size = int.from_bytes(request.content[start + 4 : start + 8], "little")
    with wave.open(io.BytesIO(request.content[start : start + 8 + size])) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (RATE, 1, 2)
        return w.getnframes() / RATE


def run(
    handler: Callable[[httpx.Request], httpx.Response] | Callable[[httpx.Request], object],
    parts: Sequence[tuple[object, str]],
    target: SttTarget = TARGET,
    key: str | None = None,
    options: SpeechOptions | None = None,
) -> list[str]:
    async def go() -> list[str]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:  # pyright: ignore[reportArgumentType]
            return await SttClient(http).transcribe(parts, target, key, options or SpeechOptions())  # pyright: ignore[reportArgumentType]

    return asyncio.run(go())


def test_each_chunk_goes_up_as_a_wav_with_its_language_and_a_capped_token_budget() -> None:
    server = FakeServer(" مرحبا بكم", " the patient")

    texts = run(server, [(tone(4), "ar"), (tone(3), "en")])

    assert texts == [" مرحبا بكم", " the patient"]
    assert [str(r.url) for r in server.requests] == ["http://stt:8000/v1/audio/transcriptions"] * 2
    assert [field(r, "language") for r in server.requests] == ["ar", "en"]
    assert [field(r, "model") for r in server.requests] == ["cohere-transcribe-arabic"] * 2
    assert [field(r, "temperature") for r in server.requests] == ["0", "0"]
    lengths = [wav_seconds(r) for r in server.requests]
    assert lengths == [4.0, 3.0]
    assert [int(field(r, "max_completion_tokens") or 0) for r in server.requests] == [
        max_tokens(s, 12, 10) for s in lengths
    ]


def test_the_token_budget_and_model_come_from_the_request() -> None:
    server = FakeServer("a")
    run(
        server,
        [(tone(2), "ar")],
        SttTarget("http://x/v1/", "other"),
        options=SpeechOptions(tokens_per_second=5, tokens_extra=1),
    )
    request = server.requests[0]
    assert str(request.url) == "http://x/v1/audio/transcriptions"
    assert field(request, "model") == "other" and field(request, "max_completion_tokens") == "11"


def test_the_key_is_sent_as_a_bearer_and_otherwise_no_authorization_is_sent() -> None:
    server = FakeServer("a", "b")
    run(server, [(tone(1), "ar")], key="secret")
    run(server, [(tone(1), "ar")])
    assert server.requests[0].headers["authorization"] == "Bearer secret"
    assert "authorization" not in server.requests[1].headers


def test_no_chunks_send_no_request() -> None:
    server = FakeServer()
    assert run(server, []) == [] and server.requests == []


@pytest.mark.parametrize("answer", [httpx.ConnectError("refused"), httpx.ReadTimeout("slow")])
def test_an_unreachable_or_slow_server_is_unavailable(answer: Exception) -> None:
    server = FakeServer(answer, answer)  # the chunk is sent again once, and then it gives up
    with pytest.raises(SttUnavailable):
        run(server, [(tone(1), "ar")])
    assert len(server.requests) == 2


@pytest.mark.parametrize("status", [500, 404, 401])
def test_a_failing_reply_is_failed_with_its_status_and_without_its_body(status: int) -> None:
    server = FakeServer(status, status)  # the chunk is sent again once, and then it gives up
    with pytest.raises(SttFailed) as caught:
        run(server, [(tone(1), "ar")])
    assert caught.value.status == status and "boom" not in str(caught.value) and len(server.requests) == 2


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(200, json={"nope": 1}),
        httpx.Response(200, json={"text": 5}),
        httpx.Response(200, json=["x"]),
        httpx.Response(200, content=b"<html>"),
    ],
)
def test_a_reply_without_text_is_failed(response: httpx.Response) -> None:
    with pytest.raises(SttFailed) as caught:
        run(lambda request: response, [(tone(1), "ar")], options=SpeechOptions(retries=0))
    assert caught.value.status == 200


def test_when_one_chunk_fails_its_siblings_are_cancelled() -> None:
    cancelled: list[bool] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        if field(request, "language") == "en":
            return httpx.Response(500, json={})
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.append(True)
            raise
        return httpx.Response(200, json={"text": "late"})

    with pytest.raises(SttFailed):
        run(handler, [(tone(1), "ar"), (tone(1), "en")])
    assert cancelled == [True]


def test_nothing_is_written_to_disk(monkeypatch: pytest.MonkeyPatch) -> None:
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

    assert run(FakeServer("ok"), [(tone(1), "ar")]) == ["ok"]


@pytest.mark.parametrize("first", [500, httpx.ConnectError("refused")])
def test_a_failed_chunk_is_sent_again_once_and_the_second_answer_is_used(first: Answer) -> None:
    server = FakeServer(first, "good")
    assert run(server, [(tone(1), "ar")]) == ["good"]
    assert len(server.requests) == 2


def test_the_number_of_retries_is_an_option() -> None:
    assert run(FakeServer(500, 500, "late"), [(tone(1), "ar")], options=SpeechOptions(retries=2)) == ["late"]
    server = FakeServer(500, "never")
    with pytest.raises(SttFailed):
        run(server, [(tone(1), "ar")], options=SpeechOptions(retries=0))
    assert len(server.requests) == 1


def test_only_the_failed_chunk_is_sent_again() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        calls[field(request, "language") or ""] += 1
        if field(request, "language") == "en" and calls["en"] == 1:
            return httpx.Response(500, json={})
        return httpx.Response(200, json={"text": field(request, "language")})

    calls = {"ar": 0, "en": 0}
    assert run(handler, [(tone(1), "ar"), (tone(1), "en")]) == ["ar", "en"]
    assert calls == {"ar": 1, "en": 2}


RUNAWAY = "ه" * 120  # a held letter, which collapse_repeats cuts to one


def with_gap_at(first: float, gap: float, last: float) -> object:
    return np.concatenate([tone(first), np.zeros(int(gap * RATE), np.float32), tone(last)])  # pyright: ignore[reportUnknownMemberType]


def test_a_runaway_chunk_is_sent_again_split_in_two_at_its_quietest_point() -> None:
    server = FakeServer(RUNAWAY, " the first half", " and the second")
    texts = run(server, [(with_gap_at(2.1, 0.3, 1.6), "en")])  # 4.0 s, the pause is at 2.1 to 2.4 s
    assert texts == ["the first half and the second"]
    first, second = (wav_seconds(r) for r in server.requests[1:])
    assert 2.1 <= first <= 2.4 and first + second == pytest.approx(4.0, abs=0.001)
    assert [field(r, "language") for r in server.requests] == ["en"] * 3


def test_a_runaway_is_split_only_once() -> None:
    server = FakeServer(RUNAWAY, RUNAWAY, " ok")
    assert run(server, [(with_gap_at(2.1, 0.3, 1.6), "en")]) == [f"{RUNAWAY} ok"]
    assert len(server.requests) == 3


def test_a_failed_half_of_a_split_is_sent_again_too() -> None:
    server = FakeServer(RUNAWAY, 500, "one", "two")
    assert run(server, [(with_gap_at(2.1, 0.3, 1.6), "en")]) == ["one two"]


def test_no_retries_means_no_split() -> None:
    server = FakeServer(RUNAWAY)
    assert run(server, [(tone(4), "en")], options=SpeechOptions(retries=0)) == [RUNAWAY]
    assert len(server.requests) == 1


def test_text_that_merely_repeats_a_little_is_not_a_runaway() -> None:
    server = FakeServer("no no no no no no, the patient said no")
    run(server, [(tone(4), "en")])
    assert len(server.requests) == 1


def test_a_half_that_fails_after_a_split_keeps_the_first_answer() -> None:
    """The split is a second try, not a new failure: the clip's other chunks and this chunk's first text stay."""
    server = FakeServer(RUNAWAY, 500, 500)
    assert run(server, [(with_gap_at(2.1, 0.3, 1.6), "en")]) == [RUNAWAY]
    assert len(server.requests) == 3


def test_how_much_shrinking_is_a_runaway_and_the_shortest_chunk_to_split_are_options() -> None:
    repeated = "no no no no no no, the patient said no"  # collapses to 26 of 38 characters
    server = FakeServer(repeated)
    run(server, [(tone(4), "en")])
    assert len(server.requests) == 1
    server = FakeServer(repeated, "one", "two")
    assert run(server, [(tone(4), "en")], options=SpeechOptions(runaway_ratio=0.9)) == ["one two"]
    server = FakeServer(RUNAWAY)
    assert run(server, [(tone(4), "en")], options=SpeechOptions(runaway_ratio=0)) == [RUNAWAY]
    server = FakeServer(RUNAWAY)
    assert run(server, [(tone(4), "en")], options=SpeechOptions(split_min_seconds=5)) == [RUNAWAY]
    assert len(server.requests) == 1
