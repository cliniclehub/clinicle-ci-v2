from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy import and_, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import (
    AuthorizationError,
    BadRequestError,
    ConflictError,
    NotFoundError,
)
from app.v1.data_protection.services import DataProtectionService
from app.v1.intelligence_insights.schema import UsageEventCreate
from app.v1.intelligence_insights.services import InsightsService
from app.v1.knowledge_base.model import KnowledgeBase, KnowledgeChunk, KnowledgeDocument
from app.v1.knowledge_base.model_provider import (
    ModelMessage,
    StubModelProvider,
    get_model_provider,
)
from app.v1.knowledge_base.schema import (
    KnowledgeAskCitation,
    KnowledgeAskRequest,
    KnowledgeAskResponse,
    KnowledgeBaseCreate,
    KnowledgeBaseResponse,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeDocumentResponse,
    KnowledgeSearchHit,
    KnowledgeSearchResponse,
    MAX_DOCUMENT_BYTES,
)

class_logger = get_logger(__name__)

CHUNK_SIZE = 1200
CHUNK_OVERLAP = 150
MAX_SEARCH_HITS = 20


def _chunk_text(text: str) -> List[str]:
    cleaned = text.strip()
    if not cleaned:
        return []
    if len(cleaned) <= CHUNK_SIZE:
        return [cleaned]

    chunks: List[str] = []
    start = 0
    length = len(cleaned)
    while start < length:
        end = min(start + CHUNK_SIZE, length)
        piece = cleaned[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= length:
            break
        start = max(end - CHUNK_OVERLAP, start + 1)
    return chunks


def _score_chunk(query: str, content: str) -> int:
    query_lower = query.lower()
    content_lower = content.lower()
    if query_lower in content_lower:
        return content_lower.count(query_lower) * 10 + len(query_lower)
    tokens = [token for token in query_lower.split() if token]
    if not tokens:
        return 0
    return sum(content_lower.count(token) for token in tokens)


class KnowledgeBaseService:
    #---------------------------------
    # Knowledge bases
    #---------------------------------
    @staticmethod
    def create_knowledge_base(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        payload: KnowledgeBaseCreate,
    ) -> KnowledgeBaseResponse:
        method_logger = class_logger.get_method_logger("create_knowledge_base")
        method_logger.info(
            "Creating knowledge base",
            extra={"organization_id": str(organization_id), "knowledge_base_name": payload.name},
        )

        existing = (
            db.query(KnowledgeBase)
            .filter(
                KnowledgeBase.organization_id == organization_id,
                KnowledgeBase.name == payload.name,
            )
            .first()
        )
        if existing:
            raise ConflictError(f"A knowledge base named '{payload.name}' already exists")

        row = KnowledgeBase(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            method_logger.error("Failed to create knowledge base", exc_info=True, extra={
                "organization_id": str(organization_id),
            })
            raise ConflictError("A knowledge base with that name already exists") from exc

        return KnowledgeBaseService._to_base_response(db, row)

    @staticmethod
    def list_knowledge_bases(
        db: Session,
        organization_id: UUID,
    ) -> List[KnowledgeBaseResponse]:
        rows = (
            db.query(KnowledgeBase)
            .filter(KnowledgeBase.organization_id == organization_id)
            .order_by(KnowledgeBase.name.asc())
            .all()
        )
        return [KnowledgeBaseService._to_base_response(db, row) for row in rows]

    @staticmethod
    def get_knowledge_base(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
    ) -> KnowledgeBaseResponse:
        row = KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)
        return KnowledgeBaseService._to_base_response(db, row)

    @staticmethod
    def update_knowledge_base(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        payload: KnowledgeBaseUpdate,
    ) -> KnowledgeBaseResponse:
        method_logger = class_logger.get_method_logger("update_knowledge_base")
        row = KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)

        if payload.name is not None and payload.name != row.name:
            clash = (
                db.query(KnowledgeBase)
                .filter(
                    KnowledgeBase.organization_id == organization_id,
                    KnowledgeBase.name == payload.name,
                    KnowledgeBase.id != knowledge_base_id,
                )
                .first()
            )
            if clash:
                raise ConflictError(f"A knowledge base named '{payload.name}' already exists")
            row.name = payload.name

        if payload.description is not None:
            row.description = payload.description

        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            method_logger.error("Failed to update knowledge base", exc_info=True, extra={
                "knowledge_base_id": str(knowledge_base_id),
            })
            raise ConflictError("A knowledge base with that name already exists") from exc

        return KnowledgeBaseService._to_base_response(db, row)

    @staticmethod
    def delete_knowledge_base(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
    ) -> None:
        row = KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # Documents
    #---------------------------------
    @staticmethod
    def create_document(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        knowledge_base_id: UUID,
        payload: KnowledgeDocumentCreate,
    ) -> KnowledgeDocumentResponse:
        method_logger = class_logger.get_method_logger("create_document")
        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)

        protected = DataProtectionService.protect_text(
            db,
            organization_id,
            text=payload.content_text,
            purpose="knowledge-base",
            actor_user_id=user_id,
            resource_type="knowledge_document",
            commit=False,
        )
        content_text = protected.text

        size_bytes = len(content_text.encode("utf-8"))
        if size_bytes > MAX_DOCUMENT_BYTES:
            raise BadRequestError(f"document exceeds {MAX_DOCUMENT_BYTES} bytes")

        chunks = _chunk_text(content_text)
        if not chunks:
            raise BadRequestError("document content produced no searchable chunks")

        document = KnowledgeDocument(
            knowledge_base_id=knowledge_base_id,
            organization_id=organization_id,
            title=payload.title,
            filename=payload.filename,
            content_type=payload.content_type,
            content_text=content_text,
            size_bytes=size_bytes,
            created_by=user_id,
        )
        db.add(document)
        db.flush()

        for index, content in enumerate(chunks):
            db.add(
                KnowledgeChunk(
                    document_id=document.id,
                    knowledge_base_id=knowledge_base_id,
                    organization_id=organization_id,
                    chunk_index=index,
                    content=content,
                )
            )

        try:
            db.commit()
            db.refresh(document)
        except IntegrityError as exc:
            db.rollback()
            method_logger.error("Failed to create knowledge document", exc_info=True, extra={
                "knowledge_base_id": str(knowledge_base_id),
            })
            raise BadRequestError("Failed to create knowledge document") from exc

        method_logger.info(
            "Created knowledge document",
            extra={
                "knowledge_base_id": str(knowledge_base_id),
                "document_id": str(document.id),
                "chunk_count": len(chunks),
            },
        )
        return KnowledgeBaseService._to_document_response(document, include_content=True)

    @staticmethod
    def list_documents(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
    ) -> List[KnowledgeDocumentResponse]:
        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)
        rows = (
            db.query(KnowledgeDocument)
            .filter(
                KnowledgeDocument.organization_id == organization_id,
                KnowledgeDocument.knowledge_base_id == knowledge_base_id,
            )
            .order_by(KnowledgeDocument.created_at.desc())
            .all()
        )
        return [
            KnowledgeBaseService._to_document_response(row, include_content=False)
            for row in rows
        ]

    @staticmethod
    def get_document(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
    ) -> KnowledgeDocumentResponse:
        row = KnowledgeBaseService._get_document_or_404(
            db, organization_id, knowledge_base_id, document_id
        )
        return KnowledgeBaseService._to_document_response(row, include_content=True)

    @staticmethod
    def delete_document(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
    ) -> None:
        row = KnowledgeBaseService._get_document_or_404(
            db, organization_id, knowledge_base_id, document_id
        )
        db.delete(row)
        db.commit()

    #---------------------------------
    # Ask with citations
    #---------------------------------
    @staticmethod
    def ask(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        knowledge_base_id: UUID,
        payload: KnowledgeAskRequest,
    ) -> KnowledgeAskResponse:
        method_logger = class_logger.get_method_logger("ask")
        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)

        protected = DataProtectionService.protect_text(
            db,
            organization_id,
            text=payload.question,
            purpose="knowledge-base",
            actor_user_id=user_id,
            resource_type="knowledge_base",
            resource_id=knowledge_base_id,
            commit=False,
        )

        search = KnowledgeBaseService.search(
            db,
            organization_id,
            knowledge_base_id,
            protected.text,
            limit=payload.limit or 5,
        )
        citations = [
            KnowledgeAskCitation(
                document_id=hit.document_id,
                document_title=hit.document_title,
                chunk_index=hit.chunk_index,
                content=hit.content,
                score=hit.score,
            )
            for hit in search.hits
        ]
        context = "\n\n".join(
            f"[{idx + 1}] {hit.document_title}: {hit.content}"
            for idx, hit in enumerate(search.hits)
        )

        # local-only policy must not call a hosted model even when API keys exist
        egress_allowed = True
        try:
            DataProtectionService.assert_model_egress_allowed(
                db, organization_id, "knowledge-base"
            )
        except AuthorizationError:
            egress_allowed = False
            method_logger.info(
                "Hosted model egress blocked; using stub provider",
                extra={"organization_id": str(organization_id)},
            )

        provider = get_model_provider() if egress_allowed else StubModelProvider()
        completion = provider.complete(
            [
                ModelMessage(
                    role="system",
                    content=(
                        "Answer the user's question using only the knowledge-base excerpts. "
                        "If excerpts are insufficient, say what is missing.\n\n"
                        f"Excerpts:\n{context or 'No excerpts matched.'}"
                    ),
                ),
                ModelMessage(role="user", content=protected.text),
            ],
            model=payload.model,
        )

        InsightsService.record_usage(
            db,
            organization_id,
            UsageEventCreate(
                event_type="knowledge_base.ask",
                resource_type="knowledge_base",
                resource_id=knowledge_base_id,
                metadata={
                    "stubbed": completion.stubbed,
                    "provider": completion.provider,
                    "citation_count": len(citations),
                },
            ),
            actor_user_id=user_id,
            commit=False,
        )
        InsightsService.record_trace(
            db,
            organization_id,
            trace_type="knowledge_base.ask",
            resource_type="knowledge_base",
            resource_id=knowledge_base_id,
            detail={"provider": completion.provider, "stubbed": completion.stubbed},
            commit=False,
        )
        db.commit()

        return KnowledgeAskResponse(
            question=protected.text,
            answer=completion.content,
            citations=citations,
            provider=completion.provider,
            model=completion.model,
            stubbed=completion.stubbed,
            decision=protected.decision,
        )

    #---------------------------------
    # Lexical search
    #---------------------------------
    @staticmethod
    def search(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        query: str,
        limit: int = MAX_SEARCH_HITS,
    ) -> KnowledgeSearchResponse:
        cleaned = query.strip()
        if not cleaned:
            raise BadRequestError("query cannot be empty")

        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)

        tokens = [token for token in cleaned.split() if token]
        filters = [
            KnowledgeChunk.organization_id == organization_id,
            KnowledgeChunk.knowledge_base_id == knowledge_base_id,
        ]
        if tokens:
            token_filters = [
                KnowledgeChunk.content.ilike(f"%{token}%") for token in tokens
            ]
            filters.append(or_(*token_filters))
        else:
            filters.append(KnowledgeChunk.content.ilike(f"%{cleaned}%"))

        rows = (
            db.query(KnowledgeChunk, KnowledgeDocument)
            .join(
                KnowledgeDocument,
                KnowledgeDocument.id == KnowledgeChunk.document_id,
            )
            .filter(and_(*filters))
            .limit(200)
            .all()
        )

        scored: List[KnowledgeSearchHit] = []
        for chunk, document in rows:
            score = _score_chunk(cleaned, chunk.content)
            if score <= 0:
                continue
            scored.append(
                KnowledgeSearchHit(
                    document_id=document.id,
                    document_title=document.title,
                    chunk_index=chunk.chunk_index,
                    content=chunk.content,
                    score=score,
                )
            )

        scored.sort(key=lambda hit: (-hit.score, hit.document_title, hit.chunk_index))
        return KnowledgeSearchResponse(query=cleaned, hits=scored[: max(1, min(limit, MAX_SEARCH_HITS))])

    #---------------------------------
    # Helpers
    #---------------------------------
    @staticmethod
    def _get_base_or_404(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
    ) -> KnowledgeBase:
        row = (
            db.query(KnowledgeBase)
            .filter(
                KnowledgeBase.id == knowledge_base_id,
                KnowledgeBase.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Knowledge base not found")
        return row

    @staticmethod
    def _get_document_or_404(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
    ) -> KnowledgeDocument:
        row = (
            db.query(KnowledgeDocument)
            .filter(
                KnowledgeDocument.id == document_id,
                KnowledgeDocument.knowledge_base_id == knowledge_base_id,
                KnowledgeDocument.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Knowledge document not found")
        return row

    @staticmethod
    def _document_count(db: Session, knowledge_base_id: UUID) -> int:
        return (
            db.query(func.count(KnowledgeDocument.id))
            .filter(KnowledgeDocument.knowledge_base_id == knowledge_base_id)
            .scalar()
            or 0
        )

    @staticmethod
    def _to_base_response(db: Session, row: KnowledgeBase) -> KnowledgeBaseResponse:
        return KnowledgeBaseResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description,
            document_count=KnowledgeBaseService._document_count(db, row.id),
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_document_response(
        row: KnowledgeDocument,
        *,
        include_content: bool,
    ) -> KnowledgeDocumentResponse:
        return KnowledgeDocumentResponse(
            id=row.id,
            knowledge_base_id=row.knowledge_base_id,
            organization_id=row.organization_id,
            title=row.title,
            filename=row.filename,
            content_type=row.content_type,
            size_bytes=row.size_bytes,
            content_text=row.content_text if include_content else None,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
