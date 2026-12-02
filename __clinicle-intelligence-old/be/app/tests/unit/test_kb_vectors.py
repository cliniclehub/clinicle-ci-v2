"""knowledgebase/vectors.py on its own (Node's answers are in tests/crosslang/test_kb_vectors_parity.py): the numbers,
the ids, the floor, and what goes on the wire, through an httpx MockTransport."""

from __future__ import annotations

import json
import math
from array import array

import anyio
import httpx
import pytest

from clinicle_app.core.jscompat import JsonSyntaxError, js_json_loads, js_utf8
from clinicle_app.core.jsregex import js_regex
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.knowledgebase import vectors as vectors_module
from clinicle_app.knowledgebase.vectors import (
    Aborted,
    CallerSignal,
    FetchFailed,
    KnowledgeVectors,
    ProxyRefused,
    VectorRow,
    VectorStoreError,
    collection_for,
    distinctive,
    minimum_for,
    passage_id,
    profile_for,
    unit_vector,
)

from .raw_replies import head, member, replied, scripted

C = chr


def test_js_utf8_writes_a_lone_surrogate_as_the_replacement_character() -> None:
    assert js_utf8("a" + C(0xD800) + "b") == b"a\xef\xbf\xbdb"
    assert js_utf8(C(0xDE00)) == b"\xef\xbf\xbd"
    assert js_utf8(C(0xD83D) + C(0xDE00)) == C(0x1F600).encode("utf-8")  # a pair held as two code points is one
    assert js_utf8(C(0xDE00) + C(0xD83D)) == b"\xef\xbf\xbd" * 2  # reversed halves are two lone ones
    assert js_utf8(C(0x1F600)) == b"\xf0\x9f\x98\x80"
    assert passage_id(C(0xD800)) == passage_id(C(0xFFFD))
    assert passage_id(C(0xD800)) != __import__("hashlib").sha256(C(0xD800).encode("utf-8", "surrogatepass")).hexdigest()


def test_json_loads_keeps_negative_zero_only_when_asked() -> None:
    plain, signed = js_json_loads("[-0, 0, -0.0]"), js_json_loads("[-0, 0, -0.0]", negative_zero=True)
    assert [math.copysign(1, value) for value in plain] == [1, 1, -1]  # type: ignore[union-attr]
    assert [math.copysign(1, value) for value in signed] == [-1, 1, -1]  # type: ignore[union-attr]
    assert isinstance(js_json_loads("-0"), int)


def test_punctuation_and_symbols_are_nodes_tables() -> None:
    assert js_regex(r"^\p{P}+$", "u").search("!?." + C(0xBF) + C(0x300C) + C(0x2026))
    assert not js_regex(r"^\p{P}$", "u").search("$")
    assert js_regex(r"^\p{S}+$", "u").search("$+<=>^`|~" + C(0x20AC) + C(0xA9) + C(0x1F600))
    assert not js_regex(r"^\p{S}$", "u").search("!")


@pytest.mark.parametrize(
    ("question", "other"),
    [
        ("Hotel cap?", False),
        ("Price " + C(0x20AC) + "150 + tax", False),
        ("a" + C(0xA0) + "b" + C(0xFEFF) + C(0x2028), False),
        (C(0x663) + " days", False),  # an Arabic-Indic digit is a number
        ("Roman " + C(0x216B), False),
        ("score " + C(0x1F600), False),
        (C(0x645) + C(0x62A) + C(0x649), True),
        ("zero" + C(0x200D) + "width", True),
        ("nel" + C(0x85), True),  # U+0085 is not JavaScript whitespace
        ("math " + C(0x1D400), True),  # a letter of the Common script
        ("lone " + C(0xD800), True),
        ("pair " + C(0xD83D) + C(0xDE00), False),  # the halves of an emoji, a symbol
    ],
)
def test_the_floor_follows_the_question_script(question: str, other: bool) -> None:
    nomic = profile_for("nomic-embed-text:latest")
    assert nomic is not None
    assert minimum_for(nomic, question) == (0.75 if other else 0.6)


def test_profiles_and_collections() -> None:
    qwen = profile_for("qwen3-embedding:0.6b")
    assert qwen is not None and qwen.latin == 0.49 and qwen.query("q").endswith("\nQuery: q")
    assert profile_for("QWEN3-EMBEDDING:0.6b") == profile_for("unknown")  # the key is case-sensitive
    for name in ("constructor", "__proto__", "toString", "valueOf:1"):
        assert profile_for(name) is None
    assert collection_for("qwen3-embedding:0.6b") == "knowledge_qwen3_embedding_0_6b"
    assert collection_for("__" + "x" * 130) == "knowledge_" + "x" * 120
    assert collection_for(":::") == "knowledge_model"


def test_sums_run_left_to_right() -> None:
    values = [0.1, 0.2, 0.3, 1e16, 1.0, -1e16]
    assert sum(values) != 0.0  # Python 3.12+ compensates
    total = 0.0
    for value in values:
        total = total + value
    assert total == 0.0
    # Fewer than 8: the margin only; else 2.2 population standard deviations above the mean.
    assert distinctive([0.0] * 6 + [0.54], 0.49)(0.54)
    assert not distinctive([0.0] * 6 + [0.5399999999999999], 0.49)(0.5399999999999999)
    assert distinctive([0.5] * 7 + [0.9], 0.49)(0.9)  # z = sqrt(7)
    assert not distinctive([0.6] * 8, 0.49)(0.6)  # no spread


def test_a_pools_mean_and_spread_are_read_once_a_query(monkeypatch: pytest.MonkeyPatch) -> None:
    roots: list[float] = []
    sqrt = math.sqrt
    monkeypatch.setattr(vectors_module.math, "sqrt", lambda value: roots.append(value) or sqrt(value))
    profile = profile_for("nomic-embed-text")
    assert profile is not None
    row: list[object] = [0.8] * 500
    row[7] = 0.99
    assert [at for at, score in enumerate(vectors_module._scored(profile, "One", row)) if score] == [7]
    assert len(roots) == 1


def test_unit_vectors_are_float32_as_v8_rounds_them() -> None:
    assert list(unit_vector([1, 7.1e-46])) == [1.0, 1.401298464324817e-45]
    assert list(unit_vector([1, 7e-46])) == [1.0, 0.0]
    assert list(unit_vector([3, 4])) == [0.6000000238418579, 0.800000011920929]
    for bad in ([], [1e400], [True], ["1"], [None], [0, 0], [1e200, 1], [5e-324], [1.0] * 4097):
        with pytest.raises(Exception, match="Invalid embedding"):
            unit_vector(bad)
    assert len(unit_vector([0.5] * 4096)) == 4096


def _reply(status: int, payload: object) -> httpx.Response:
    """A reply that streams its body, as one from the network does."""
    return httpx.Response(status, stream=httpx.ByteStream(json.dumps(payload).encode()))


def _recording(answer: httpx.Response | None = None) -> tuple[list[httpx.Request], httpx.MockTransport]:
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return answer or _reply(200, {"embeddings": [[1, 0]]})

    return seen, httpx.MockTransport(handle)


def test_the_headers_are_undicis_in_its_order() -> None:
    seen, network = _recording()

    async def run() -> None:
        vectors = KnowledgeVectors(network=network)
        await vectors.embed_batch("http://127.0.0.1:11434/api/embed", "m", None, ["Hi"])
        await vectors.aclose()

    anyio.run(run)
    assert seen[0].headers.raw == [
        (b"host", b"127.0.0.1:11434"), (b"connection", b"keep-alive"), (b"content-type", b"application/json"),
        (b"accept", b"*/*"), (b"accept-language", b"*"), (b"sec-fetch-mode", b"cors"), (b"user-agent", b"node"),
        (b"accept-encoding", b"gzip, deflate"), (b"content-length", b"45"),
    ]  # fmt: skip
    assert seen[0].content == b'{"model":"m","input":["Hi"],"truncate":false}'


def test_a_redirect_is_a_failure_and_never_followed() -> None:
    seen, network = _recording(httpx.Response(301, headers={"location": "http://127.0.0.1:11434/api/embed"}))

    async def run() -> None:
        vectors = KnowledgeVectors(network=network)
        with pytest.raises(FetchFailed):
            await vectors.embed_batch("http://127.0.0.1:11434/api/embed", "m", None, ["Hi"])
        await vectors.aclose()

    anyio.run(run)
    assert len(seen) == 1


def test_credentials_in_a_url_and_blocked_ports_send_nothing() -> None:
    seen, network = _recording()

    async def run() -> None:
        vectors = KnowledgeVectors(network=network)
        store = vectors.milvus_store("http://root:Milvus@127.0.0.1:19530")
        assert not await store.ping()
        assert not await vectors.milvus_store("http://127.0.0.1:6000").ping()
        await vectors.aclose()

    anyio.run(run)
    assert seen == []


def test_milvus_calls_run_on_when_the_callers_task_is_cancelled() -> None:
    """A cancellation of the caller's task alone never cuts a Milvus call: only the caller's signal does (below)."""
    finished: list[str] = []

    async def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v2/vectordb/")
        if path == "entities/upsert":
            await anyio.sleep(0.3)
            finished.append(path)
        if path == "collections/has":
            return _reply(200, {"code": 0, "data": {"has": True}})
        return _reply(200, {"code": 0, "data": []})

    async def run() -> None:
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle))
        store = vectors.milvus_store()
        with anyio.CancelScope() as scope:
            async with anyio.create_task_group() as group:
                group.start_soon(store.put, "knowledge_m", [VectorRow("0" * 64, array("f", [1.0]), "a")])
                await anyio.sleep(0.05)
                scope.cancel()
        await vectors.aclose()

    anyio.run(run)
    assert finished == ["entities/upsert"]


@pytest.mark.parametrize("call", ["has", "put", "similarities"])
def test_the_callers_signal_cuts_a_milvus_call_and_sends_no_more(call: str) -> None:
    started: list[str] = []
    finished: list[str] = []

    async def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v2/vectordb/")
        started.append(path)
        if path.startswith("entities/"):
            await anyio.sleep(0.3)
        finished.append(path)
        if path == "collections/has":
            return _reply(200, {"code": 0, "data": {"has": True}})
        return _reply(200, {"code": 0, "data": []})

    async def run() -> None:
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle))
        store = vectors.milvus_store()
        signal = CallerSignal()
        ids = [f"{index:064x}" for index in range(450)]
        rows = [VectorRow(id_, array("f", [1.0]), "a") for id_ in ids]
        calls = {
            "has": lambda: store.has("knowledge_m", ids, signal),
            "put": lambda: store.put("knowledge_m", rows, signal),
            "similarities": lambda: store.similarities("knowledge_m", [array("f", [1.0])], ids, signal),
        }

        async def abort() -> None:
            await anyio.sleep(0.05)
            signal.abort()

        async with anyio.create_task_group() as group:
            group.start_soon(abort)
            with pytest.raises(Aborted):
                await calls[call]()
        sent = len(started)
        with pytest.raises(Aborted):
            await calls[call]()
        assert len(started) == sent == 2 and finished == ["collections/has"]
        await vectors.aclose()

    anyio.run(run)


def test_a_repeated_passage_is_scored_at_every_place_and_a_bad_address_fails_the_call() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("collections/has"):
            return _reply(200, {"code": 0, "data": {"has": True}})
        asked = json.loads(request.content)["filter"]
        hits = [{"id": id_, "distance": 0.5} for id_ in dict.fromkeys(__import__("re").findall("[0-9a-f]{64}", asked))]
        return _reply(200, {"code": 0, "data": hits})

    async def run() -> None:
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle))
        first, second = "1" * 64, "2" * 64
        ids = [first, second, first, *[f"{index:064x}" for index in range(3, 203)], first]
        scored = await vectors.milvus_store().similarities("knowledge_m", [array("f", [1.0])], ids)
        assert scored == [[0.5] * len(ids)]
        broken = vectors.milvus_store("not a url")
        with pytest.raises(JsTypeError, match="Invalid URL"):
            await broken.has("knowledge_m", [first])
        assert await broken.ping() is False
        await vectors.aclose()

    anyio.run(run)


def test_a_collection_dropped_while_running_is_found_gone_and_made_again() -> None:
    there: set[str] = set()

    def handle(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v2/vectordb/")
        name = json.loads(request.content).get("collectionName")
        if path == "collections/has":
            return _reply(200, {"code": 0, "data": {"has": name in there}})
        if path == "collections/create":
            there.add(name)
        if path.startswith("entities/") and name not in there:
            return _reply(200, {"code": 100, "message": "collection not found"})
        return _reply(200, {"code": 0, "data": []})

    async def run() -> None:
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle))
        store = vectors.milvus_store()
        rows = [VectorRow("0" * 64, array("f", [1.0]), "a")]
        await store.put("knowledge_m", rows)
        there.clear()
        assert await store.has("knowledge_m", [rows[0].id]) == [False]
        await store.put("knowledge_m", rows)
        there.clear()
        assert await store.similarities("knowledge_m", [rows[0].vector], [rows[0].id]) == [[0.0]]
        await store.put("knowledge_m", rows)
        there.clear()
        with pytest.raises(VectorStoreError, match="collection not found"):
            await store.put("knowledge_m", rows)
        await store.put("knowledge_m", rows)
        assert there == {"knowledge_m"}
        await vectors.aclose()

    anyio.run(run)


def test_status_requests_are_shared_while_they_run() -> None:
    calls: list[str] = []

    async def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        await anyio.sleep(0.1)
        return _reply(200, {"models": [{"name": "qwen3-embedding:0.6b"}]})

    async def run() -> list[str]:
        now = [1_000.0]
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle), clock=lambda: now[0])
        url = "http://127.0.0.1:11434/api/embed"
        results: list[str] = []

        async def one() -> None:
            results.append(await vectors.model_status(url))

        async with anyio.create_task_group() as group:
            for _ in range(3):
                group.start_soon(one)
        now[0] += 4_999
        results.append(await vectors.model_status(url))
        now[0] += 1
        results.append(await vectors.model_status(url))
        await vectors.aclose()
        return results

    assert anyio.run(run) == ["ready"] * 5
    assert calls == ["/api/tags", "/api/tags"]


def test_bodies_are_json_stringify_bytes() -> None:
    seen, network = _recording(_reply(200, {"code": 0, "data": {}}))

    async def run() -> None:
        vectors = KnowledgeVectors(network=network)
        store = vectors.milvus_store()
        store.ready.add("knowledge_m")
        vector = array("f", [0.1, 1e-7, -0.0, 1e-46])
        await store.put("knowledge_m", [VectorRow("a" * 64, vector, "x" * 64_999 + C(0x1F600))])
        await vectors.aclose()

    anyio.run(run)
    body = json.loads(seen[0].content)
    assert b'"vector":[0.10000000149011612,1.0000000116860974e-7,0,0]' in seen[0].content
    assert body["data"][0]["text"].endswith("x" + C(0xD83D))  # cut in UTF-16 units, through the pair
    assert b"\\ud83d" in seen[0].content


def test_no_cookie_is_kept_or_sent() -> None:
    """Node's fetch has no cookie store: a Set-Cookie from Ollama never reaches Milvus on the same host, nor Ollama."""
    seen: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        cookies = [("set-cookie", "omb=1; Path=/"), ("set-cookie", "kept=2; Path=/; Max-Age=600")]
        if request.url.path == "/api/tags":
            return httpx.Response(200, headers=cookies, stream=httpx.ByteStream(b'{"models":[{"name":"m"}]}'))
        return httpx.Response(200, headers=cookies, stream=httpx.ByteStream(b'{"code":0,"data":[]}'))

    async def run() -> None:
        vectors = KnowledgeVectors(network=httpx.MockTransport(handle))
        assert await vectors.model_status("http://127.0.0.1:11434/api/embed", "m") == "ready"
        assert await vectors.milvus_store("http://127.0.0.1:19530").ping()
        assert await vectors.model_status("http://127.0.0.1:11434/api/embed", "m", now=1e15) == "ready"
        await vectors.aclose()

    anyio.run(run)
    assert [request.url.port for request in seen] == [11434, 19530, 11434]
    assert [request.headers.get("cookie") for request in seen] == [None, None, None]


TAGS = b'{"models":[{"name":"m"}]}'


def _statuses(replies: list[bytes]) -> list[str]:
    """model_status once per reply, each past the 5 s reuse of the one before."""

    async def run() -> list[str]:
        vectors = KnowledgeVectors()
        try:
            async with scripted(replies) as (base, _):
                return [
                    await vectors.model_status(f"{base}/api/embed", "m", now=at * 10_000.0)
                    for at in range(len(replies))
                ]
        finally:
            await vectors.aclose()

    return anyio.run(run)


def test_a_null_body_status_reads_as_empty() -> None:
    """undici's fetch gives a 204, 205 or 304 a null body whatever was sent (probed on Node 24.22: `""`)."""
    assert _statuses([replied(205, TAGS)]) == ["unreachable"]
    assert _statuses([replied(205, member(TAGS), "content-encoding: gzip")]) == ["unreachable"]

    async def embed() -> None:
        vectors = KnowledgeVectors()
        try:
            async with scripted([replied(205, b'{"embeddings":[[1,0]]}')]) as (base, _):
                with pytest.raises(JsonSyntaxError):
                    await vectors.embed_batch(f"{base}/api/embed", "m", None, ["Hi"])
        finally:
            await vectors.aclose()

    anyio.run(embed)


@pytest.mark.parametrize(
    "first",
    [
        replied(204, TAGS),
        replied(304, TAGS),
        replied(200, TAGS, overrun=b"garbage"),
        replied(200, TAGS, overrun=replied(200, b"{}")),
    ],
    ids=["204 with a body", "304 with a body", "garbage past the length", "a reply past the length"],
)
def test_bytes_past_a_reply_never_reach_the_next_request(first: bytes) -> None:
    """undici drops the connection and asks again on a new one (probed on Node 24.22: the next reply is read whole)."""
    answers = _statuses([first, replied(200, TAGS)])
    assert answers[1] == "ready"


@pytest.mark.parametrize(
    ("tail", "status"),
    [
        (b"\x00", "ready"),
        (b"\x00\x00\x00", "ready"),
        (b"\x00garbage", "ready"),
        (b"\x00" + member(b"garbage"), "ready"),
        (member(b" "), "ready"),
        (member(b"garbage"), "unreachable"),
        (b"garbage", "unreachable"),
        (b"\x1f", "ready"),
    ],
    ids=[
        "one NUL", "three NULs", "a NUL then garbage", "a NUL then a member", "a member of whitespace",
        "a member of garbage", "garbage", "a lone 1f",
    ],
)  # fmt: skip
def test_gzip_padding_and_members_as_node_reads_them(tail: bytes, status: str) -> None:
    """Node's Gunzip ends the body at a NUL after a member and reads anything else as another member (probed on Node
    24.22: NUL padding is dropped, a member is appended, garbage fails the body)."""
    body = member(TAGS) + tail
    assert _statuses([replied(200, body, "content-encoding: gzip")]) == [status]


def test_a_request_node_would_proxy_is_refused_before_anything_is_sent() -> None:
    """With NODE_USE_ENV_PROXY Node tunnels through the proxy; httpx would forward a plain-http request to it whole.
    Neither the proxy nor the server sees a byte; a host NO_PROXY names is reached directly, as Node reaches it."""

    async def run() -> tuple[list[str], list[bytes], list[bytes]]:
        async with (
            scripted([replied(200, TAGS)]) as (proxy, proxied),
            scripted([replied(200, TAGS)]) as (base, direct),
        ):
            env = {"NODE_USE_ENV_PROXY": "1", "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy}
            vectors = KnowledgeVectors(env)
            answers = [await vectors.model_status(f"{base}/api/embed", "m")]
            with pytest.raises(ProxyRefused):
                await vectors.embed_batch(f"{base}/api/embed", "m", None, ["Hi"])
            answers.append(str(await vectors.milvus_store(base).ping()))
            await vectors.aclose()
            unproxied = KnowledgeVectors({**env, "NO_PROXY": "127.0.0.1"})
            answers.append(await unproxied.model_status(f"{base}/api/embed", "m"))
            await unproxied.aclose()
            return answers, proxied, direct

    answers, proxied, direct = anyio.run(run)
    assert answers == ["unreachable", "False", "ready"]
    assert proxied == []
    assert direct == [b"GET /api/tags HTTP/1.1"]


def test_a_reply_outside_2xx_is_not_read() -> None:
    """embedBatch and embeddingModelStatus cancel a failed reply's body rather than read it: a 500 whose body never
    ends fails at once, not when the time limit runs out."""
    never_ends = head(500, 1_000) + b'{"error":'

    async def run() -> str:
        vectors = KnowledgeVectors()
        try:
            async with scripted([never_ends, never_ends]) as (base, _):
                with anyio.fail_after(0.1):
                    with pytest.raises(FetchFailed):
                        await vectors.embed_batch(f"{base}/api/embed", "m", None, ["Hi"])
                    return await vectors.model_status(f"{base}/api/embed", "m")
        finally:
            await vectors.aclose()

    assert anyio.run(run) == "unreachable"


def _chunked(body: bytes) -> bytes:
    return b"%x\r\n" % len(body) + body + b"\r\n0\r\n\r\n"


def _sized(total: int) -> bytes:
    """A tags reply whose header names and values come to `total` bytes, as undici counts them."""
    counted = len(b"x-a") + len(b"content-length") + len(str(len(TAGS)))
    return replied(200, TAGS, b"x-a: " + b"a" * (total - counted))


@pytest.mark.parametrize(
    ("reply", "status"),
    [
        (head(200, None, "content-length: 3", "transfer-encoding: chunked") + _chunked(TAGS), "unreachable"),
        (head(200, None, "transfer-encoding: chunked", "content-length: 3") + _chunked(TAGS), "unreachable"),
        (head(200, None, "transfer-encoding: chunked") + _chunked(TAGS), "ready"),
        (_sized(16_383), "ready"),
        (_sized(16_384), "unreachable"),
        (replied(200, TAGS, b"x-a: a\x01b"), "unreachable"),
        (replied(200, TAGS, b"x-a: a\x1f"), "unreachable"),
        (replied(200, TAGS, b"x-a: \x7fa"), "unreachable"),
        (replied(200, TAGS, b"x-a: a\tb\x80\xff"), "ready"),
        (replied(200, member(TAGS), b"content-encoding: \xc2\xa0gzip"), "unreachable"),
        (replied(200, member(TAGS), b"content-encoding: \xe2\x80\x80gzip"), "unreachable"),
        (replied(200, member(TAGS), b"content-encoding: \xa0gzip"), "ready"),
    ],
    ids=[
        "Content-Length then Transfer-Encoding", "Transfer-Encoding then Content-Length", "chunked alone",
        "16,383 bytes of headers", "16,384 bytes of headers", "SOH in a value", "US in a value", "DEL in a value",
        "tab and high bytes in a value", "Content-Encoding C2 A0 gzip", "Content-Encoding E2 80 80 gzip",
        "Content-Encoding A0 gzip",
    ],
)  # fmt: skip
def test_the_head_is_read_as_undici_reads_it(reply: bytes, status: str) -> None:
    """llhttp (undici 7.30) refuses Content-Length with Transfer-Encoding, 16 KiB of header names and values, and a
    control character in a value; fetch reads Content-Encoding as latin-1, so C2 A0 is two characters, not a space
    (probed on Node 24.22)."""
    assert _statuses([reply]) == [status]


@pytest.mark.parametrize("status", [204, 205, 304])
def test_a_null_body_status_skips_the_codings(status: int) -> None:
    """fetch checks no Content-Encoding on a null-body status, not even more than five codings: the body is empty."""
    reply = replied(status, b"", "content-encoding: gzip, gzip, gzip, gzip, gzip, gzip")

    async def run() -> None:
        vectors = KnowledgeVectors()
        try:
            async with scripted([reply]) as (base, _):
                with pytest.raises(
                    VectorStoreError, match=f"^Milvus answered {status} with something that is not JSON$"
                ):
                    await vectors.milvus_store(base).has("knowledge_m", ["0" * 64])
        finally:
            await vectors.aclose()

    anyio.run(run)
