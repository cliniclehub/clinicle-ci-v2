"""The Knowledge Base's embeddings (a loopback Ollama) and vector database (Milvus), reached the way Node reaches them:
a port of be/ai/server/knowledge-base/embeddings.ts and vector-store.ts (Slice 4 step d1).

    collection_for(model: str) -> str
    passage_id(text: str) -> str
    profile_for(model: str) -> Profile | None
    minimum_for(profile: Profile, question: str) -> float
    distinctive(values: Sequence[float], minimum: float) -> Callable[[float], bool]
    unit_vector(value: object) -> array[float]
    KnowledgeVectors(env=None, *, clock=None, network=None)
        .milvus_store(url=DEFAULT_MILVUS_URL, *, timeout_ms=15_000) -> MilvusVectorStore
        .ranking(url, store, *, signal=None, timeout_ms=8_000, model=..., keep_alive=None, may_send=None)
            -> OllamaRanking
        .prepare(url, passages, store, *, model=..., keep_alive=None, batch_timeout_ms=30_000) -> int
        .prepare_from(url, preparation, store, *, model=..., keep_alive=None, batch_timeout_ms=30_000) -> int
        .model_status(url, model=..., now=None) -> str
        .embed_batch(url, model, keep_alive, inputs) -> list[array[float]]
    MilvusVectorStore: has, put, similarities (each takes the caller's `signal`), ping
    OllamaRanking: __call__(queries, passages) -> list[list[float]] | None, cached(passages) -> list[bool]

The app calls this only under OMB_PYTHON_VECTORS (Slice 4d2: served_vectors.py's preparations, ask.py's rankings);
Node keeps its own client. Node decides the URL, the model, keep_alive and every text (its masking scrubs held secrets,
Python's does not), and, asked before each batch is sent and before it is stored (`may_send`, `Preparation`), whether
a value held since keeps it back; this only makes the requests. Python holds no Milvus credential (DECISIONS 23, QK3):
the store never sends an `authorization` header, so it is only for a Milvus without a login, as every shipped recipe
runs it.

On the wire each request is undici's: the same method, URL, header names, values and order (`host`, `connection`, the
headers the code sets, then undici's `accept`, `accept-language`, `sec-fetch-mode`, `user-agent` and
`accept-encoding`, then `content-length`), and the same body bytes (`js_json_dumps`, V8's number layout), with no
cookie kept or sent. A redirect status fails the request (`redirect: "error"`), a URL with a user name or password, or
on one of fetch's blocked ports, is refused before anything is sent, and so is a request Node would send through a
proxy (`ProxyRefused`). Each request's time limit is one wall-clock budget over connecting, the headers and the body,
as `AbortSignal.timeout` is (httpx's own timeouts are per phase). Replies are framed and decoded as undici's fetch
does it, but for the divergences core/outbound.py lists (a 204, 205 or 304 has an empty body; gzip, with its padding,
and deflate), then read with JSON.parse's rules (BOM stripped, bad UTF-8 replaced). A Milvus call is cut, and no
further one sent, once the caller's signal aborts; a cancellation of the caller's task alone leaves it to finish (it is
shielded, as Node ties a call to the signal only).

The caches are Node's: the back-off (30 s per `url#model`, 16 keys, the oldest inserted evicted), the status requests
(the request itself, shared by every caller for 5 s, 16 keys), and each store's `ready` collections. Each runtime
keeps its own: Node's and these are never shared. Sums run left to right in doubles (Python's `sum()` is compensated
and gives other answers), every component becomes a float first, and float32 rounding is C's (`array("f")`).
Nothing here logs: every failure becomes None, 0, a status or False, as in Node.
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import hashlib
import math
import time
from array import array
from collections.abc import Awaitable, Callable, Generator, Iterable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Final, Literal, Protocol, TypeVar, cast

import ada_url
import anyio
import httpx

from ..core.jscompat import (
    UNDEFINED,
    JsonSyntaxError,
    is_js_number,
    js_json_dumps,
    js_json_loads,
    js_lower,
    js_slice,
    js_to_string,
    js_truthy,
    js_utf8,
    merge_surrogate_pairs,
    utf8_decode,
)
from ..core.jsregex import js_regex
from ..core.jsvalues import JsTypeError, js_get, object_lookup
from ..core.outbound import FetchFailed, Terminated, fetch_client, fetch_reply, node_env_proxy

__all__ = [
    "BACKOFF_MS",
    "DEFAULT_EMBEDDING_MODEL",
    "DEFAULT_MILVUS_URL",
    "RANKED_PASSAGE_MAX",
    "CallerSignal",
    "FetchFailed",
    "KnowledgeVectors",
    "MaySend",
    "MilvusVectorStore",
    "OllamaRanking",
    "Preparation",
    "Profile",
    "ProxyRefused",
    "Terminated",
    "VectorRow",
    "VectorStore",
    "VectorStoreError",
    "collection_for",
    "distinctive",
    "minimum_for",
    "passage_id",
    "profile_for",
    "unit_vector",
]

DEFAULT_EMBEDDING_MODEL: Final = "qwen3-embedding:0.6b"
DEFAULT_MILVUS_URL: Final = "http://127.0.0.1:19530"
RANKED_PASSAGE_MAX: Final = 96
PREPARE_MAX: Final = 3584
BATCH_SIZE: Final = 24
VECTOR_MAX: Final = 4096
RANK_TIMEOUT_MS: Final = 8_000
BATCH_TIMEOUT_MS: Final = 30_000
STATUS_TIMEOUT_MS: Final = 2_000
STATUS_REUSE_MS: Final = 5_000
BACKOFF_MS: Final = 30_000
KEYS_MAX: Final = 16
DISTINCT_Z: Final = 2.2
SMALL_POOL: Final = 8
SMALL_POOL_MARGIN: Final = 0.05
# vector-store.ts
SLICE: Final = 200
UPSERT_ROWS: Final = 100
TEXT_MAX: Final = 65_000
CALL_TIMEOUT_MS: Final = 15_000

_ID: Final = js_regex(r"^[0-9a-f]{64}$")
_COLLECTION: Final = js_regex(r"^[A-Za-z_][A-Za-z0-9_]{0,254}$")
_NOT_SLUG: Final = js_regex(r"[^a-z0-9]+", "g")
_SLUG_EDGES: Final = js_regex(r"^_+|_+$", "g")
_OTHER_SCRIPT: Final = js_regex(r"[^\p{Script=Latin}\p{N}\p{P}\p{S}\s]", "u")

T = TypeVar("T")


# --- errors -------------------------------------------------------------------------------------------------------


class ProxyRefused(FetchFailed):
    """A request Node's fetch would send through a proxy (NODE_USE_ENV_PROXY, core/outbound.py), refused before
    anything is sent. undici tunnels every proxied request with CONNECT; httpx forwards a plain-http one to the proxy
    whole, request line, headers and body, so no request of this client ever goes through a proxy."""


class Aborted(Exception):
    """The caller's signal aborted the request (an AbortError)."""


class VectorStoreError(Exception):
    """An `Error` vector-store.ts throws, with its message."""


# --- profiles, ids and the numbers ----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Profile:
    """embeddings.ts EmbeddingProfile: how a question and a passage are written for one model family, and its floors."""

    query_prefix: str
    passage_prefix: str
    latin: float
    other: float

    def query(self, question: str) -> str:
        return self.query_prefix + question

    def passage(self, text: str) -> str:
        return self.passage_prefix + text


_PROFILES: Final[Mapping[str, object]] = {
    "qwen3-embedding": Profile(
        "Instruct: Given a user question, retrieve passages that answer it\nQuery: ", "", 0.49, 0.49
    ),
    "nomic-embed-text": Profile("search_query: ", "search_document: ", 0.6, 0.75),
}
UNKNOWN_PROFILE: Final = Profile("", "", 0.75, 0.75)


def profile_for(model: str) -> Profile | None:
    """`PROFILES[model.split(":")[0]] ?? UNKNOWN_PROFILE`. None where the key is one of Object.prototype's own names
    (`constructor`, `__proto__`, `toString`, ...): there `profile.query` is undefined, so mapping with it throws."""
    found = object_lookup(_PROFILES, model.split(":")[0])
    if found is UNDEFINED:
        return UNKNOWN_PROFILE
    return found if isinstance(found, Profile) else None


def collection_for(model: str) -> str:
    """vector-store.ts collectionFor: the model's name lower-cased, runs of anything but a-z and 0-9 made `_`, `_`
    trimmed, 120 characters, after `knowledge_` (`model` when nothing is left)."""
    slug = js_slice(_SLUG_EDGES.sub("", _NOT_SLUG.sub("_", js_lower(merge_surrogate_pairs(model)))), 0, 120)
    return f"knowledge_{slug or 'model'}"


def passage_id(text: str) -> str:
    """A passage's id in the vector database: the SHA-256 hex of its text's UTF-8 as Node makes it (`js_utf8`)."""
    return hashlib.sha256(js_utf8(text)).hexdigest()


def minimum_for(profile: Profile, question: str) -> float:
    """The model's floor for this question: `other` when it holds a character outside Latin, numbers, punctuation,
    symbols and JavaScript's whitespace (`/[^\\p{Script=Latin}\\p{N}\\p{P}\\p{S}\\s]/u`), else `latin`."""
    return profile.other if _OTHER_SCRIPT.search(merge_surrogate_pairs(question)) else profile.latin


def _floats(values: Iterable[object]) -> list[float]:
    return [float(cast(float, value)) for value in values]


def distinctive(values: Sequence[float], minimum: float) -> Callable[[float], bool]:
    """embeddings.ts distinctive: which similarities of one query's pool (`values`) stand out in it. In a pool under 8,
    at least `minimum + 0.05`; else at least 2.2 population standard deviations above the pool's mean, which is read,
    with the spread, once here. The sums run left to right, as `reduce` does."""
    if len(values) < SMALL_POOL:
        return lambda similarity: similarity >= minimum + SMALL_POOL_MARGIN
    total = 0.0
    for value in values:
        total = total + value
    mean = total / len(values)
    squares = 0.0
    for value in values:
        difference = value - mean
        squares = squares + difference * difference
    spread = math.sqrt(squares / len(values))
    return lambda similarity: spread > 0 and (similarity - mean) / spread >= DISTINCT_Z


def _scored(profile: Profile, question: str, row: Sequence[object]) -> list[float]:
    minimum = minimum_for(profile, question)
    values = _floats(row)
    stands = distinctive(values, minimum)
    return [value if value >= minimum and stands(value) else 0.0 for value in values]


class InvalidEmbedding(Exception):
    """embeddings.ts throws "Invalid embedding vector" (or its length, or batch)."""


def unit_vector(value: object) -> array[float]:
    """embeddings.ts unitVector: a non-empty array of at most 4,096 finite numbers, divided by its length (the square
    root of a left-to-right sum of squares, in doubles), each rounded to float32."""
    if not isinstance(value, list) or not value or len(cast(list[object], value)) > VECTOR_MAX:
        raise InvalidEmbedding("Invalid embedding vector")
    items = cast(list[object], value)
    if not all(is_js_number(item) and math.isfinite(cast(float, item)) for item in items):
        raise InvalidEmbedding("Invalid embedding vector")
    numbers = _floats(items)
    total = 0.0
    for number in numbers:
        total = total + number * number
    length = math.sqrt(total)
    if not length or not math.isfinite(length):
        raise InvalidEmbedding("Invalid embedding vector length")
    return array("f", [number / length for number in numbers])


# --- the transport -------------------------------------------------------------------------------------------------

# Fetch's blocked ports (undici lib/web/fetch/constants.js): a request to one fails before it connects.
_BAD_PORTS: Final = frozenset({
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
    111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
    540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
    6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
})  # fmt: skip
# What undici adds to every request after the headers the code set, in its order (probed on Node 24.22, undici 7.30).
_UNDICI_DEFAULTS: Final = (
    ("accept", "*/*"),
    ("accept-language", "*"),
    ("sec-fetch-mode", "cors"),
    ("user-agent", "node"),
    ("accept-encoding", "gzip, deflate"),
)
_JSON_HEADERS: Final = (("content-type", "application/json"),)
_MILVUS_HEADERS: Final = (("content-type", "application/json"), ("accept", "application/json"))


def _usv(text: str) -> str:
    """`text` as a USVString, which `new URL` and fetch take: a lone surrogate becomes U+FFFD."""
    return js_utf8(text).decode("utf-8")


def parse_url(text: str, base: str | None = None) -> ada_url.URL:
    """`new URL(text, base)` (ada, the parser Node runs); JsTypeError ("Invalid URL") where it throws."""
    try:
        return ada_url.URL(_usv(text), base=None if base is None else _usv(base))
    except ValueError as error:
        raise JsTypeError("Invalid URL") from error


def _request_headers(url: ada_url.URL, given: Sequence[tuple[str, str]], body: bytes | None) -> list[tuple[str, str]]:
    names = {name for name, _ in given}
    headers = [("host", url.host), ("connection", "keep-alive"), *given]
    headers.extend((name, value) for name, value in _UNDICI_DEFAULTS if name not in names)
    if body is not None:
        headers.append(("content-length", str(len(body))))
    return headers


@dataclass
class _Reply:
    status: int
    body: bytes | None

    @property
    def ok(self) -> bool:
        return 200 <= self.status <= 299


class _Http:
    """undici's fetch over httpx (core/outbound.py `fetch_client`): one client, no proxy, no timeouts of its own."""

    def __init__(self, env: Mapping[str, str], network: httpx.AsyncBaseTransport | None) -> None:
        self._env = env
        self._network = network  # tests only: an httpx transport in place of the network
        self._http: httpx.AsyncClient | None = None

    def _client(self) -> httpx.AsyncClient:
        if self._http is None:
            # No per-phase timeouts: each caller bounds the whole request (connect, headers, body) itself.
            self._http = fetch_client(timeout=None, transport=self._network)
            self._http.headers.clear()  # no httpx defaults: the headers sent are exactly undici's
        return self._http

    async def fetch(
        self,
        method: Literal["GET", "POST"],
        url: str | ada_url.URL,
        given: Sequence[tuple[str, str]],
        body: bytes | None,
        *,
        read: Literal["always", "if-ok"],
    ) -> _Reply:
        """One fetch: the headers, then the body (`read="if-ok"`: a reply outside 200-299 has its body cancelled, as
        `response.body?.cancel()`). The caller bounds the time."""
        target = parse_url(url) if isinstance(url, str) else url
        if target.username or target.password:
            raise JsTypeError("Request cannot be constructed from a URL that includes credentials")
        if target.protocol not in ("http:", "https:"):
            raise FetchFailed()
        if target.port and int(target.port) in _BAD_PORTS:
            raise FetchFailed()  # "bad port"
        if node_env_proxy(self._env, target.href) is not None:
            raise ProxyRefused()
        client = self._client()
        request = client.build_request(method, target.href, headers=_request_headers(target, given, body), content=body)
        reply = await fetch_reply(client, request)
        try:
            if read == "if-ok" and not reply.ok:
                return _Reply(reply.status, None)
            return _Reply(reply.status, await reply.read())
        finally:
            await reply.aclose()

    async def aclose(self) -> None:
        client, self._http = self._http, None
        if client is not None:
            await client.aclose()


_BOM: Final = b"\xef\xbb\xbf"


def _json(body: bytes | None) -> object:
    """`response.json()` / `JSON.parse(await response.text())`: undici's utf8DecodeBytes drops a leading BOM, then its
    TextDecoder drops another; bad bytes become U+FFFD. -0 stays -0."""
    data = body or b""
    if data.startswith(_BOM):
        data = data[len(_BOM) :]
    return js_json_loads(utf8_decode(data, strip_bom=True), negative_zero=True)


def _body(value: object) -> bytes:
    return cast(str, js_json_dumps(value)).encode("utf-8")


def _iterated(value: object) -> list[object]:
    """`for (const item of value)` over what JSON gave: an array's items; a string's characters (none of which has a
    field, so nothing); anything else is not iterable and throws."""
    if isinstance(value, list):
        return cast(list[object], value)
    if isinstance(value, str):
        return []
    raise JsTypeError("is not iterable")


# --- the caller's signal ---------------------------------------------------------------------------------------------


class CallerSignal:
    """An AbortSignal the caller holds: `abort()` cuts a ranking's embedding request, or its Milvus call, at once, as
    the asker leaving or Ask's deadline does in Node."""

    def __init__(self) -> None:
        self._aborted = False
        self._scopes: set[anyio.CancelScope] = set()

    @property
    def aborted(self) -> bool:
        return self._aborted

    def abort(self) -> None:
        self._aborted = True
        for scope in list(self._scopes):
            scope.cancel()

    @contextmanager
    def watching(self, scope: anyio.CancelScope) -> Generator[None]:
        self._scopes.add(scope)
        try:
            yield
        finally:
            self._scopes.discard(scope)


# --- Milvus --------------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class VectorRow:
    """vector-store.ts VectorRow: a passage's id (lower-case SHA-256 hex), its unit vector (float32 values) and text."""

    id: str
    vector: Sequence[float]
    text: str


class VectorStore(Protocol):
    async def has(self, collection: str, ids: Sequence[str], signal: CallerSignal | None = None) -> list[bool]: ...

    async def put(self, collection: str, rows: Sequence[VectorRow], signal: CallerSignal | None = None) -> None: ...

    async def similarities(
        self,
        collection: str,
        queries: Sequence[Sequence[float]],
        ids: Sequence[str],
        signal: CallerSignal | None = None,
    ) -> list[list[float]]: ...

    async def ping(self) -> bool: ...


def _throw_if_aborted(signal: CallerSignal | None) -> None:
    if signal is not None and signal.aborted:
        raise Aborted()


def _check(collection: str, ids: Iterable[str] = ()) -> None:
    if not _COLLECTION.search(collection):
        raise VectorStoreError("Invalid collection name")
    if not all(_ID.search(id_) for id_ in ids):
        raise VectorStoreError("Invalid passage id")


def _in_list(ids: Sequence[str]) -> str:
    return "id in [" + ",".join(f'"{id_}"' for id_ in ids) + "]"


class MilvusVectorStore:
    """vector-store.ts createMilvusVectorStore, without a token: POST `/v2/vectordb/<path>` on the base's origin, each
    call bounded by `timeout_ms`, cut by the caller's `signal` and shielded from any other cancellation."""

    def __init__(self, http: _Http, url: str = DEFAULT_MILVUS_URL, *, timeout_ms: float = CALL_TIMEOUT_MS) -> None:
        self._url = url
        self._http = http
        self._timeout_s = timeout_ms / 1000
        self.ready: set[str] = set()  # collections known to exist and be loaded

    async def _call(self, path: str, body: Mapping[str, object], signal: CallerSignal | None = None) -> object:
        # Read here, so an address that is not a URL fails the call, as an unreachable database does.
        target = parse_url(f"/v2/vectordb/{path}", parse_url(self._url).href)
        reply = await self._post(target, _body(body), signal)
        try:
            answer = _json(reply.body)
        except JsonSyntaxError:
            raise VectorStoreError(f"Milvus answered {reply.status} with something that is not JSON") from None
        code = js_get(answer, "code")  # a null reply throws here (Node: reading 'code' or 'message')
        if not reply.ok or not (is_js_number(code) and code == 0):
            # The collection may be gone (dropped while this runs): the next use asks again.
            collection = body.get("collectionName")
            if isinstance(collection, str):
                self.ready.discard(collection)
            message = js_get(answer, "message")
            said = f"HTTP {reply.status}" if message is None or message is UNDEFINED else js_to_string(message)
            raise VectorStoreError(f"Milvus {path}: {said}")
        return js_get(answer, "data")

    async def _post(self, url: ada_url.URL, body: bytes, signal: CallerSignal | None) -> _Reply:
        _throw_if_aborted(signal)
        with (
            anyio.CancelScope(shield=True) as scope,
            contextlib.nullcontext() if signal is None else signal.watching(scope),
            anyio.fail_after(self._timeout_s),
        ):
            return await self._http.fetch("POST", url, _MILVUS_HEADERS, body, read="always")
        raise Aborted()  # only the signal cancels the shielded scope

    async def _exists(self, collection: str, signal: CallerSignal | None = None) -> bool:
        if collection in self.ready:
            return True
        has = js_get(await self._call("collections/has", {"collectionName": collection}, signal), "has")
        if js_truthy(has):
            self.ready.add(collection)
        return has is True

    async def _unless_gone(
        self, collection: str, none: T, signal: CallerSignal | None, read: Callable[[], Awaitable[T]]
    ) -> T:
        """`read`'s answer, or `none` where it failed because the collection is gone."""
        try:
            return await read()
        except Exception:
            there = True
            with contextlib.suppress(Exception):
                there = await self._exists(collection, signal)
            if there:
                raise
            return none

    async def _create(self, collection: str, dimension: int, signal: CallerSignal | None) -> None:
        if await self._exists(collection, signal):
            return
        try:
            # Strong consistency: a vector stored a moment ago is found by the next search. AUTOINDEX picks the index.
            await self._call(
                "collections/create",
                {
                    "collectionName": collection,
                    "params": {"consistencyLevel": "Strong"},
                    "schema": {
                        "autoId": False,
                        "enableDynamicField": False,
                        "fields": [
                            {"fieldName": "id", "dataType": "VarChar", "isPrimary": True,
                             "elementTypeParams": {"max_length": "64"}},
                            {"fieldName": "vector", "dataType": "FloatVector",
                             "elementTypeParams": {"dim": str(dimension)}},
                            {"fieldName": "text", "dataType": "VarChar", "elementTypeParams": {"max_length": "65535"}},
                        ],
                    },
                    "indexParams": [
                        {"fieldName": "vector", "indexName": "vector_idx", "metricType": "IP", "indexType": "AUTOINDEX"}
                    ],
                },
                signal,
            )  # fmt: skip
        except Exception:
            # Another request created it first.
            if not await self._exists(collection, signal):
                raise
        with contextlib.suppress(Exception):  # Node's `.catch(() => undefined)`
            await self._call("collections/load", {"collectionName": collection}, signal)
        _throw_if_aborted(signal)
        self.ready.add(collection)

    async def has(self, collection: str, ids: Sequence[str], signal: CallerSignal | None = None) -> list[bool]:
        _check(collection, ids)
        if not ids or not await self._exists(collection, signal):
            return [False for _ in ids]

        async def read() -> list[bool]:
            found: set[str] = set()
            for at in range(0, len(ids), SLICE):
                piece = ids[at : at + SLICE]
                query = {"collectionName": collection, "filter": _in_list(piece), "outputFields": ["id"]}
                rows = await self._call("entities/query", {**query, "limit": len(piece)}, signal)
                for row in _iterated(rows):
                    id_ = js_get(row, "id")
                    if isinstance(id_, str):
                        found.add(id_)
            return [id_ in found for id_ in ids]

        return await self._unless_gone(collection, [False for _ in ids], signal, read)

    async def put(self, collection: str, rows: Sequence[VectorRow], signal: CallerSignal | None = None) -> None:
        _check(collection, [row.id for row in rows])
        if not rows:
            return
        dimension = len(rows[0].vector)
        if any(len(row.vector) != dimension for row in rows):
            raise VectorStoreError("Vectors of different sizes")
        await self._create(collection, dimension, signal)
        for at in range(0, len(rows), UPSERT_ROWS):
            data = [
                {"id": row.id, "vector": list(row.vector), "text": js_slice(row.text, 0, TEXT_MAX)}
                for row in rows[at : at + UPSERT_ROWS]
            ]
            await self._call("entities/upsert", {"collectionName": collection, "data": data}, signal)

    async def similarities(
        self,
        collection: str,
        queries: Sequence[Sequence[float]],
        ids: Sequence[str],
        signal: CallerSignal | None = None,
    ) -> list[list[float]]:
        _check(collection, ids)

        def none() -> list[list[float]]:
            return [[0.0 for _ in ids] for _ in queries]

        if not ids or not queries or not await self._exists(collection, signal):
            return none()

        async def read() -> list[list[float]]:
            out = none()
            positions: dict[str, list[int]] = {}  # every place of each id: a passage may be in the pool more than once
            for index, id_ in enumerate(ids):
                positions.setdefault(id_, []).append(index)
            for at in range(0, len(ids), SLICE):
                piece = ids[at : at + SLICE]
                for row, vector in enumerate(queries):
                    hits = await self._call(
                        "entities/search",
                        {
                            "collectionName": collection, "data": [list(vector)], "annsField": "vector",
                            "limit": len(piece), "filter": _in_list(piece), "outputFields": ["id"],
                            "searchParams": {"metricType": "IP"},
                        },
                        signal,
                    )  # fmt: skip
                    for hit in _iterated(hits):
                        id_, distance = js_get(hit, "id"), js_get(hit, "distance")
                        if not isinstance(id_, str) or not is_js_number(distance):
                            continue
                        if math.isfinite(cast(float, distance)):
                            for index in positions.get(id_, ()):
                                out[row][index] = float(cast(float, distance))
            return out

        return await self._unless_gone(collection, none(), signal, read)

    async def ping(self) -> bool:
        try:
            await self._call("collections/list", {})
        except Exception:
            return False
        return True


# --- embeddings ------------------------------------------------------------------------------------------------------

# Whether the server lets a ranking send, or store, the queries and the passages at these places of what it was asked
# to rank (Slice 4d2). False: a value held since is in one of them, or the answer is over; nothing more is sent.
MaySend = Callable[[Sequence[int], Sequence[int]], Awaitable[bool]]


class Preparation(Protocol):
    """What one preparation embeds and stores, a batch at a time (in Slice 4d2, the server's own steps)."""

    async def ids(self) -> list[str]:
        """Every distinct text's id, in order."""
        ...

    async def texts(self, known: Sequence[object] | None) -> list[str] | None:
        """The next batch's texts to embed, None once none is left; the first time, with which ids are stored."""
        ...

    async def places(self) -> Sequence[int]:
        """Of the last batch's texts, once embedded, the places of those to store."""
        ...


class _Passages:
    """prepareKnowledgeVectors' own batches over texts given whole (nothing held): every one missing, once."""

    def __init__(self, passages: Sequence[str]) -> None:
        self._unique = list(dict.fromkeys(merge_surrogate_pairs(passage) for passage in passages))
        self._missing: list[str] = []
        self._at = 0
        self._batch: list[str] = []

    async def ids(self) -> list[str]:
        return [passage_id(passage) for passage in self._unique]

    async def texts(self, known: Sequence[object] | None) -> list[str] | None:
        if known is not None:
            missing = [passage for index, passage in enumerate(self._unique) if not _known(known, index)]
            self._missing = missing[:PREPARE_MAX]
        self._batch = self._missing[self._at : self._at + BATCH_SIZE]
        self._at += BATCH_SIZE
        return self._batch or None

    async def places(self) -> Sequence[int]:
        return range(len(self._batch))


@dataclass
class _Status:
    at: float
    task: asyncio.Task[str]


def _same_model(pulled: str, wanted: str) -> bool:
    return pulled == wanted or pulled == f"{wanted}:latest" or f"{pulled}:latest" == wanted


def _now_ms() -> float:
    return time.time() * 1000


class KnowledgeVectors:
    """The embeddings client and its caches (Node keeps them at module level): the back-off per `url#model`, the shared
    status requests, and the HTTP clients. `clock` is Date.now() (milliseconds), injectable for tests."""

    def __init__(
        self,
        env: Mapping[str, str] | None = None,
        *,
        clock: Callable[[], float] | None = None,
        network: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.http = _Http(env or {}, network)
        self.clock = clock or _now_ms
        self.unavailable_until: dict[str, float] = {}
        self.statuses: dict[str, _Status] = {}
        self._running: set[asyncio.Task[str]] = set()

    async def aclose(self) -> None:
        await self.http.aclose()

    def milvus_store(self, url: str = DEFAULT_MILVUS_URL, *, timeout_ms: float = CALL_TIMEOUT_MS) -> MilvusVectorStore:
        return MilvusVectorStore(self.http, url, timeout_ms=timeout_ms)

    def backed_off(self, runtime: str) -> bool:
        return self.unavailable_until.get(runtime, 0) > self.clock()

    def back_off(self, runtime: str) -> None:
        if len(self.unavailable_until) >= KEYS_MAX:
            del self.unavailable_until[next(iter(self.unavailable_until))]
        self.unavailable_until[runtime] = self.clock() + BACKOFF_MS

    async def embed_batch(
        self, url: str, model: str, keep_alive: float | str | None, inputs: Sequence[str]
    ) -> list[array[float]]:
        """embeddings.ts embedBatch (the caller bounds the time)."""
        body: dict[str, object] = {"model": model, "input": list(inputs), "truncate": False}
        if keep_alive is not None:
            body["keep_alive"] = keep_alive
        reply = await self.http.fetch("POST", url, _JSON_HEADERS, _body(body), read="if-ok")
        if not reply.ok:
            raise FetchFailed()  # "Local embeddings unavailable"
        embeddings = js_get(_json(reply.body), "embeddings")
        if not isinstance(embeddings, list) or len(cast(list[object], embeddings)) != len(inputs):
            raise InvalidEmbedding("Invalid embedding batch")
        return [unit_vector(vector) for vector in cast(list[object], embeddings)]

    def ranking(
        self,
        url: str,
        store: VectorStore,
        *,
        signal: CallerSignal | None = None,
        timeout_ms: float = RANK_TIMEOUT_MS,
        model: str = DEFAULT_EMBEDDING_MODEL,
        keep_alive: float | str | None = None,
        may_send: MaySend | None = None,
    ) -> OllamaRanking:
        """embeddings.ts ollamaKnowledgeRanking. `signal` is the caller's (the asker leaving, Ask's deadline);
        `may_send`, the server's held check before each batch and before the vectors are stored (Slice 4d2)."""
        return OllamaRanking(self, url, store, signal, timeout_ms, model, keep_alive, may_send)

    async def prepare(
        self,
        url: str,
        passages: Sequence[str],
        store: VectorStore,
        *,
        model: str = DEFAULT_EMBEDDING_MODEL,
        keep_alive: float | str | None = None,
        batch_timeout_ms: float = BATCH_TIMEOUT_MS,
    ) -> int:
        """embeddings.ts prepareKnowledgeVectors: how many passages it embedded and stored."""
        return await self.prepare_from(
            url, _Passages(passages), store, model=model, keep_alive=keep_alive, batch_timeout_ms=batch_timeout_ms
        )

    async def prepare_from(
        self,
        url: str,
        preparation: Preparation,
        store: VectorStore,
        *,
        model: str = DEFAULT_EMBEDDING_MODEL,
        keep_alive: float | str | None = None,
        batch_timeout_ms: float = BATCH_TIMEOUT_MS,
    ) -> int:
        """prepare's loop over a preparation's batches: nothing while backed off, nothing more after the first request
        that fails. A preparation that fails to give a batch ends it with its error."""
        profile = profile_for(model)
        runtime = f"{url}#{model}"
        collection = collection_for(model)
        if self.backed_off(runtime):
            return 0
        ids = await preparation.ids()
        try:
            known: Sequence[object] = await store.has(collection, ids)
        except Exception:
            return 0
        embedded = 0
        batch = await preparation.texts(known)
        while batch is not None:
            try:
                if profile is None:
                    raise JsTypeError("undefined is not a function")
                inputs = [profile.passage(text) for text in batch]
                with anyio.fail_after(batch_timeout_ms / 1000):
                    vectors = await self.embed_batch(url, model, keep_alive, inputs)
                rows = [
                    VectorRow(passage_id(batch[place]), vectors[place], batch[place])
                    for place in await preparation.places()
                ]
                if rows:
                    await store.put(collection, rows)
                embedded += len(rows)
            except Exception:
                break
            batch = await preparation.texts(None)
        return embedded

    async def model_status(self, url: str, model: str = DEFAULT_EMBEDDING_MODEL, now: float | None = None) -> str:
        """embeddings.ts embeddingModelStatus: "ready", "ollama-not-running", "model-not-pulled" or "unreachable". The
        request is shared by every caller for 5 s; never raises."""
        at = self.clock() if now is None else now
        key = f"{url}#{model}"
        known = self.statuses.get(key)
        if known is not None and at - known.at < STATUS_REUSE_MS:
            return await asyncio.shield(known.task)
        task = asyncio.get_running_loop().create_task(self._status(url, model))
        self._running.add(task)
        task.add_done_callback(self._running.discard)
        if len(self.statuses) >= KEYS_MAX:
            del self.statuses[next(iter(self.statuses))]
        self.statuses[key] = _Status(at, task)
        return await asyncio.shield(task)

    async def _status(self, url: str, model: str) -> str:
        try:
            tags = parse_url("/api/tags", url)
            with anyio.fail_after(STATUS_TIMEOUT_MS / 1000):
                reply = await self.http.fetch("GET", tags, (), None, read="if-ok")
            if not reply.ok:
                return "unreachable"
            models = js_get(_json(reply.body), "models")
            names: list[str] = []
            if isinstance(models, list):
                for row in cast(list[object], models):
                    fields: Mapping[str, object] = cast(Mapping[str, object], row) if isinstance(row, dict) else {}
                    names.extend(value for value in (fields.get("name"), fields.get("model")) if isinstance(value, str))
            return "ready" if any(_same_model(name, model) for name in names) else "model-not-pulled"
        except Exception as error:
            return "ollama-not-running" if isinstance(error, FetchFailed) and error.refused else "unreachable"


def _known(known: Sequence[object], index: int) -> bool:
    return index < len(known) and js_truthy(known[index])


class OllamaRanking:
    """What ollamaKnowledgeRanking returns: `await ranking(queries, passages)` and `await ranking.cached(passages)`."""

    def __init__(
        self,
        vectors: KnowledgeVectors,
        url: str,
        store: VectorStore,
        signal: CallerSignal | None,
        timeout_ms: float,
        model: str,
        keep_alive: float | str | None,
        may_send: MaySend | None = None,
    ) -> None:
        self._may_send = may_send
        self._vectors = vectors
        self._url = url
        self._store = store
        self._signal = signal
        self._timeout_s = timeout_ms / 1000
        self._model = model
        self._keep_alive = keep_alive
        self._profile = profile_for(model)
        self._runtime = f"{url}#{model}"
        self._collection = collection_for(model)

    def _cut(self, deadline: float) -> None:
        """`callSignal.throwIfAborted()`: the caller aborted, or the ranking's own time ran out."""
        if self._signal is not None and self._signal.aborted:
            raise Aborted()
        if anyio.current_time() >= deadline:
            raise TimeoutError()

    async def _bounded(self, deadline: float, work: Callable[[], Awaitable[T]]) -> T:
        """`work` under the ranking's signal: cut when the caller aborts or the budget is spent."""
        self._cut(deadline)
        with anyio.CancelScope(deadline=deadline) as scope:
            if self._signal is None:
                return await work()
            with self._signal.watching(scope):
                return await work()
        if self._signal is not None and self._signal.aborted:
            raise Aborted()
        raise TimeoutError()

    async def __call__(self, queries: Sequence[str], passages: Sequence[str]) -> list[list[float]] | None:
        vectors = self._vectors
        if vectors.backed_off(self._runtime):
            return None
        vectors.unavailable_until.pop(self._runtime, None)
        profile = self._profile
        if profile is None:
            raise JsTypeError("undefined is not a function")  # queries.map(profile.query), outside the try
        texts = [merge_surrogate_pairs(passage) for passage in passages]
        query_inputs = [profile.query(question) for question in queries]
        ids = [passage_id(text) for text in texts]
        deadline = anyio.current_time() + self._timeout_s
        try:
            known = await self._store.has(self._collection, ids, self._signal)
            missing = [index for index in range(len(texts)) if not _known(known, index)]
            if len(missing) > RANKED_PASSAGE_MAX:
                return None
            self._cut(deadline)
            requested = [*query_inputs, *(profile.passage(texts[index]) for index in missing)]
            embedded: list[array[float]] = []
            for at in range(0, len(requested), BATCH_SIZE):
                batch = requested[at : at + BATCH_SIZE]
                if self._may_send is not None:
                    places = range(at, at + len(batch))
                    asked = [place for place in places if place < len(query_inputs)]
                    sent = [missing[place - len(query_inputs)] for place in places if place >= len(query_inputs)]
                    if not await self._may_send(asked, sent):
                        return None  # as a HeldSince: not backed off
                work = functools.partial(vectors.embed_batch, self._url, self._model, self._keep_alive, batch)
                embedded.extend(await self._bounded(deadline, work))
            dimensions = len(embedded[0]) if embedded else 0
            if not dimensions or any(len(vector) != dimensions for vector in embedded):
                return None
            if missing and self._may_send is not None and not await self._may_send((), missing):
                return None
            if missing:
                await self._store.put(
                    self._collection,
                    [
                        VectorRow(ids[index], embedded[len(query_inputs) + offset], texts[index])
                        for offset, index in enumerate(missing)
                    ],
                    self._signal,
                )
            asked_vectors = embedded[: len(query_inputs)]
            scored = await self._store.similarities(self._collection, asked_vectors, ids, self._signal)
            return [_scored(profile, question, scored[index]) for index, question in enumerate(queries)]
        except Exception:
            self._failed()
            return None

    def _failed(self) -> None:
        """A failure that was not the asker leaving: nothing is asked of this runtime for 30 seconds."""
        if not (self._signal is not None and self._signal.aborted):
            self._vectors.back_off(self._runtime)

    async def cached(self, passages: Sequence[str]) -> list[bool]:
        """Which passages already have a vector: all False while backed off, or on a store failure (which backs off)."""
        none = [False for _ in passages]
        if self._vectors.backed_off(self._runtime):
            return none
        try:
            return await self._store.has(
                self._collection, [passage_id(merge_surrogate_pairs(passage)) for passage in passages], self._signal
            )
        except Exception:
            self._failed()
            return none
