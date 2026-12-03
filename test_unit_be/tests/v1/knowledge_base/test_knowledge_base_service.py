"""KnowledgeBaseService chunking, CRUD, search, and tenant scoping (mocked DB)."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from app.common.business_exceptions import (
    AuthorizationError,
    BadRequestError,
    ConflictError,
    NotFoundError,
)
from app.v1.data_protection.schema import DeidentifyPreviewResponse
from app.v1.knowledge_base.schema import (
    KnowledgeAskRequest,
    KnowledgeBaseCreate,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeSearchHit,
    KnowledgeSearchResponse,
)
from app.v1.knowledge_base.services import (
    CHUNK_SIZE,
    KnowledgeBaseService,
    _chunk_text,
    _score_chunk,
)


def _q(result=None, *, all_rows=None, scalar=0):
    q = MagicMock()
    q.filter.return_value = q
    q.order_by.return_value = q
    q.join.return_value = q
    q.limit.return_value = q
    q.first.return_value = result
    q.all.return_value = all_rows if all_rows is not None else []
    q.scalar.return_value = scalar
    return q


def _base_row(**overrides):
    now = datetime.now(timezone.utc)
    data = {
        "id": uuid4(),
        "organization_id": uuid4(),
        "name": "Clinic FAQ",
        "description": "Help docs",
        "created_by": uuid4(),
        "created_at": now,
        "updated_at": now,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def _document_row(**overrides):
    now = datetime.now(timezone.utc)
    data = {
        "id": uuid4(),
        "knowledge_base_id": uuid4(),
        "organization_id": uuid4(),
        "title": "Welcome",
        "filename": "welcome.txt",
        "content_type": "text/plain",
        "content_text": "Hello world clinic guide",
        "size_bytes": 24,
        "created_by": uuid4(),
        "created_at": now,
        "updated_at": now,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def test_chunk_text_small_and_overlapping():
    assert _chunk_text("  short  ") == ["short"]
    assert _chunk_text("   ") == []

    long_text = "a" * (CHUNK_SIZE + 100)
    chunks = _chunk_text(long_text)
    assert len(chunks) >= 2
    assert all(len(chunk) <= CHUNK_SIZE for chunk in chunks)


def test_score_chunk_phrase_and_tokens():
    assert _score_chunk("clinic hours", "Our clinic hours are 9-5") > 0
    assert _score_chunk("clinic hours", "hours at the clinic desk") > 0
    assert _score_chunk("xyz", "unrelated content") == 0
    assert _score_chunk("   ", "anything") == 0


def test_create_knowledge_base_conflict_and_success():
    db = MagicMock()
    org_id = uuid4()
    user_id = uuid4()
    payload = KnowledgeBaseCreate(name="FAQ", description=None)

    db.query.return_value = _q(SimpleNamespace(id=uuid4()))
    with pytest.raises(ConflictError):
        KnowledgeBaseService.create_knowledge_base(db, org_id, user_id, payload)

    created = _base_row(organization_id=org_id, name="FAQ", created_by=user_id)
    db.query.side_effect = [
        _q(None),  # name clash check
        _q(scalar=0),  # document count in response
    ]
    db.add = MagicMock()
    db.commit = MagicMock()
    db.refresh = MagicMock(side_effect=lambda row: setattr(row, "id", created.id) or setattr(row, "created_at", created.created_at) or setattr(row, "updated_at", created.updated_at) or setattr(row, "organization_id", org_id) or setattr(row, "name", "FAQ") or setattr(row, "description", None) or setattr(row, "created_by", user_id))

    result = KnowledgeBaseService.create_knowledge_base(db, org_id, user_id, payload)
    assert result.name == "FAQ"
    assert result.organization_id == org_id
    db.add.assert_called_once()
    db.commit.assert_called_once()


def test_list_and_get_and_update_and_delete_scoped():
    db = MagicMock()
    org_id = uuid4()
    other_org = uuid4()
    row = _base_row(organization_id=org_id, name="A")

    db.query.return_value = _q(all_rows=[row], scalar=2)
    listed = KnowledgeBaseService.list_knowledge_bases(db, org_id)
    assert len(listed) == 1
    assert listed[0].document_count == 2

    db.query.return_value = _q(row, scalar=2)
    got = KnowledgeBaseService.get_knowledge_base(db, org_id, row.id)
    assert got.id == row.id

    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        KnowledgeBaseService.get_knowledge_base(db, other_org, row.id)

    db.query.side_effect = [
        _q(row),  # get base
        _q(None),  # name clash
        _q(scalar=1),  # document count
    ]
    updated = KnowledgeBaseService.update_knowledge_base(
        db, org_id, row.id, KnowledgeBaseUpdate(name="Renamed", description="d")
    )
    assert row.name == "Renamed"
    assert updated.name == "Renamed"

    db.query.side_effect = None
    db.query.return_value = _q(row)
    KnowledgeBaseService.delete_knowledge_base(db, org_id, row.id)
    db.delete.assert_called_once_with(row)
    db.commit.assert_called()


def test_create_document_chunks_and_rejects_empty():
    db = MagicMock()
    org_id = uuid4()
    user_id = uuid4()
    kb_id = uuid4()
    base = _base_row(id=kb_id, organization_id=org_id)
    payload = KnowledgeDocumentCreate(
        title="Guide",
        filename="guide.md",
        content_type="text/markdown",
        content_text="# Hello\n\nClinic hours are 9-5.",
    )
    protected = SimpleNamespace(
        text=payload.content_text,
        redaction_count=0,
        decision="allow-local",
    )

    db.query.return_value = _q(base)
    with patch(
        "app.v1.knowledge_base.services.DataProtectionService.protect_text",
        return_value=protected,
    ):
        with patch("app.v1.knowledge_base.services._chunk_text", return_value=[]):
            with pytest.raises(BadRequestError, match="no searchable chunks"):
                KnowledgeBaseService.create_document(db, org_id, user_id, kb_id, payload)

    db.query.return_value = _q(base)
    db.add = MagicMock()
    doc_id = uuid4()

    def _flush():
        # Mimic DB assigning a UUID primary key before chunk inserts.
        for args, _kwargs in db.add.call_args_list:
            obj = args[0]
            if getattr(obj, "title", None) == "Guide" and getattr(obj, "id", None) is None:
                obj.id = doc_id

    db.flush = MagicMock(side_effect=_flush)
    db.commit = MagicMock()

    def _refresh(row):
        if getattr(row, "id", None) is None:
            row.id = doc_id
        row.created_at = datetime.now(timezone.utc)
        row.updated_at = row.created_at

    db.refresh = MagicMock(side_effect=_refresh)

    with patch(
        "app.v1.knowledge_base.services.DataProtectionService.protect_text",
        return_value=protected,
    ):
        created = KnowledgeBaseService.create_document(db, org_id, user_id, kb_id, payload)
    assert created.title == "Guide"
    assert created.content_type == "text/markdown"
    # document + one chunk
    assert db.add.call_count >= 2
    db.flush.assert_called_once()
    db.commit.assert_called_once()


def test_document_list_get_delete_tenant_scope():
    db = MagicMock()
    org_id = uuid4()
    kb_id = uuid4()
    base = _base_row(id=kb_id, organization_id=org_id)
    doc = _document_row(knowledge_base_id=kb_id, organization_id=org_id)

    db.query.side_effect = [_q(base), _q(all_rows=[doc])]
    listed = KnowledgeBaseService.list_documents(db, org_id, kb_id)
    assert len(listed) == 1
    assert listed[0].content_text is None

    db.query.side_effect = None
    db.query.return_value = _q(doc)
    got = KnowledgeBaseService.get_document(db, org_id, kb_id, doc.id)
    assert got.content_text == doc.content_text

    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        KnowledgeBaseService.get_document(db, org_id, kb_id, uuid4())

    db.query.return_value = _q(doc)
    KnowledgeBaseService.delete_document(db, org_id, kb_id, doc.id)
    db.delete.assert_called_once_with(doc)


def test_search_ranks_hits_and_requires_query():
    db = MagicMock()
    org_id = uuid4()
    kb_id = uuid4()
    base = _base_row(id=kb_id, organization_id=org_id)
    document = _document_row(
        knowledge_base_id=kb_id,
        organization_id=org_id,
        title="Hours",
    )
    chunk = SimpleNamespace(
        chunk_index=0,
        content="Our clinic hours are posted daily",
        organization_id=org_id,
        knowledge_base_id=kb_id,
        document_id=document.id,
    )

    with pytest.raises(BadRequestError, match="query cannot be empty"):
        KnowledgeBaseService.search(db, org_id, kb_id, "   ")

    db.query.side_effect = [
        _q(base),  # base lookup
        _q(all_rows=[(chunk, document)]),  # chunk join query
    ]
    result = KnowledgeBaseService.search(db, org_id, kb_id, "clinic hours", limit=5)
    assert result.query == "clinic hours"
    assert len(result.hits) == 1
    assert result.hits[0].document_title == "Hours"
    assert result.hits[0].score > 0


def test_search_respects_org_scope_via_base_lookup():
    db = MagicMock()
    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        KnowledgeBaseService.search(db, uuid4(), uuid4(), "clinic")


def test_ask_returns_citations_and_uses_stub_when_egress_blocked():
    db = MagicMock()
    org_id = uuid4()
    kb_id = uuid4()
    user_id = uuid4()
    doc_id = uuid4()
    protected = DeidentifyPreviewResponse(
        text="What are clinic hours?",
        redaction_count=0,
        decision="allow-local",
    )
    search = KnowledgeSearchResponse(
        query=protected.text,
        hits=[
            KnowledgeSearchHit(
                document_id=doc_id,
                document_title="Hours",
                chunk_index=0,
                content="Clinic hours are 8 to 5",
                score=4,
            )
        ],
    )

    with (
        patch.object(KnowledgeBaseService, "_get_base_or_404"),
        patch(
            "app.v1.knowledge_base.services.DataProtectionService.protect_text",
            return_value=protected,
        ),
        patch.object(KnowledgeBaseService, "search", return_value=search),
        patch(
            "app.v1.knowledge_base.services.DataProtectionService.assert_model_egress_allowed",
            side_effect=AuthorizationError("blocked"),
        ),
        patch("app.v1.knowledge_base.services.get_model_provider") as hosted,
        patch("app.v1.knowledge_base.services.InsightsService.record_usage"),
        patch("app.v1.knowledge_base.services.InsightsService.record_trace"),
    ):
        result = KnowledgeBaseService.ask(
            db,
            org_id,
            user_id,
            kb_id,
            KnowledgeAskRequest(question="What are clinic hours?"),
        )

    hosted.assert_not_called()
    assert result.stubbed is True
    assert result.provider == "stub"
    assert result.decision == "allow-local"
    assert len(result.citations) == 1
    assert result.citations[0].document_id == doc_id
    assert result.citations[0].document_title == "Hours"
    assert "Clinic hours are 8 to 5" in result.answer
    db.commit.assert_called_once()
