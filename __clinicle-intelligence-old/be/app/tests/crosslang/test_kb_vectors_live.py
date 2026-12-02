"""Slice 4 step d1 on the real systems: Node's vector client and the Python one against a local Milvus and Ollama.

Opt-in and local only, as be/ai/server/agent-platform/semantic/semantic.live.integration.test.ts:

    OMB_TEST_MILVUS_URL='http://127.0.0.1:19530'
    OMB_TEST_OLLAMA_EMBED='{"url":"http://127.0.0.1:11434","model":"qwen3-embedding:0.6b"}'

and skipped unless both answer. Every collection either client touches is `knowledge_it_<8 hex>_<slug>` through a
renaming store (kb_vectors_driver.ts `renamed`, kb_vectors_runner.py `Renamed`), which refuses any other name; each
test drops its own by prefix in a `finally`, reads the shared `knowledge_qwen3_embedding_0_6b`'s row count (count(*)
and collections/get_stats) before and after and requires it unchanged, and requires every collection that is not its
own to be the same before and after. Nothing is ever written to a collection that existed before. The texts are
synthetic (the semantic-eval corpus of knowledge-base/semantic-eval.integration.test.ts).

The cases: Node writes and Python reads, and the reverse (the same has and search rows); one library prepared by
each (how alike Ollama's vectors are from one run to the next); a create race between the two (one schema, both
succeed); the semantic-eval corpus ranked by both with qwen3 (scores within 1e-3, the same floor and distinctive
decisions); a passage twice in one upsert.
"""

from __future__ import annotations

import functools
import json
import math
import os
import random
import secrets
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, cast

import anyio
import httpx
import pytest

from clinicle_app.knowledgebase.vectors import collection_for, passage_id

from ..contract.launcher import node_24
from .kb_vectors_runner import run_job
from .test_kb_vectors_parity import NodeDriver

pytestmark = [pytest.mark.crosslang, pytest.mark.live]

MILVUS = os.environ.get("OMB_TEST_MILVUS_URL") or ""
_EMBED = json.loads(os.environ["OMB_TEST_OLLAMA_EMBED"]) if os.environ.get("OMB_TEST_OLLAMA_EMBED") else None
OLLAMA = str(_EMBED["url"]).rstrip("/") if _EMBED else ""
MODEL = str(_EMBED["model"]) if _EMBED else ""
SHARED = "knowledge_qwen3_embedding_0_6b"
TOLERANCE = 1e-3

PASSAGES = [
    "Vacation requests need at least 5 working days of notice.",
    "Sick leave longer than 3 days requires a medical certificate.",
    "New staff collect their ID badge from reception on the first day.",
    "Mandatory fire safety training must be completed within 30 days of starting.",
    "Expense claims are submitted to Finance within 60 days of purchase.",
    "Domestic hotel stays are reimbursed up to 150 USD per night.",
    "Mileage is reimbursed at 0.45 USD per kilometre for approved trips.",
    "Parking fines are never reimbursed.",
    "Defibrillators are calibrated by Biomedical Engineering every 6 months.",
    "The crash cart is checked daily by the ward nurse in charge.",
    "Hand hygiene audits are run monthly by Infection Control.",
    "تفتح العيادة الخارجية من الساعة الثامنة صباحاً حتى الرابعة عصراً.",
    "يجب على المرضى إحضار بطاقة الهوية عند كل زيارة.",
]
QUESTIONS = [
    "How much notice do vacation requests need?",
    "Who calibrates the defibrillators?",
    "How often is the hand hygiene audit run?",
    "How far ahead must I ask for annual leave?",
    "When do I need a doctor's note for being ill?",
    "Where do newcomers pick up their access card?",
    "What is the maximum I can claim for accommodation?",
    "How much do I get back for driving my own car?",
    "Who inspects the resuscitation trolley?",
    "كم يوماً من الإشعار تحتاج طلبات الإجازة؟",
    "ما الحد الأقصى لتعويض الفندق في الليلة؟",
    "من يقوم بمعايرة أجهزة إزالة الرجفان؟",
    "متى تفتح العيادة الخارجية؟",
    "ماذا يجب أن يحضر المريض في الزيارة؟",
    "What is the cafeteria menu on Fridays?",
    "Who won the football match last night?",
    "How do I reset the printer on floor 3?",
    "ما هو سعر تذكرة الطيران إلى دبي؟",
]


def _milvus(path: str, body: dict[str, Any]) -> dict[str, Any]:
    reply = httpx.post(f"{MILVUS}/v2/vectordb/{path}", json=body, timeout=30)
    return cast(dict[str, Any], reply.json())


def _reachable() -> str | None:
    if not MILVUS or not _EMBED:
        return "set OMB_TEST_MILVUS_URL and OMB_TEST_OLLAMA_EMBED to run against a local Milvus and Ollama"
    try:
        if _milvus("collections/list", {}).get("code") != 0:
            return f"Milvus at {MILVUS} did not answer"
        tags = httpx.get(f"{OLLAMA}/api/tags", timeout=5).json()
    except (httpx.HTTPError, ValueError) as error:
        return f"Milvus or Ollama is not reachable: {error}"
    if not any(MODEL in (row.get("name"), row.get("model")) for row in tags.get("models", [])):
        return f"Ollama at {OLLAMA} has no {MODEL}"
    return None


def _collections() -> list[str]:
    return sorted(cast(list[str], _milvus("collections/list", {}).get("data") or []))


def _count(collection: str) -> tuple[int, int]:
    """The row count by count(*) (Strong consistency, the collection's own) and by collections/get_stats."""
    counted = _milvus("entities/query", {"collectionName": collection, "filter": "", "outputFields": ["count(*)"]})
    stats = _milvus("collections/get_stats", {"collectionName": collection})
    assert counted.get("code") == 0 and stats.get("code") == 0, (counted, stats)
    return int(counted["data"][0]["count(*)"]), int(stats["data"]["rowCount"])


@contextmanager
def _isolated(count: int = 1) -> Iterator[list[str]]:
    """Prefixes of this test's own; every collection under them is dropped afterwards, and the shared collection's
    rows and every other collection are the same before and after."""
    reason = _reachable()
    if reason:
        pytest.skip(reason)
    prefixes = [f"knowledge_it_{secrets.token_hex(4)}_" for _ in range(count)]
    before = _collections()
    assert not any(name.startswith(tuple(prefixes)) for name in before)
    shared = _count(SHARED) if SHARED in before else None
    try:
        yield prefixes
    finally:
        for name in _collections():
            if name.startswith(tuple(prefixes)):
                assert _milvus("collections/drop", {"collectionName": name}).get("code") == 0, name
        after = _collections()
        assert after == before, (before, after)
        if shared is not None:
            assert _count(SHARED) == shared, (shared, _count(SHARED))


@pytest.fixture(scope="module")
def node() -> Iterator[NodeDriver]:
    binary, reason = node_24()
    if binary is None:
        pytest.skip(reason)
    driver = NodeDriver(binary)
    yield driver
    driver.close()


def _job(prefix: str, ops: list[dict[str, Any]], number: int = 0) -> dict[str, Any]:
    urls = {"embed": f"{OLLAMA}/api/embed"}
    return {
        "id": number,
        "clock": int(time.time() * 1000),
        "urls": urls,
        "store": {"url": MILVUS},
        "live": prefix,
        "ops": ops,
    }


def _python(job: dict[str, Any]) -> list[dict[str, Any]]:
    return anyio.run(functools.partial(run_job, job))


def _values(results: list[dict[str, Any]]) -> list[Any]:
    out: list[Any] = []
    for result in results:
        assert "threw" not in result, result
        out.append(json.loads(result["value"]))
    return out


def _query_vector(seed: int, dim: int = 1024) -> list[float]:
    rng = random.Random(seed)
    vector = [rng.uniform(-1, 1) for _ in range(dim)]
    length = math.sqrt(sum(value * value for value in vector))
    return [value / length for value in vector]


def _reads(ids: list[str]) -> list[dict[str, Any]]:
    collection = collection_for(MODEL)
    queries = [_query_vector(1), _query_vector(2)]
    return [
        {"op": "has", "collection": collection, "ids": ids},
        {"op": "similarities", "collection": collection, "queries": queries, "ids": ids},
    ]


def test_node_writes_python_reads_and_the_reverse(node: NodeDriver) -> None:
    ids = [passage_id(text) for text in PASSAGES]
    for writer in ("node", "python"):
        with _isolated() as (prefix,):
            write = [{"op": "prepare", "passages": PASSAGES, "model": MODEL}]
            wrote = node.run(_job(prefix, write)) if writer == "node" else _python(_job(prefix, write))
            assert _values(wrote) == [len(PASSAGES)]
            node_reads = _values(node.run(_job(prefix, _reads(ids))))
            python_reads = _values(_python(_job(prefix, _reads(ids))))
            assert node_reads[0] == [True] * len(PASSAGES)
            assert python_reads == node_reads, writer
            # Each reads the other's vectors: nothing is left to prepare.
            again = [{"op": "prepare", "passages": PASSAGES, "model": MODEL}]
            reader = _python if writer == "node" else node.run
            assert _values(reader(_job(prefix, again))) == [0]


def test_one_library_prepared_by_each(node: NodeDriver) -> None:
    ids = [passage_id(text) for text in PASSAGES]
    with _isolated(2) as (node_prefix, python_prefix):
        write = [{"op": "prepare", "passages": PASSAGES, "model": MODEL}]
        assert _values(node.run(_job(node_prefix, write))) == [len(PASSAGES)]
        assert _values(_python(_job(python_prefix, write))) == [len(PASSAGES)]
        from_node = _values(_python(_job(node_prefix, _reads(ids))))[1]
        from_python = _values(_python(_job(python_prefix, _reads(ids))))[1]
        worst = max(
            abs(left - right)
            for row, other in zip(from_node, from_python, strict=True)
            for left, right in zip(row, other, strict=True)
        )
        print(f"largest difference between Node's and Python's stored vectors (inner products): {worst}")
        assert worst <= TOLERANCE


def test_a_create_race_between_the_two(node: NodeDriver) -> None:
    for round_ in range(3):
        with _isolated() as (prefix,):

            def rows(base: int) -> list[dict[str, Any]]:
                return [
                    {"id": f"{base + at:064x}", "vector": [1.0, 0.0, 0.0, float(at)], "text": f"row {at}"}
                    for at in range(3)
                ]

            node.send(_job(prefix, [{"op": "put", "collection": "knowledge_race", "rows": rows(0)}], round_))
            python = _python(_job(prefix, [{"op": "put", "collection": "knowledge_race", "rows": rows(100)}], round_))
            from_node = node.receive(round_)
            assert [result.get("threw") for result in from_node + python] == [None, None], (from_node, python)
            name = f"{prefix}race"
            described = _milvus("collections/describe", {"collectionName": name})["data"]
            vector = next(field for field in described["fields"] if field["name"] == "vector")
            assert {param["key"]: param["value"] for param in vector["params"]}["dim"] == "4"
            assert _count(name)[0] == 6


def test_the_semantic_eval_corpus_ranked_by_both(node: NodeDriver) -> None:
    with _isolated(2) as (node_prefix, python_prefix):
        rank = {"op": "rank", "queries": QUESTIONS, "passages": PASSAGES, "model": MODEL, "timeoutMs": 120_000}
        from_node = _values(node.run(_job(node_prefix, [rank])))[0]
        from_python = _values(_python(_job(python_prefix, [rank])))[0]
        # Python ranking against the vectors Node stored: only the questions are embedded.
        on_node_vectors = _values(_python(_job(node_prefix, [rank])))[0]
        assert from_node is not None and from_python is not None and on_node_vectors is not None
        for other in (from_python, on_node_vectors):
            worst = max(
                abs(left - right)
                for row, theirs in zip(from_node, other, strict=True)
                for left, right in zip(row, theirs, strict=True)
            )
            kept = [[score > 0 for score in row] for row in from_node]
            assert [[score > 0 for score in row] for row in other] == kept
            print(f"largest score difference: {worst}; kept {sum(map(sum, kept))} of {len(QUESTIONS) * len(PASSAGES)}")
            assert worst <= TOLERANCE


def test_a_passage_twice_in_one_upsert(node: NodeDriver) -> None:
    """answer.ts can hand rank one passage twice; Node then embeds it twice and upserts two rows of one id at once."""
    twice = [PASSAGES[0], PASSAGES[1], PASSAGES[0]]
    with _isolated() as (prefix,):
        rank = {"op": "rank", "queries": [QUESTIONS[0]], "passages": twice, "model": MODEL, "timeoutMs": 120_000}
        from_node = _values(node.run(_job(prefix, [rank])))[0]
        from_python = _values(_python(_job(prefix, [rank])))[0]
        assert from_node is not None and from_python is not None
        assert from_node[0][0] == 0 and from_python[0][0] == 0  # only the last position of an id is scored
        name = prefix + collection_for(MODEL).removeprefix("knowledge_")
        counted, _ = _count(name)
        print(f"rows after one upsert holding an id twice: {counted}")
        assert counted >= 2
