"""Runs one case's operations through the Python client (knowledgebase/vectors.py) as kb_vectors_driver.ts runs them
through Node's: the same results, the same error names, the same clock."""

from __future__ import annotations

import asyncio
import math
import time
from array import array
from collections.abc import Callable, Mapping, Sequence
from typing import Any, cast

from clinicle_app.core.jscompat import JsonSyntaxError, js_json_dumps
from clinicle_app.core.jsvalues import JsTypeError
from clinicle_app.knowledgebase.ranking import knowledge_passage_texts
from clinicle_app.knowledgebase.vectors import (
    DEFAULT_EMBEDDING_MODEL,
    Aborted,
    CallerSignal,
    FetchFailed,
    InvalidEmbedding,
    KnowledgeVectors,
    Terminated,
    VectorRow,
    VectorStore,
    VectorStoreError,
)

LIVE_PREFIX_PATTERN = r"^knowledge_it_[0-9a-f]{8}_"


def category(error: BaseException) -> str:
    """The driver's name for what Node threw."""
    if isinstance(error, TimeoutError):
        return "timeout"
    if isinstance(error, Aborted):
        return "abort"
    if isinstance(error, FetchFailed):
        return "fetch failed"
    if isinstance(error, Terminated):
        return "terminated"
    if isinstance(error, JsonSyntaxError):
        return "SyntaxError"
    if isinstance(error, JsTypeError):
        return "TypeError"
    if isinstance(error, VectorStoreError | InvalidEmbedding):
        return f"Error: {error}"
    return f"python {type(error).__name__}: {error}"


def _marked(value: object) -> object:
    if isinstance(value, float) and value == 0 and math.copysign(1, value) < 0:
        return "-0"
    if isinstance(value, list):
        return [_marked(item) for item in cast(list[object], value)]
    return value


def shown(value: object) -> str:
    """`JSON.stringify` with -0 told apart, as the driver's `shown`."""
    return cast(str, js_json_dumps(_marked(value)))


class Renamed:
    """The live tests' store: every collection renamed under their prefix, any other name refused."""

    def __init__(self, store: VectorStore, prefix: str) -> None:
        import re

        if not re.match(LIVE_PREFIX_PATTERN, prefix):
            raise ValueError(f"refused prefix {prefix}")
        self.store = store
        self.prefix = prefix

    def name(self, collection: str) -> str:
        import re

        target = self.prefix + collection.removeprefix("knowledge_")
        if not re.match(LIVE_PREFIX_PATTERN, target):
            raise VectorStoreError(f"refused collection {target}")
        return target

    async def has(self, collection: str, ids: Sequence[str], signal: CallerSignal | None = None) -> list[bool]:
        return await self.store.has(self.name(collection), ids, signal)

    async def put(self, collection: str, rows: Sequence[VectorRow], signal: CallerSignal | None = None) -> None:
        await self.store.put(self.name(collection), rows, signal)

    async def similarities(
        self,
        collection: str,
        queries: Sequence[Sequence[float]],
        ids: Sequence[str],
        signal: CallerSignal | None = None,
    ) -> list[list[float]]:
        return await self.store.similarities(self.name(collection), queries, ids, signal)

    async def ping(self) -> bool:
        return await self.store.ping()


class Runner:
    def __init__(self, job: Mapping[str, Any], vectors: KnowledgeVectors, clock: list[float]) -> None:
        self.job = job
        self.vectors = vectors
        self.clock = clock
        store_spec = job["store"]
        self.store: VectorStore | Exception
        try:
            milvus = vectors.milvus_store(store_spec["url"], timeout_ms=store_spec.get("timeoutMs") or 15_000)
            self.store = Renamed(milvus, job["live"]) if job.get("live") else milvus
        except Exception as error:
            self.store = VectorStoreError(f"store: {category(error)}")

    def _passages(self, op: Mapping[str, Any]) -> list[str]:
        if "library" in op:
            return knowledge_passage_texts(op["library"], bool(op.get("deidentify")))
        return list(op["passages"])

    async def run(self, op: Mapping[str, Any]) -> dict[str, Any]:
        started = time.perf_counter()

        def done(result: dict[str, Any]) -> dict[str, Any]:
            return {**result, "ms": round((time.perf_counter() - started) * 1000)}

        url = self.job["urls"][op.get("url", "embed")]
        model = op.get("model", DEFAULT_EMBEDDING_MODEL)
        keep_alive = op.get("keepAlive")
        try:
            if op["op"] == "advance":
                self.clock[0] += op["ms"]
                return {"value": "null"}
            if op["op"] == "together":
                return {"values": list(await asyncio.gather(*(self.run(one) for one in op["ops"])))}
            if op["op"] == "status":
                now = None if "now" not in op else self.job["clock"] + op["now"]
                return done({"value": shown(await self.vectors.model_status(url, model, now))})
            store = self.store
            if isinstance(store, Exception):
                raise store
            if op["op"] in ("rank", "cached"):
                signal = CallerSignal()
                timer: asyncio.TimerHandle | None = None
                if op.get("abort") == "before":
                    signal.abort()
                elif isinstance(op.get("abort"), int):
                    timer = asyncio.get_running_loop().call_later(op["abort"] / 1000, signal.abort)
                try:
                    ranking = self.vectors.ranking(
                        url, store, signal=signal, timeout_ms=op.get("timeoutMs", 8_000), model=model,
                        keep_alive=keep_alive,
                    )  # fmt: skip
                    if op["op"] == "cached":
                        return done({"value": shown(await ranking.cached(self._passages(op)))})
                    queries = list(op["queries"])
                    return done({"value": shown(await ranking(queries, self._passages(op)))})
                finally:
                    if timer is not None:
                        timer.cancel()
            if op["op"] == "prepare":
                count = await self.vectors.prepare(
                    url, self._passages(op), store, model=model, keep_alive=keep_alive,
                    batch_timeout_ms=op.get("batchTimeoutMs") or 30_000,
                )  # fmt: skip
                return done({"value": shown(count)})
            if op["op"] == "has":
                return done({"value": shown(await store.has(op["collection"], op["ids"]))})
            if op["op"] == "put":
                rows = [VectorRow(row["id"], array("f", row["vector"]), row["text"]) for row in op["rows"]]
                await store.put(op["collection"], rows)
                return done({"value": "null"})
            if op["op"] == "similarities":
                queries = [array("f", query) for query in op["queries"]]
                return done({"value": shown(await store.similarities(op["collection"], queries, op["ids"]))})
            if op["op"] == "ping":
                return done({"value": shown(await store.ping())})
            raise ValueError(f"unknown op {op['op']}")
        except Exception as error:
            return done({"threw": category(error)})


async def run_job(
    job: Mapping[str, Any], *, env: Mapping[str, str] | None = None, finished: Callable[[], None] | None = None
) -> list[dict[str, Any]]:
    """`finished` runs (in a thread) after the last operation, while the client still holds its connections: the stub
    stops there, so that the connections end from its side, as Node's do."""
    clock = [float(job["clock"])]
    vectors = KnowledgeVectors(env, clock=lambda: clock[0])
    runner = Runner(job, vectors, clock)
    try:
        try:
            return [await runner.run(op) for op in job["ops"]]
        finally:
            if finished is not None:
                await asyncio.to_thread(finished)
    finally:
        await vectors.aclose()
