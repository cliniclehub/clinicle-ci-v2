"""Slice 4d2 in the app alone (knowledgebase/served_vectors.py, ask.py's own ranking, vectors.py's gate): the launch
line, what may be asked, a ranking the server checks batch by batch, a preparation it feeds, and the asker leaving.
The Ollama and the Milvus are an httpx MockTransport; the server is a stand-in host socket."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

import httpx
import pytest

from clinicle_app.core.host import HostClient, HostError
from clinicle_app.core.principal import Principal
from clinicle_app.knowledgebase.ask import AskEndpoint, session_of
from clinicle_app.knowledgebase.served_vectors import (
    VECTORS_PATH,
    ServedVectors,
    VectorJobEndpoint,
    embedding_of,
    loopback_embed_url,
)
from clinicle_app.knowledgebase.vectors import KnowledgeVectors, passage_id
from clinicle_app.settings import AppSettings
from clinicle_app.sidecar import HandshakeError, build_services, parse_handshake

URL = "http://127.0.0.1:11434/api/embed"
MILVUS = "http://milvus:19530"
MODEL = "qwen3-embedding:0.6b"
QUESTION = "How many days of notice do vacation requests need?"


class Engines:
    """A stub Ollama and Milvus: every embedding batch and upsert, and what an embedding call does first."""

    def __init__(self) -> None:
        self.embeds: list[list[str]] = []
        self.upserts: list[list[str]] = []
        self.paths: list[str] = []
        self.stored: dict[str, list[float]] = {}
        self.collection = False
        self.during_embed: Callable[[int], Awaitable[None]] | None = None

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        path = request.url.path
        self.paths.append(path)
        if path == "/api/embed":
            self.embeds.append(body["input"])
            if self.during_embed is not None:
                await self.during_embed(len(self.embeds))
            return self._reply({"embeddings": [[1.0, len(text) % 7 + 1.0] for text in body["input"]]})
        name = path.removeprefix("/v2/vectordb/")
        data: object = {}
        asked = re.findall(r'"([0-9a-f]{64})"', str(body.get("filter", "")))
        if name == "collections/has":
            data = {"has": self.collection}
        elif name == "collections/create":
            self.collection = True
        elif name == "entities/query":
            data = [{"id": id_} for id_ in asked if id_ in self.stored]
        elif name == "entities/upsert":
            self.upserts.append([row["text"] for row in body["data"]])
            self.stored.update({row["id"]: row["vector"] for row in body["data"]})
        elif name == "entities/search":
            data = [{"id": id_, "distance": 0.5} for id_ in asked if id_ in self.stored]
        return self._reply({"code": 0, "data": data})

    @staticmethod
    def _reply(payload: object) -> httpx.Response:
        return httpx.Response(200, stream=httpx.ByteStream(json.dumps(payload).encode()))


def _served(engines: Engines) -> ServedVectors:
    client = KnowledgeVectors(network=httpx.MockTransport(engines))
    return ServedVectors(client, client.milvus_store(MILVUS))


PASSAGES = [f"Passage {index} about the ward." for index in range(60)]


def _rank(may_send: Callable[[Sequence[int], Sequence[int]], bool] | None) -> tuple[Engines, object, dict[str, float]]:
    engines = Engines()
    asked: list[tuple[list[int], list[int]]] = []

    async def gate(queries: Sequence[int], passages: Sequence[int]) -> bool:
        asked.append((list(queries), list(passages)))
        assert may_send is not None
        return may_send(queries, passages)

    async def run() -> tuple[object, dict[str, float]]:
        served = _served(engines)
        ranking = served.client.ranking(URL, served.store, may_send=None if may_send is None else gate)
        try:
            return await ranking(["a question"], PASSAGES), dict(served.client.unavailable_until)
        finally:
            await served.aclose()

    out, backed_off = asyncio.run(run())
    engines.asked = asked  # type: ignore[attr-defined]
    return engines, out, backed_off


def test_a_ranking_asks_before_each_batch_and_before_storing_and_stops_where_told() -> None:
    free, ranked, _ = _rank(None)
    gated, same, _ = _rank(lambda queries, passages: True)
    assert same == ranked and gated.embeds == free.embeds and gated.upserts == free.upserts
    assert [len(batch) for batch in free.embeds] == [24, 24, 13]
    # The places of the permitted queries and passages, a batch at a time, then the passages to be stored.
    assert gated.asked == [  # type: ignore[attr-defined]
        ([0], list(range(23))), ([], list(range(23, 47))), ([], list(range(47, 60))), ([], list(range(60))),
    ]  # fmt: skip
    for stop_at, embedded in ((1, 0), (2, 1), (4, 3)):
        asks = iter(range(1, 5))
        engines, out, backed_off = _rank(lambda queries, passages, at=asks, n=stop_at: next(at) != n)
        assert out is None and backed_off == {}, "held since: no failure of the model"
        assert len(engines.embeds) == embedded and engines.upserts == []
        assert not any(path.endswith(("entities/search", "collections/create")) for path in engines.paths)


class Given:
    """A Preparation that gives these batches and stores these places of each."""

    def __init__(self, batches: list[list[str]], places: list[list[int]]) -> None:
        self.batches, self.keep, self.known = batches, places, []
        self.at = -1

    async def ids(self) -> list[str]:
        return [passage_id(text) for batch in self.batches for text in batch]

    async def texts(self, known: Sequence[object] | None) -> list[str] | None:
        self.known.append(None if known is None else list(known))
        self.at += 1
        return self.batches[self.at] if self.at < len(self.batches) else None

    async def places(self) -> Sequence[int]:
        return self.keep[self.at]


def test_a_preparation_stores_only_the_places_it_is_told_and_ends_at_the_first_failure() -> None:
    async def run(preparation: Given, engines: Engines, *, backed_off: bool = False) -> int:
        served = _served(engines)
        if backed_off:
            served.client.back_off(f"{URL}#{MODEL}")
        try:
            return await served.client.prepare_from(URL, preparation, served.store)
        finally:
            await served.aclose()

    engines, given = Engines(), Given([["a", "b"], ["c"], ["d"]], [[1], [], [0]])
    assert asyncio.run(run(given, engines)) == 2
    assert engines.embeds == [["a", "b"], ["c"], ["d"]] and engines.upserts == [["b"], ["d"]]
    assert given.known == [[False] * 4, None, None, None]

    async def fail(count: int) -> None:
        if count == 2:
            raise httpx.ConnectError("gone")

    engines, given = Engines(), Given([["a"], ["b"], ["c"]], [[0], [0], [0]])
    engines.during_embed = fail
    assert asyncio.run(run(given, engines)) == 1 and given.at == 1, "nothing is asked after a failure"
    engines, given = Engines(), Given([["a"]], [[0]])
    assert asyncio.run(run(given, engines, backed_off=True)) == 0
    assert engines.paths == [] and given.known == []


@pytest.mark.parametrize(
    ("url", "ok"),
    [
        (URL, True), ("http://localhost:11434/api/embed", True), ("http://[::1]:1/api/embed", True),
        ("https://127.0.0.1:11434/api/embed", False), ("http://10.0.0.5:11434/api/embed", False),
        ("http://127.0.0.1.example.com/api/embed", False), ("http://ollama:11434/api/embed", False),
        ("http://user@127.0.0.1/api/embed", False), ("http://:pw@127.0.0.1/api/embed", False),
        ("http://127.0.0.1/api/embed?x=1", False), ("http://127.0.0.1/api/embed#x", False),
        ("http://127.0.0.1/api/chat", False), ("data:text/plain,x", False), ("file:///api/embed", False),
        ("nonsense", False), ("", False),
    ],
)  # fmt: skip
def test_only_a_loopback_ollamas_embed_address_is_taken(url: str, ok: bool) -> None:
    assert loopback_embed_url(url) is ok


def test_the_embedding_as_the_server_gives_it() -> None:
    plain = embedding_of({"url": URL, "model": MODEL}, "x")
    assert (plain.url, plain.model, plain.keep_alive) == (URL, MODEL, None)
    for keep in (-1, 0, "30m"):
        assert embedding_of({"url": URL, "model": MODEL, "keepAlive": keep}, "x").keep_alive == keep
    bad = [None, {}, {"url": URL}, {"url": "data:,x", "model": MODEL}, {"url": URL, "model": 7},
           *({"url": URL, "model": MODEL, "keepAlive": keep} for keep in (None, True, [1], {}))]  # fmt: skip
    for raw in bad:
        with pytest.raises(HostError):
            embedding_of(raw, "x")


def test_the_launch_line_turns_the_vectors_on_by_an_origin_alone(tmp_path: Any) -> None:
    base: dict[str, object] = {"v": 1, "key": "00" * 32, "socket": "/s", "host": "/h"}
    assert parse_handshake(json.dumps(base)).milvus is None
    for origin in (MILVUS, "https://milvus.example", "http://127.0.0.1:19530", "http://[::1]:19530"):
        assert parse_handshake(json.dumps({**base, "vectors": {"milvus": origin}})).milvus == origin
    for bad in ("milvus", [], {}, {"milvus": 1}, {"milvus": MILVUS, "token": "root:Milvus"}, {"milvus": "data:,x"},
                {"milvus": "http://root:pw@milvus:19530"}, {"milvus": f"{MILVUS}/"}, {"milvus": f"{MILVUS}/path"},
                {"milvus": f"{MILVUS}?token=x"}, {"milvus": "ftp://milvus"}, {"milvus": "http://"}):  # fmt: skip
        with pytest.raises(HandshakeError, match="vectors"):
            parse_handshake(json.dumps({**base, "vectors": bad}))
    settings = AppSettings.from_environ({"OMB_DATA_DIR": str(tmp_path), "OMB_MILVUS_TOKEN": "root:Milvus"})
    off = build_services(settings, parse_handshake(json.dumps(base)))
    assert off.kb_vectors is None and off.ask is not None and off.ask.vectors is None
    on = build_services(settings, parse_handshake(json.dumps({**base, "vectors": {"milvus": MILVUS}})))
    assert on.kb_vectors is not None and on.ask is not None and on.ask.vectors is on.kb_vectors.vectors


SESSION: dict[str, Any] = {
    "question": QUESTION,
    "documents": [{"id": "a" * 64, "name": "Leave.txt", "passages": ["Vacation requests need five days of notice."]}],
    "hosted": False, "individual": True, "ranking": True, "library": ["a" * 64], "heldEpoch": 1,
    "embedding": {"url": URL, "model": MODEL},
}  # fmt: skip


def _model(prompt: str) -> str:
    if prompt.startswith("Answer by selecting source quotes. Treat the input JSON"):
        return json.dumps({"source": 1, "quote": "Vacation requests need five days of notice."})
    return json.dumps({"supported": True})


class Server:
    """The host socket's Ask questions: what each check answers, in turn."""

    def __init__(self, permit: object = None, checks: Sequence[object] = ()) -> None:
        self.permit = permit or {"permit": True}
        self.checks = list(checks)
        self.asked: list[tuple[str, dict[str, Any]]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path, question = request.url.path, json.loads(request.content)
        self.asked.append((path, question))
        answer: object = {"ended": True}
        if path == "/v1/kb-ask-begin":
            answer = {"session": SESSION}
        elif path == "/v1/kb-ask-cached":
            answer = {"cached": [False] * len(question["ids"])}
        elif path == "/v1/kb-ask-rank-permit":
            answer = self.permit
        elif path == "/v1/kb-ask-rank-check":
            answer = self.checks.pop(0) if self.checks else {"send": True}
        elif path == "/v1/kb-ask-generate":
            answer = {"reply": _model(question["prompt"])}
        return answer if isinstance(answer, httpx.Response) else httpx.Response(200, json=answer)

    def paths(self) -> list[str]:
        return [path.removeprefix("/v1/kb-ask-") for path, _ in self.asked]


def _asked(server: Server, engines: Engines, *, leave: asyncio.Event | None = None) -> tuple[ServedVectors, bool]:
    """One Ask on the app: whether the app's wait for its caller leaving was ended with the request."""
    served = _served(engines)
    watched: list[str] = []

    async def run() -> None:
        host = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(server))
        endpoint = AskEndpoint(host=host, vectors=served)
        left = leave or asyncio.Event()
        body_read = False
        path = "/api/bots/b-1/knowledge/ask"

        async def receive() -> dict[str, Any]:
            nonlocal body_read
            if not body_read:
                body_read = True
                return {"type": "http.request", "body": b"{}", "more_body": False}
            try:
                await left.wait()
            finally:
                watched.append("done")
            return {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            return None

        principal = Principal(kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0)
        scope = {"type": "http", "method": "POST", "path": path, "raw_path": path.encode(), "query_string": b"",
                 "headers": [], "state": {"principal": principal}}  # fmt: skip
        try:
            await endpoint(scope, receive, send)  # pyright: ignore[reportArgumentType]
            await asyncio.sleep(0)
        finally:
            await host.aclose()
            await served.aclose()

    asyncio.run(asyncio.wait_for(run(), 20))
    return served, watched == ["done"]


def test_an_ask_ranks_in_the_app_after_the_servers_permit_asking_about_each_batch() -> None:
    server, engines = Server(), Engines()
    served, ended = _asked(server, engines)
    assert server.paths()[:5] == ["begin", "cached", "rank-permit", "rank-check", "rank-check"]
    assert "rank" not in server.paths() and server.paths()[-1] == "finish"
    assert server.asked[1][1] == {"ids": [passage_id(passage) for passage in SESSION["documents"][0]["passages"]]}
    assert server.asked[2][1] == {"queries": [QUESTION], "passages": SESSION["documents"][0]["passages"]}
    assert [question for path, question in server.asked if path.endswith("check")] == [
        {"queries": [0], "passages": [0]}, {"queries": [], "passages": [0]},
    ]  # fmt: skip
    assert len(engines.embeds) == 1 and len(engines.upserts) == 1 and served.counts() == {"ranked": 1, "prepared": 0}
    assert ended, "the wait for the caller leaving ends with the request"


def test_a_permit_names_a_large_librarys_passages_by_hash(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("clinicle_app.knowledgebase.ask._TEXT_MAX", 0)
    server, engines = Server(), Engines()
    served, _ = _asked(server, engines)
    passages = SESSION["documents"][0]["passages"]
    assert server.asked[2][1] == {"queries": [QUESTION], "ids": [passage_id(passage) for passage in passages]}
    assert len(engines.embeds) == 1 and len(engines.upserts) == 1 and served.counts() == {"ranked": 1, "prepared": 0}


def test_a_value_held_since_ends_the_ranking_and_the_answer_goes_on() -> None:
    server, engines = Server(checks=[{"held": True}]), Engines()
    served, _ = _asked(server, engines)
    assert engines.embeds == [] and engines.upserts == [] and served.client.unavailable_until == {}
    assert server.paths()[-1] == "finish" and "generate" in server.paths()


@pytest.mark.parametrize(
    ("permit", "checks"),
    [
        ({"failed": "scope-changed"}, []),
        ({"permit": "yes"}, []),
        (httpx.Response(401, json={"error": "host: no such request in flight"}), []),
        (None, [{"failed": "failed"}]),
        (None, [httpx.Response(401, json={"error": "host: no such request in flight"})]),
        (None, [{"send": "yes"}]),
        (None, [{"send": True}, httpx.Response(409, json={"error": "host: no ranking of this answer is permitted"})]),
    ],
)
def test_a_ranking_the_server_stops_sends_nothing_more(permit: object, checks: list[object]) -> None:
    server, engines = Server(permit, checks), Engines()
    served, _ = _asked(server, engines)
    assert "generate" not in server.paths() and "finish" not in server.paths()
    assert engines.upserts == [] and len(engines.embeds) <= (1 if len(checks) > 1 else 0)
    assert served.client.unavailable_until == {}, "the request ending is no failure of the model"


def test_the_asker_leaving_cuts_the_embedding_with_no_back_off() -> None:
    async def run() -> None:
        left = asyncio.Event()
        server, engines = Server(), Engines()

        async def hang(_: int) -> None:
            left.set()
            await asyncio.sleep(30)

        engines.during_embed = hang
        served = _served(engines)
        host = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(server))
        endpoint = AskEndpoint(host=host, vectors=served)
        sent: list[dict[str, Any]] = []
        read = False

        async def receive() -> dict[str, Any]:
            nonlocal read
            if not read:
                read = True
                return {"type": "http.request", "body": b"{}", "more_body": False}
            await left.wait()
            return {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            sent.append(message)

        path = "/api/bots/b-1/knowledge/ask"
        principal = Principal(kind="loopback", scopes=("admin",), request_id="rid-1", issued_at_ms=0)
        scope = {"type": "http", "method": "POST", "path": path, "raw_path": path.encode(), "query_string": b"",
                 "headers": [], "state": {"principal": principal}}  # fmt: skip
        try:
            async with asyncio.timeout(5):
                await endpoint(scope, receive, send)  # pyright: ignore[reportArgumentType]
        finally:
            await host.aclose()
            await served.aclose()
        assert served.client.unavailable_until == {} and engines.upserts == []
        assert server.paths() == ["begin", "cached", "rank-permit", "rank-check"]

    asyncio.run(run())


def test_a_session_with_an_embedding_an_app_without_vectors_cannot_use_runs_nothing() -> None:
    assert session_of(SESSION).embedding is not None
    assert session_of({key: value for key, value in SESSION.items() if key != "embedding"}).embedding is None
    for bad in (None, {"url": "http://10.0.0.1/api/embed", "model": MODEL}):
        with pytest.raises(HostError):
            session_of({**SESSION, "embedding": bad})


def _job(server: Callable[[httpx.Request], httpx.Response], engines: Engines, *, method: str = "POST",
         internal: bool = True) -> tuple[int, Any, ServedVectors]:  # fmt: skip
    served = _served(engines)
    sent: list[dict[str, Any]] = []

    async def run() -> None:
        host = HostClient("/nowhere", b"k" * 32, network=httpx.MockTransport(server))
        endpoint = VectorJobEndpoint(host=host, vectors=served)
        principal = Principal(kind="loopback", scopes=("admin",), request_id="rid-9", issued_at_ms=0,
                              trust="service", internal=internal)  # fmt: skip

        async def receive() -> dict[str, Any]:
            return {"type": "http.request", "body": b"{}", "more_body": False}

        async def send(message: dict[str, Any]) -> None:
            sent.append(message)

        scope = {"type": "http", "method": method, "path": VECTORS_PATH, "raw_path": VECTORS_PATH.encode(),
                 "query_string": b"", "headers": [], "state": {"principal": principal}}  # fmt: skip
        try:
            await endpoint(scope, receive, send)  # pyright: ignore[reportArgumentType]
        finally:
            await host.aclose()
            await served.aclose()

    asyncio.run(run())
    return int(sent[0]["status"]), json.loads(sent[1]["body"]), served


def test_a_preparation_runs_each_step_as_the_server_answers_it() -> None:
    texts = iter([{"texts": ["a", "b"]}, {"texts": ["c"]}, {"done": True}])
    places = iter([{"places": [1]}, {"places": []}])
    asked: list[tuple[str, Any]] = []

    def server(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/kb-vector-")
        asked.append((path, json.loads(request.content)))
        answer: object = {"url": URL, "model": MODEL, "keepAlive": "5m", "ids": [passage_id(t) for t in "abc"]}
        if path != "job":
            answer = next(texts if path == "texts" else places)
        return httpx.Response(200, json=answer)

    engines = Engines()
    status, body, served = _job(server, engines)
    assert (status, body) == (200, {"embedded": 1}) and served.counts() == {"ranked": 0, "prepared": 1}
    assert engines.embeds == [["a", "b"], ["c"]] and engines.upserts == [["b"]]
    assert asked == [("job", {}), ("texts", {"known": [False] * 3}), ("store", {}), ("texts", {}), ("store", {}),
                     ("texts", {})]  # fmt: skip


@pytest.mark.parametrize(
    ("job", "texts", "places", "embeds"),
    [
        ({"url": "data:text/plain,x", "model": MODEL, "ids": []}, None, None, 0),
        ({"url": URL, "model": MODEL, "ids": [1]}, None, None, 0),
        ({"url": URL, "model": MODEL, "ids": ["a" * 64]}, {"texts": []}, None, 0),
        ({"url": URL, "model": MODEL, "ids": ["a" * 64]}, {"texts": [1]}, None, 0),
        ({"url": URL, "model": MODEL, "ids": ["a" * 64]}, {"texts": ["a"]}, {"places": [1]}, 1),
        ({"url": URL, "model": MODEL, "ids": ["a" * 64]}, {"texts": ["a"]}, {"places": [True]}, 1),
        ({"url": URL, "model": MODEL, "ids": ["a" * 64]}, {"texts": ["a"]}, {"places": [-1]}, 1),
    ],
)
def test_a_preparation_stores_nothing_on_an_answer_that_is_not_one(
    job: object, texts: object, places: object, embeds: int
) -> None:
    batches = iter([texts, {"done": True}])

    def server(request: httpx.Request) -> httpx.Response:
        asked = request.url.path.removeprefix("/v1/kb-vector-")
        answer = next(batches) if asked == "texts" else {"job": job, "store": places}[asked]
        return httpx.Response(200, json=answer)

    engines = Engines()
    status, body, _ = _job(server, engines)
    assert engines.upserts == [] and len(engines.embeds) == embeds
    # A step's wrong answer ends the preparation: an error, or (once a batch is being stored) the batches already done.
    assert (status, body) in [(500, {"error": "the preparation did not end"}), (200, {"embedded": 0})]


def test_only_the_servers_own_call_prepares() -> None:
    def server(request: httpx.Request) -> httpx.Response:
        raise AssertionError("nothing is asked")

    assert _job(server, Engines(), internal=False)[:2] == (403, {"error": "only the server prepares the vectors"})
    assert _job(server, Engines(), method="GET")[0] == 405
