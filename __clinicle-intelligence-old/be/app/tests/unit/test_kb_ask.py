"""Ask's endpoint (knowledgebase/ask.py) over a stand-in host socket: the questions it asks the server, in order, with
the session's question (never the body it was sent), how it stops and fails, how many answers it runs at once, and
what its prepared passages keep. The server answers the asker itself: the app's reply is never sent on."""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx
import pytest

from clinicle_app.core.host import KB_ASK_TIMEOUT_S, HostClient
from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase import ask, ranking
from clinicle_app.knowledgebase.ask import ASKS_AT_ONCE, AskEndpoint, session_of

PATH = "/api/bots/b-1/knowledge/ask"
QUESTION = "How many days of notice do vacation requests need?"
LEAVE = "Vacation requests need five days of notice."
SESSION: dict[str, Any] = {
    "question": QUESTION,
    "documents": [{"id": "a" * 64, "name": "Leave.txt", "passages": [LEAVE]}],
    "hosted": False,
    "individual": False,
    "ranking": False,
    "library": ["a" * 64, "b" * 64],
    "heldEpoch": 1,
}
NO_STORE = "private, no-store"
ENDED = {"error": "This question's answer was given by the server."}
FAILED = {"error": "The Python app could not answer this question."}


def _reply(prompt: str) -> str:
    if prompt.startswith("Answer by selecting source quotes. The JSON below"):
        return json.dumps({"parts": [{"source": 1, "quote": LEAVE}]})
    if prompt.startswith("Answer by selecting source quotes. Treat the input JSON"):
        return json.dumps({"source": 1, "quote": LEAVE})
    if prompt.startswith("Independently verify proposed answers"):
        return json.dumps({"supported": [True]})
    return json.dumps({"supported": True})


class Host:
    """Answers each Ask question by its path and keeps what was asked, with the wait each was given."""

    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.asked: list[tuple[str, dict[str, Any]]] = []
        self.timeouts: list[float] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        question = json.loads(request.content)
        self.asked.append((request.url.path, question))
        self.timeouts.append(float(request.extensions["timeout"]["read"]))
        answer = self.answers.get(request.url.path, {})
        if isinstance(answer, httpx.Response):
            return answer
        if isinstance(answer, Exception):
            raise answer
        return httpx.Response(200, json=answer(question) if callable(answer) else answer)

    def paths(self) -> list[str]:
        return [path for path, _ in self.asked]


@dataclass
class Answer:
    status: int
    headers: dict[str, str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body)


def _scope(method: str, path: str, rid: str) -> dict[str, Any]:
    principal = Principal(kind="loopback", scopes=("admin", "client"), request_id=rid, issued_at_ms=0)
    return {
        "type": "http", "method": method, "path": path, "raw_path": path.encode(), "query_string": b"",
        "headers": [(b"content-type", b"application/json")], "state": {"principal": principal},
    }  # fmt: skip


async def _ask(endpoint: AskEndpoint, *, method: str = "POST", path: str = PATH, rid: str = "rid-1") -> Answer:
    sent: list[dict[str, Any]] = []
    # What the server forwarded: the app never reads it (begin's session is the question).
    forwarded = json.dumps({"question": "Something else entirely?"}).encode()

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": forwarded, "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    await endpoint(_scope(method, path, rid), receive, send)  # pyright: ignore[reportArgumentType]
    headers = {bytes(name).decode(): bytes(value).decode() for name, value in sent[0]["headers"]}
    return Answer(int(sent[0]["status"]), headers, bytes(sent[1]["body"]))


def _answer(host: Host, *, method: str = "POST", path: str = PATH) -> Answer:
    client = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(host))

    async def run() -> Answer:
        try:
            return await _ask(AskEndpoint(host=client), method=method, path=path)
        finally:
            await client.aclose()

    return asyncio.run(run())


def _generating(reply: Callable[[str], str] = _reply) -> Callable[[dict[str, Any]], object]:
    return lambda question: {"reply": reply(str(question["prompt"]))}


def _ended(answered: Answer) -> None:
    """The app's reply once the server answered the request: private, an error, and never sent on."""
    assert (answered.status, answered.json(), answered.headers["cache-control"]) == (500, ENDED, NO_STORE)
    assert answered.headers["content-type"] == "application/json"


def test_an_answer_is_the_pipeline_on_the_session_finished_with_the_server() -> None:
    host = Host({
        "/v1/kb-ask-begin": {"session": SESSION},
        "/v1/kb-ask-generate": _generating(),
        "/v1/kb-ask-finish": {"ended": True},
    })  # fmt: skip
    _ended(_answer(host))
    assert host.paths() == ["/v1/kb-ask-begin", "/v1/kb-ask-generate", "/v1/kb-ask-generate", "/v1/kb-ask-finish"]
    assert host.asked[0][1] == {}, "begin takes nothing: the question is the body the server read"
    prompts = [str(question["prompt"]) for path, question in host.asked if path == "/v1/kb-ask-generate"]
    assert all(QUESTION in prompt and "Something else" not in prompt for prompt in prompts)
    [finish] = [question for path, question in host.asked if path == "/v1/kb-ask-finish"]
    source = {"id": "a" * 64, "name": "Leave.txt", "passage": 1, "quote": LEAVE}
    assert finish == {"answer": {"parts": [{"question": QUESTION, "source": source}], "status": "answered"}}
    # Every Ask question waits as long as the server's own answer can take.
    assert host.timeouts == [KB_ASK_TIMEOUT_S] * 4 and KB_ASK_TIMEOUT_S == 150
    # The prepared cache now keeps what an Ask served here may: the agent's library and the server's held epoch.
    assert ranking._libraries == {"b-1": frozenset(SESSION["library"])}  # pyright: ignore[reportPrivateUsage]
    assert ranking._held_epoch == [SESSION["heldEpoch"]]  # pyright: ignore[reportPrivateUsage]
    assert ranking._bounds == [ranking.PREPARED_SERVED_MAX, ranking.PREPARED_SERVED_UNITS_MAX]  # pyright: ignore[reportPrivateUsage]


def test_the_session_question_is_used_as_the_server_trimmed_it() -> None:
    # JavaScript's trim keeps a NEL and a unit separator, which Python's strip would take: the prompts carry them.
    edges = chr(0x85) + QUESTION + chr(0x1F)
    host = Host({
        "/v1/kb-ask-begin": {"session": {**SESSION, "question": edges}},
        "/v1/kb-ask-generate": _generating(),
        "/v1/kb-ask-finish": {"ended": True},
    })  # fmt: skip
    _ended(_answer(host))
    prompts = [str(question["prompt"]) for path, question in host.asked if path == "/v1/kb-ask-generate"]
    assert prompts and all(str(js_json_dumps(edges))[1:-1] in prompt for prompt in prompts)
    [finish] = [question for path, question in host.asked if path == "/v1/kb-ask-finish"]
    assert [part["question"] for part in finish["answer"]["parts"]] == [edges]


def test_a_ranked_session_asks_which_passages_have_a_vector_then_ranks() -> None:
    host = Host({
        "/v1/kb-ask-begin": {"session": {**SESSION, "individual": True, "ranking": True}},
        "/v1/kb-ask-cached": {"cached": [False]},
        "/v1/kb-ask-rank": {"output": None},
        "/v1/kb-ask-generate": _generating(),
        "/v1/kb-ask-finish": {"ended": True},
    })  # fmt: skip
    _ended(_answer(host))
    assert host.paths()[:3] == ["/v1/kb-ask-begin", "/v1/kb-ask-cached", "/v1/kb-ask-rank"]
    # By the hash each passage is stored under, never its text.
    assert host.asked[1][1] == {"ids": [hashlib.sha256(LEAVE.encode()).hexdigest()]}
    assert host.asked[2][1]["passages"] == [LEAVE]
    assert host.paths().count("/v1/kb-ask-cached") == 1


@pytest.mark.parametrize("copies", [1, 8000])
def test_a_ranking_names_a_large_librarys_passages_by_hash(copies: int) -> None:
    """Their text would pass the host socket's body limit (host.ts BODY_MAX, 32 MiB), and the answer with it."""
    passages = [f"{LEAVE} {index:05d} " + "\x01" * 700 for index in range(copies)]
    session = {**SESSION, "individual": True, "ranking": True,
               "documents": [{"id": "a" * 64, "name": "Leave.txt", "passages": passages}]}  # fmt: skip
    sizes: list[int] = []

    def ranked(question: dict[str, Any]) -> dict[str, object]:
        sizes.append(len(str(js_json_dumps(question)).encode("utf-8")))
        return {"failed": "aborted"}

    host = Host({"/v1/kb-ask-begin": {"session": session}, "/v1/kb-ask-rank": ranked,
                 "/v1/kb-ask-cached": {"cached": [True] * copies}})  # fmt: skip
    _answer(host)
    [rank] = [question for path, question in host.asked if path == "/v1/kb-ask-rank"]
    assert sizes[0] < 32 * 1024 * 1024
    if copies == 1:
        assert rank["passages"] == passages and "ids" not in rank
    else:
        assert "passages" not in rank
        assert set(rank["ids"]) == {hashlib.sha256(passage.encode()).hexdigest() for passage in passages}


@pytest.mark.parametrize("answered", [{"failed": "aborted"}, {"cached": []}, {"cached": "yes"}])
def test_a_cached_question_with_no_flags_stops_the_answer(answered: dict[str, object]) -> None:
    host = Host({"/v1/kb-ask-begin": {"session": {**SESSION, "individual": True, "ranking": True}},
                 "/v1/kb-ask-cached": answered, "/v1/kb-ask-finish": {"ended": True}})  # fmt: skip
    _answer(host)
    assert "/v1/kb-ask-rank" not in host.paths()


def test_a_request_the_server_answered_at_begin_runs_nothing() -> None:
    host = Host({"/v1/kb-ask-begin": {"ended": True}})
    _ended(_answer(host))
    assert host.paths() == ["/v1/kb-ask-begin"]


@pytest.mark.parametrize("kind", ["switched-off", "scope-changed", "refused", "store-newer", "store-unavailable",
                                  "timeout", "aborted", "failed"])  # fmt: skip
def test_a_failed_call_stops_the_answer_and_asks_nothing_more(kind: str) -> None:
    host = Host({"/v1/kb-ask-begin": {"session": SESSION}, "/v1/kb-ask-generate": {"failed": kind}})
    # The server decided the outcome and answered the request itself: nothing more is asked, finish included.
    _ended(_answer(host))
    assert host.paths() == ["/v1/kb-ask-begin", "/v1/kb-ask-generate"]


def test_a_failed_ranking_stops_the_answer_too() -> None:
    host = Host({"/v1/kb-ask-begin": {"session": {**SESSION, "individual": True, "ranking": True}},
                 "/v1/kb-ask-cached": {"cached": [False]}, "/v1/kb-ask-rank": {"failed": "aborted"}})  # fmt: skip
    _ended(_answer(host))
    assert host.paths() == ["/v1/kb-ask-begin", "/v1/kb-ask-cached", "/v1/kb-ask-rank"]


def test_a_reply_that_never_parses_is_finished_as_invalid_and_a_fault_of_the_port_as_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    host = Host({"/v1/kb-ask-begin": {"session": SESSION}, "/v1/kb-ask-generate": _generating(lambda _: "not JSON"),
                 "/v1/kb-ask-finish": {"ended": True}})  # fmt: skip
    _ended(_answer(host))
    assert host.asked[-1] == ("/v1/kb-ask-finish", {"error": "invalid-reply"})
    assert host.paths().count("/v1/kb-ask-generate") == 2, "askForJson asks once more"

    def broken(*_: object) -> object:
        raise RecursionError("a fault in the port")

    monkeypatch.setattr(ask, "answer_from_knowledge", broken)
    host = Host({"/v1/kb-ask-begin": {"session": SESSION}, "/v1/kb-ask-finish": {"ended": True}})
    _ended(_answer(host))
    assert host.asked[-1] == ("/v1/kb-ask-finish", {"failed": True})


def test_the_server_refusing_or_out_of_reach_ends_the_app_s_part() -> None:
    for begun in (
        httpx.Response(401, json={"error": "host: no such request in flight"}),
        httpx.Response(409, json={"error": "host: this request's answer has begun already"}),
        httpx.Response(500, json={"error": "host: levels unreadable", "thrown": {"message": "levels unreadable"}}),
        httpx.ConnectError("no socket"),
    ):
        host = Host({"/v1/kb-ask-begin": begun})
        # The server answers the asker itself; this reply holds no host text and is never sent on.
        _ended(_answer(host))
        assert host.paths() == ["/v1/kb-ask-begin"]


@pytest.mark.parametrize("session", [None, {}, {**SESSION, "question": 7}, {**SESSION, "hosted": "yes"},
                                     {**SESSION, "documents": [{"id": "a", "name": "b", "passages": [1]}]},
                                     {**SESSION, "library": None}, {**SESSION, "library": [1]},
                                     {**SESSION, "heldEpoch": "1"}, {**SESSION, "heldEpoch": True},
                                     ])  # fmt: skip
def test_a_session_that_is_not_one_runs_nothing(session: object) -> None:
    host = Host({"/v1/kb-ask-begin": {"session": session}})
    _ended(_answer(host))
    assert host.paths() == ["/v1/kb-ask-begin"]


def test_only_post_on_asks_own_path(monkeypatch: pytest.MonkeyPatch) -> None:
    host = Host({})
    for method, path in (("GET", PATH), ("PUT", PATH), ("POST", "/api/bots/b-1/knowledge/ask/x")):
        answered = _answer(host, method=method, path=path)
        assert (answered.status, answered.json(), answered.headers["cache-control"]) == (
            404, {"error": f"no route: {method} {path}"}, NO_STORE,
        )  # fmt: skip
    assert host.asked == []

    def broken(*_: object) -> object:
        raise ValueError("unexpected")

    monkeypatch.setattr(ask, "session_of", broken)
    failed = _answer(Host({"/v1/kb-ask-begin": {"session": SESSION}}))
    assert (failed.status, failed.json(), failed.headers["cache-control"]) == (500, FAILED, NO_STORE)


def test_the_session_as_given() -> None:
    made = session_of(SESSION)
    assert (made.question, made.hosted, made.individual, made.ranking) == (QUESTION, False, False, False)
    assert made.documents == SESSION["documents"]
    assert (made.library, made.held_epoch) == (frozenset(["a" * 64, "b" * 64]), 1)
    # Only what the pipeline reads of a file is kept.
    extra = session_of({**SESSION, "documents": [{**SESSION["documents"][0], "link": "https://x"}]})
    assert extra.documents == SESSION["documents"]


def test_asks_at_once_run_here_and_the_server_answers_the_next_one_itself() -> None:
    """ASKS_AT_ONCE answers run here at once, each in its own thread; one more begins as busy, so the server answers it
    as TypeScript mode does, and a slot freed is used again."""
    asked: list[tuple[str, dict[str, Any]]] = []
    held: list[str] = []

    async def run() -> AskEndpoint:
        release = asyncio.Event()

        async def answer(request: httpx.Request) -> httpx.Response:
            question = json.loads(request.content)
            asked.append((request.url.path, question))
            if request.url.path == "/v1/kb-ask-begin":
                busy = question.get("busy") is True
                return httpx.Response(200, json={"ended": True} if busy else {"session": SESSION})
            if request.url.path == "/v1/kb-ask-generate":
                held.append(str(question["prompt"]))
                await release.wait()
                return httpx.Response(200, json={"reply": _reply(str(question["prompt"]))})
            return httpx.Response(200, json={"ended": True})

        client = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(answer))
        endpoint = AskEndpoint(host=client)
        try:
            async with asyncio.TaskGroup() as group:
                for index in range(ASKS_AT_ONCE):
                    group.create_task(_ask(endpoint, rid=f"rid-{index}"))
                try:
                    async with asyncio.timeout(20):
                        while len(held) < ASKS_AT_ONCE:
                            await asyncio.sleep(0.01)
                    # Every slot is held at the model: the next Ask is the server's to answer.
                    _ended(await _ask(endpoint, rid="rid-busy"))
                finally:
                    release.set()
            _ended(await _ask(endpoint, rid="rid-after"))
        finally:
            await client.aclose()
        return endpoint

    endpoint = asyncio.run(run())
    begins = [question for path, question in asked if path == "/v1/kb-ask-begin"]
    assert begins.count({"busy": True}) == 1
    assert begins.count({}) == ASKS_AT_ONCE + 1
    assert ASKS_AT_ONCE == 16 and endpoint.running == 0
    assert [path for path, _ in asked].count("/v1/kb-ask-finish") == ASKS_AT_ONCE + 1


@pytest.fixture(autouse=True)
def fresh_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test here starts from an empty prepared cache with a shadow's bounds, and leaves the module's own as they
    were: an Ask served here lowers the bounds for the rest of the process."""
    monkeypatch.setattr(ranking, "_prepared", {})
    monkeypatch.setattr(ranking, "_prepared_units", 0)
    monkeypatch.setattr(ranking, "_bounds", [ranking.PREPARED_MAX, ranking.PREPARED_UNITS_MAX])
    monkeypatch.setattr(ranking, "_libraries", {})
    monkeypatch.setattr(ranking, "_held_epoch", [])
    monkeypatch.setattr(ranking, "_drops", [0])


def _document(index: int, units: int = 40) -> dict[str, object]:
    return {"id": f"{index:064x}", "name": f"File {index}.txt", "passages": ["Leave needs notice. " * (units // 20)]}


def _cached() -> set[str]:
    return {key.rpartition(":")[0] for key in ranking._prepared}  # pyright: ignore[reportPrivateUsage]


def test_served_answers_keep_less_and_only_what_the_server_still_searches() -> None:
    documents = [_document(index) for index in range(120)]
    ranking.searchable_passages(documents, ranking.LOCAL_MASKING)
    assert len(_cached()) == 120, "a shadow keeps up to PREPARED_MAX"
    ids = [str(document["id"]) for document in documents]
    ranking.served("b1", ids[:40], 1)
    assert len(_cached()) == ranking.PREPARED_SERVED_MAX == 96
    ranking.searchable_passages(documents[:40], ranking.LOCAL_MASKING)
    ranking.served("b2", ids[40:50], 1)
    ranking.searchable_passages(documents[40:50], ranking.LOCAL_MASKING)
    # A file gone from b1's library is dropped; one another agent's library names stays.
    ranking.served("b2", [*ids[40:50], ids[0]], 1)
    ranking.served("b1", ids[1:40], 1)
    assert ids[0] in _cached() and set(ids[1:50]) <= _cached()
    ranking.served("b2", ids[40:50], 1)
    assert ids[0] not in _cached() and set(ids[1:50]) <= _cached()
    # What the server holds secret changed: nothing prepared before stays.
    ranking.served("b1", ids[1:40], 2)
    assert _cached() == set()
    ranking.searchable_passages(documents[1:40], ranking.HOSTED_MASKING)
    ranking.served("b1", ids[1:40], 2)
    assert _cached() == set(ids[1:40])


def test_served_answers_keep_at_most_their_units(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ranking, "PREPARED_SERVED_UNITS_MAX", 2_000)
    ranking.searchable_passages([_document(index, units=400) for index in range(12)], ranking.LOCAL_MASKING)
    assert len(_cached()) == 12
    ranking.served("b1", [], 1)
    units = ranking._prepared_units  # pyright: ignore[reportPrivateUsage]
    assert 1_600 <= units <= 2_000 and len(_cached()) == 5
    ranking.searchable_passages([_document(index, units=400) for index in range(12, 20)], ranking.LOCAL_MASKING)
    assert ranking._prepared_units <= 2_000 and len(_cached()) == 5  # pyright: ignore[reportPrivateUsage]


@pytest.mark.parametrize(("library", "held_epoch"), [("same", 2), ("without it", 1)])
def test_a_document_being_prepared_when_served_drops_documents_is_not_kept(
    monkeypatch: pytest.MonkeyPatch, library: str, held_epoch: int
) -> None:
    documents = [_document(index) for index in range(3)]
    ids = [str(document["id"]) for document in documents]
    ranking.served("b1", ids, 1)
    prepare = ranking._prepare  # pyright: ignore[reportPrivateUsage]

    def dropping(*args: Any) -> Any:
        # The server's held secrets change, or the file leaves the library, while it is prepared.
        ranking.served("b1", ids if library == "same" else ids[1:], held_epoch)
        return prepare(*args)

    monkeypatch.setattr(ranking, "_prepare", dropping)
    first = ranking.searchable_passages(documents[:1], ranking.LOCAL_MASKING)
    assert first and _cached() == set()
    monkeypatch.setattr(ranking, "_prepare", prepare)
    ranking.served("b1", ids, held_epoch)
    assert ranking.searchable_passages(documents[:1], ranking.LOCAL_MASKING) == first
    assert _cached() == {ids[0]}
