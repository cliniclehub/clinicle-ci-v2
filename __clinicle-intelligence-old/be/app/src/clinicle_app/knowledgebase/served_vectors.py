"""The Knowledge Base's embeddings and vector database, reached by this app (Slice 4d2, OMB_PYTHON_VECTORS).

The Node server turns this on at launch (the handshake's `vectors`: the vector database's address, never a token). It
then has this app rank each Ask it answers (ask.py, with the server's permit and checks) and, while this app writes the
Knowledge Base, runs the vectors' preparation here, one call of its own for each (be/ai/server/python-app/vectors.ts):

    POST /internal/kb-vectors, and while it runs, in turn, the host socket's questions about it:
    /v1/kb-vector-job {}              -> {url, model, keepAlive?, ids}
    /v1/kb-vector-texts {known} | {}  -> {texts} | {done: true}   (`known` the first time: which ids Milvus has)
    /v1/kb-vector-store {}            -> {places}                 (of those texts, once embedded, which to store)

Every text, and every check of the values the server holds secret, is the server's: a batch's texts arrive only as that
batch may be sent, and what is stored is asked once its vectors are in. This app asks Milvus and the Ollama itself
(vectors.py). Its back-off and caches are its own, apart from the server's. No text, id or vector is logged.
"""

from __future__ import annotations

import json
import math
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Final, cast

from starlette.requests import Request
from starlette.types import Receive, Scope, Send

from ..core.host import HostClient, HostError
from ..core.js_response import JsJSONResponse
from ..core.jsvalues import JsTypeError
from ..core.principal import Principal, is_server_call
from .vectors import KnowledgeVectors, MilvusVectorStore, parse_url

VECTORS_PATH: Final = "/internal/kb-vectors"
_JOB: Final = "/v1/kb-vector-job"
_TEXTS: Final = "/v1/kb-vector-texts"
_STORE: Final = "/v1/kb-vector-store"
_LOOPBACK: Final = frozenset({"localhost", "127.0.0.1", "[::1]"})


@dataclass
class ServedVectors:
    """The embeddings client and the one vector store of this process, and how often each was used (the health
    route's)."""

    client: KnowledgeVectors
    store: MilvusVectorStore
    ranked: int = 0
    prepared: int = 0

    @classmethod
    def at(cls, env: Mapping[str, str], milvus: str) -> ServedVectors:
        client = KnowledgeVectors(env)
        return cls(client, client.milvus_store(milvus))

    def counts(self) -> dict[str, int]:
        return {"ranked": self.ranked, "prepared": self.prepared}

    async def aclose(self) -> None:
        await self.client.aclose()


def loopback_embed_url(url: str) -> bool:
    """Whether `url` is an embedding address as the server builds one (embeddings.ts loopbackEmbeddingUrl): a loopback
    Ollama's /api/embed over http, with no user name, password, query or fragment. Anything else, a `data:` URL
    included, is never asked."""
    try:
        parsed = parse_url(url)
    except JsTypeError:
        return False
    plain = not (parsed.username or parsed.password or parsed.search or parsed.hash)
    return parsed.protocol == "http:" and parsed.hostname in _LOOPBACK and plain and parsed.pathname == "/api/embed"


@dataclass(frozen=True)
class Embedding:
    """Where to embed and how, as the server gave it."""

    url: str
    model: str
    keep_alive: float | str | None


def embedding_of(raw: object, what: str) -> Embedding:
    """`{url, model, keepAlive?}` of the server's answer `what`; a HostError when it is not one."""
    fields = cast(dict[str, object], raw) if isinstance(raw, dict) else {}
    url, model, keep_alive = fields.get("url"), fields.get("model"), fields.get("keepAlive")
    number = isinstance(keep_alive, int | float) and not isinstance(keep_alive, bool) and math.isfinite(keep_alive)
    if not isinstance(url, str) or not loopback_embed_url(url) or not isinstance(model, str):
        raise HostError(f"the server answered {what} with no local embedding model")
    if "keepAlive" in fields and not (number or isinstance(keep_alive, str)):
        raise HostError(f"the server answered {what} with no keep_alive it could mean")
    return Embedding(url, model, cast("float | str | None", keep_alive))


def _strings(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in cast(list[object], value))


class _ServerPreparation:
    """vectors.Preparation, each step asked of the server."""

    def __init__(self, host: HostClient, rid: str, ids: list[str]) -> None:
        self._host = host
        self._rid = rid
        self._ids = ids
        self._batch = 0

    async def ids(self) -> list[str]:
        return self._ids

    async def texts(self, known: Sequence[object] | None) -> list[str] | None:
        stored = None
        if known is not None:
            stored = [index < len(known) and known[index] is True for index in range(len(self._ids))]
        answer = await self._host.kb_vector(self._rid, _TEXTS, {} if stored is None else {"known": stored})
        if answer.get("done") is True:
            return None
        texts = answer.get("texts")
        if not _strings(texts) or not texts:
            raise HostError(f"the server answered {_TEXTS} with no texts")
        batch = cast(list[str], texts)
        self._batch = len(batch)
        return batch

    async def places(self) -> Sequence[int]:
        places = (await self._host.kb_vector(self._rid, _STORE, {})).get("places")
        valid = isinstance(places, list) and all(
            type(place) is int and 0 <= place < self._batch for place in cast(list[object], places)
        )
        if not valid:
            raise HostError(f"the server answered {_STORE} with no places")
        return cast(list[int], places)


def _log(event: str, **fields: object) -> None:
    print(json.dumps({"service": "clinicle-app", "event": event, **fields}), file=sys.stderr, flush=True)


@dataclass
class VectorJobEndpoint:
    """An ASGI app for `/internal/kb-vectors`: one preparation, to its end."""

    host: HostClient
    vectors: ServedVectors

    async def run(self, rid: str) -> int:
        job = await self.host.kb_vector(rid, _JOB, {})
        embedding = embedding_of(job, _JOB)
        ids = job.get("ids")
        if not _strings(ids):
            raise HostError(f"the server answered {_JOB} with no ids")
        self.vectors.prepared += 1
        return await self.vectors.client.prepare_from(
            embedding.url,
            _ServerPreparation(self.host, rid, cast(list[str], ids)),
            self.vectors.store,
            model=embedding.model,
            keep_alive=embedding.keep_alive,
        )

    async def respond(self, request: Request) -> JsJSONResponse:
        principal = getattr(request.state, "principal", None)
        if not is_server_call(principal):
            return JsJSONResponse({"error": "only the server prepares the vectors"}, status_code=403)
        if request.method != "POST":
            return JsJSONResponse({"error": "method not allowed"}, status_code=405)
        try:
            return JsJSONResponse({"embedded": await self.run(cast(Principal, principal).request_id)})
        except Exception as error:  # the server ended the preparation, or this app failed: never its content
            _log("kb-vectors", failed=type(error).__name__)
            return JsJSONResponse({"error": "the preparation did not end"}, status_code=500)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        response = await self.respond(Request(scope, receive))
        await response(scope, receive, send)
