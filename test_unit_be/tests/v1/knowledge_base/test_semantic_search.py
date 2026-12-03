"""Semantic search path: Milvus ranking + hybrid fallback (mocked DB/HTTP)."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.v1.knowledge_base.services import KnowledgeBaseService
from app.v1.knowledge_base.vectors import VectorStoreError


def _q(result=None, *, all_rows=None):
    q = MagicMock()
    q.filter.return_value = q
    q.order_by.return_value = q
    q.join.return_value = q
    q.limit.return_value = q
    q.first.return_value = result
    q.all.return_value = all_rows if all_rows is not None else []
    return q


def _base_row(org_id, kb_id):
    now = datetime.now(timezone.utc)
    return SimpleNamespace(
        id=kb_id,
        organization_id=org_id,
        name="Clinic FAQ",
        description=None,
        created_by=uuid4(),
        created_at=now,
        updated_at=now,
    )


def test_semantic_falls_back_when_flag_off(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_VECTORS", raising=False)
    org_id = uuid4()
    kb_id = uuid4()
    doc = SimpleNamespace(id=uuid4(), title="Billing")
    chunk = SimpleNamespace(
        id=1,
        chunk_index=0,
        content="Clinic billing handoff checklist",
        embedding_hint={"topTokens": {"billing": 1, "handoff": 1}},
        document_id=doc.id,
        knowledge_base_id=kb_id,
        organization_id=org_id,
    )
    db = MagicMock()
    db.query.side_effect = [
        _q(result=_base_row(org_id, kb_id)),
        _q(all_rows=[(chunk, doc)]),
    ]
    result = KnowledgeBaseService.search(
        db, org_id, kb_id, "billing handoff", mode="semantic"
    )
    assert result.mode == "semantic"
    assert result.hits
    assert result.hits[0].document_title == "Billing"


def test_semantic_uses_milvus_when_enabled(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_VECTORS", "1")
    org_id = uuid4()
    kb_id = uuid4()
    doc_id = uuid4()
    doc = SimpleNamespace(id=doc_id, title="Intake")
    chunk = SimpleNamespace(
        id=99,
        chunk_index=0,
        content="Patient intake checklist",
        document_id=doc_id,
        knowledge_base_id=kb_id,
        organization_id=org_id,
    )
    db = MagicMock()
    db.query.side_effect = [
        _q(result=_base_row(org_id, kb_id)),
        _q(all_rows=[(chunk, doc)]),
    ]

    fake_store = MagicMock()
    fake_store.search.return_value = [
        {
            "id": "99",
            "distance": 0.87,
            "organization_id": str(org_id),
            "knowledge_base_id": str(kb_id),
            "document_id": str(doc_id),
            "text": "Patient intake checklist",
        }
    ]

    with (
        patch(
            "app.v1.knowledge_base.services.embed_one",
            return_value=[1.0, 0.0],
        ),
        patch(
            "app.v1.knowledge_base.services.get_vector_store",
            return_value=fake_store,
        ),
        patch(
            "app.v1.knowledge_base.services.embedding_model",
            return_value="text-embedding-3-small",
        ),
    ):
        result = KnowledgeBaseService.search(
            db, org_id, kb_id, "intake form", limit=5, mode="semantic"
        )

    assert result.mode == "semantic"
    assert len(result.hits) == 1
    assert result.hits[0].score == 870
    assert result.hits[0].content == "Patient intake checklist"
    fake_store.search.assert_called_once()
    kwargs = fake_store.search.call_args.kwargs
    assert kwargs["organization_id"] == org_id
    assert kwargs["knowledge_base_id"] == kb_id


def test_semantic_falls_back_on_vector_error(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_VECTORS", "1")
    org_id = uuid4()
    kb_id = uuid4()
    doc = SimpleNamespace(id=uuid4(), title="Billing")
    chunk = SimpleNamespace(
        id=1,
        chunk_index=0,
        content="Clinic billing handoff checklist",
        embedding_hint={"topTokens": {"billing": 1}},
        document_id=doc.id,
        knowledge_base_id=kb_id,
        organization_id=org_id,
    )
    db = MagicMock()
    # base lookup, then hybrid candidate query after semantic failure
    db.query.side_effect = [
        _q(result=_base_row(org_id, kb_id)),
        _q(all_rows=[(chunk, doc)]),
    ]

    with (
        patch(
            "app.v1.knowledge_base.services.embed_one",
            return_value=[1.0, 0.0],
        ),
        patch(
            "app.v1.knowledge_base.services.get_vector_store",
            side_effect=VectorStoreError("down"),
        ),
    ):
        result = KnowledgeBaseService.search(
            db, org_id, kb_id, "billing", mode="semantic"
        )

    assert result.mode == "semantic"
    assert result.hits
    assert "billing" in result.hits[0].content.lower()


def test_sync_document_vectors_noops_when_disabled(monkeypatch):
    monkeypatch.delenv("INTELLIGENCE_VECTORS", raising=False)
    chunk = SimpleNamespace(
        id=1,
        content="x",
        organization_id=uuid4(),
        knowledge_base_id=uuid4(),
        document_id=uuid4(),
    )
    with patch("app.v1.knowledge_base.services.embed_batch") as embed:
        KnowledgeBaseService._sync_document_vectors([chunk])
        embed.assert_not_called()


def test_sync_document_vectors_upserts(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_VECTORS", "1")
    org = uuid4()
    kb = uuid4()
    doc = uuid4()
    chunk = SimpleNamespace(
        id=5,
        content="clinic notes",
        organization_id=org,
        knowledge_base_id=kb,
        document_id=doc,
    )
    fake_store = MagicMock()
    with (
        patch(
            "app.v1.knowledge_base.services.embed_batch",
            return_value=[[1.0, 0.0]],
        ),
        patch(
            "app.v1.knowledge_base.services.get_vector_store",
            return_value=fake_store,
        ),
        patch(
            "app.v1.knowledge_base.services.embedding_model",
            return_value="text-embedding-3-small",
        ),
    ):
        KnowledgeBaseService._sync_document_vectors(
            [chunk],
            replace_document=(org, kb, doc),
        )
    fake_store.delete_by_document.assert_called_once()
    fake_store.upsert.assert_called_once()
    rows = fake_store.upsert.call_args.args[1]
    assert rows[0].id == "5"
    assert rows[0].organization_id == str(org)
