"""Milvus REST client + embedding helpers (stubbed HTTP; no live Docker)."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.v1.knowledge_base.embeddings import (
    EmbeddingError,
    embed_batch,
    unit_vector,
)
from app.v1.knowledge_base.vectors import (
    MilvusVectorStore,
    VectorRow,
    VectorStoreError,
    collection_for,
    vectors_enabled,
)


def test_collection_for_slugs_model_name():
    assert collection_for("text-embedding-3-small") == "knowledge_text_embedding_3_small"
    assert collection_for("Qwen3-Embedding:0.6b") == "knowledge_qwen3_embedding_0_6b"


def test_vectors_enabled_flag(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_VECTORS", raising=False)
    assert vectors_enabled() is False
    monkeypatch.setenv("INTELLIGENCE_VECTORS", "1")
    assert vectors_enabled() is True
    monkeypatch.setenv("INTELLIGENCE_VECTORS", "false")
    assert vectors_enabled() is False


def test_unit_vector_normalizes():
    vec = unit_vector([3.0, 4.0])
    assert abs(vec[0] - 0.6) < 1e-6
    assert abs(vec[1] - 0.8) < 1e-6


def test_unit_vector_rejects_empty():
    with pytest.raises(EmbeddingError):
        unit_vector([])


def test_embed_batch_returns_none_without_key(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_EMBEDDING_API_KEY", raising=False)
    monkeypatch.delenv("INTELLIGENCE_MODEL_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert embed_batch(["hello"]) is None


def test_embed_batch_uses_openai_shape(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_EMBEDDING_API_KEY", "test-key")
    monkeypatch.setenv("INTELLIGENCE_EMBEDDING_MODEL", "text-embedding-3-small")

    def send(url, headers=None, json=None, timeout=None):
        assert url.endswith("/embeddings")
        assert headers["authorization"] == "Bearer test-key"
        assert json["input"] == ["a", "b"]
        return SimpleNamespace(
            status_code=200,
            json=lambda: {
                "data": [
                    {"index": 1, "embedding": [0.0, 1.0]},
                    {"index": 0, "embedding": [1.0, 0.0]},
                ]
            },
        )

    out = embed_batch(["a", "b"], send=send)
    assert out is not None
    assert len(out) == 2
    assert abs(out[0][0] - 1.0) < 1e-6
    assert abs(out[1][1] - 1.0) < 1e-6


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


def test_milvus_upsert_creates_and_writes():
    calls: list[tuple[str, dict]] = []

    def send(url, headers=None, json=None):
        path = url.split("/v2/vectordb/")[-1]
        calls.append((path, json))
        if path == "collections/has":
            # First has → false, after create → true
            created = any(p == "collections/create" for p, _ in calls[:-1])
            return _FakeResponse(200, {"code": 0, "data": {"has": created}})
        return _FakeResponse(200, {"code": 0, "data": {}})

    store = MilvusVectorStore(url="http://milvus.test:19530", send=send)
    org = str(uuid4())
    kb = str(uuid4())
    doc = str(uuid4())
    store.upsert(
        "knowledge_test_model",
        [
            VectorRow(
                id="42",
                organization_id=org,
                knowledge_base_id=kb,
                document_id=doc,
                vector=[1.0, 0.0],
                text="clinic intake",
            )
        ],
    )
    paths = [p for p, _ in calls]
    assert "collections/has" in paths
    assert "collections/create" in paths
    assert "entities/upsert" in paths
    create_body = next(body for p, body in calls if p == "collections/create")
    field_names = [f["fieldName"] for f in create_body["schema"]["fields"]]
    assert field_names == [
        "id",
        "organization_id",
        "knowledge_base_id",
        "document_id",
        "vector",
        "text",
    ]
    upsert_body = next(body for p, body in calls if p == "entities/upsert")
    assert upsert_body["data"][0]["organization_id"] == org
    assert upsert_body["data"][0]["knowledge_base_id"] == kb


def test_milvus_search_filters_org_and_kb():
    org = uuid4()
    kb = uuid4()

    def send(url, headers=None, json=None):
        path = url.split("/v2/vectordb/")[-1]
        if path == "collections/has":
            return _FakeResponse(200, {"code": 0, "data": {"has": True}})
        if path == "entities/search":
            assert f'organization_id == "{org}"' in json["filter"]
            assert f'knowledge_base_id == "{kb}"' in json["filter"]
            return _FakeResponse(
                200,
                {
                    "code": 0,
                    "data": [
                        {
                            "id": "7",
                            "distance": 0.91,
                            "organization_id": str(org),
                            "knowledge_base_id": str(kb),
                            "document_id": str(uuid4()),
                            "text": "billing handoff",
                        }
                    ],
                },
            )
        return _FakeResponse(200, {"code": 0, "data": {}})

    store = MilvusVectorStore(url="http://milvus.test:19530", send=send)
    store.ready.add("knowledge_test_model")
    hits = store.search(
        "knowledge_test_model",
        [1.0, 0.0],
        organization_id=org,
        knowledge_base_id=kb,
        limit=5,
    )
    assert len(hits) == 1
    assert hits[0]["id"] == "7"
    assert hits[0]["distance"] == 0.91


def test_milvus_error_raises():
    def send(url, headers=None, json=None):
        return _FakeResponse(200, {"code": 1, "message": "boom"})

    store = MilvusVectorStore(url="http://milvus.test:19530", send=send)
    with pytest.raises(VectorStoreError, match="boom"):
        store._call("collections/list", {})
    assert store.ping() is False
