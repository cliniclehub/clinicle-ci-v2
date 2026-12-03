from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Optional
from uuid import UUID, uuid4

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
from app.v1.knowledge_base.embeddings import EmbeddingError, embed_batch, embed_one, embedding_model
from app.v1.knowledge_base.ingest import embedding_hint_for, hybrid_score
from app.v1.knowledge_base.schema import (
    DataRoomSyncRequest,
    DataRoomSyncResponse,
    KnowledgeAskCitation,
    KnowledgeAskRequest,
    KnowledgeAskResponse,
    KnowledgeBaseCreate,
    KnowledgeBaseResponse,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeDocumentResponse,
    KnowledgeDocumentUpdate,
    KnowledgeSearchHit,
    KnowledgeSearchResponse,
    MAX_DOCUMENT_BYTES,
)
from app.v1.knowledge_base.vectors import (
    VectorRow,
    VectorStoreError,
    collection_for,
    get_vector_store,
    vectors_enabled,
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
        KnowledgeBaseService._delete_kb_vectors(organization_id, knowledge_base_id)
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
            source=getattr(payload, "source", None) or "upload",
            source_ref=getattr(payload, "source_ref", None),
            doc_metadata=getattr(payload, "doc_metadata", None) or {},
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
                    embedding_hint=embedding_hint_for(content),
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

        stored_chunks = (
            db.query(KnowledgeChunk)
            .filter(KnowledgeChunk.document_id == document.id)
            .order_by(KnowledgeChunk.chunk_index.asc())
            .all()
        )
        KnowledgeBaseService._sync_document_vectors(stored_chunks)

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
    def update_document(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
        payload: KnowledgeDocumentUpdate,
    ) -> KnowledgeDocumentResponse:
        row = KnowledgeBaseService._get_document_or_404(
            db, organization_id, knowledge_base_id, document_id
        )
        if payload.title is not None:
            row.title = payload.title
        if payload.content_text is not None:
            protected = DataProtectionService.protect_text(
                db,
                organization_id,
                text=payload.content_text,
                purpose="knowledge-base",
                actor_user_id=user_id,
                resource_type="knowledge_document",
                resource_id=document_id,
                commit=False,
            )
            row.content_text = protected.text
            row.size_bytes = len(protected.text.encode("utf-8"))
            KnowledgeBaseService._reindex_document(db, row)
        db.commit()
        db.refresh(row)
        if payload.content_text is not None:
            stored_chunks = (
                db.query(KnowledgeChunk)
                .filter(KnowledgeChunk.document_id == row.id)
                .order_by(KnowledgeChunk.chunk_index.asc())
                .all()
            )
            KnowledgeBaseService._sync_document_vectors(
                stored_chunks,
                replace_document=(organization_id, knowledge_base_id, document_id),
            )
        return KnowledgeBaseService._to_document_response(row, include_content=True)

    @staticmethod
    def reindex_document(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
    ) -> KnowledgeDocumentResponse:
        row = KnowledgeBaseService._get_document_or_404(
            db, organization_id, knowledge_base_id, document_id
        )
        KnowledgeBaseService._reindex_document(db, row)
        db.commit()
        db.refresh(row)
        stored_chunks = (
            db.query(KnowledgeChunk)
            .filter(KnowledgeChunk.document_id == row.id)
            .order_by(KnowledgeChunk.chunk_index.asc())
            .all()
        )
        KnowledgeBaseService._sync_document_vectors(
            stored_chunks,
            replace_document=(organization_id, knowledge_base_id, document_id),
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
        KnowledgeBaseService._delete_document_vectors(
            organization_id, knowledge_base_id, document_id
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

        ask_mode = "semantic" if vectors_enabled() else "lexical"
        search = KnowledgeBaseService.search(
            db,
            organization_id,
            knowledge_base_id,
            protected.text,
            limit=payload.limit or 5,
            only_document_ids=payload.only_document_ids,
            except_document_ids=payload.except_document_ids,
            mode=ask_mode,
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
        *,
        only_document_ids: Optional[List[UUID]] = None,
        except_document_ids: Optional[List[UUID]] = None,
        mode: str = "lexical",
    ) -> KnowledgeSearchResponse:
        cleaned = query.strip()
        if not cleaned:
            raise BadRequestError("query cannot be empty")
        search_mode = (mode or "lexical").strip().lower()
        if search_mode not in {"lexical", "hybrid", "semantic"}:
            raise BadRequestError("mode must be lexical, hybrid, or semantic")

        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)

        if search_mode == "semantic":
            semantic_hits = KnowledgeBaseService._semantic_search(
                db,
                organization_id,
                knowledge_base_id,
                cleaned,
                limit=limit,
                only_document_ids=only_document_ids,
                except_document_ids=except_document_ids,
            )
            if semantic_hits is not None:
                return KnowledgeSearchResponse(
                    query=cleaned,
                    hits=semantic_hits,
                    mode=search_mode,
                )
            # Vectors disabled, unreachable, or embed failure → hybrid fallback.
            effective_mode = "hybrid"
        else:
            effective_mode = search_mode

        tokens = [token for token in cleaned.split() if token]
        filters = [
            KnowledgeChunk.organization_id == organization_id,
            KnowledgeChunk.knowledge_base_id == knowledge_base_id,
        ]
        if only_document_ids:
            filters.append(KnowledgeChunk.document_id.in_(list(only_document_ids)))
        if except_document_ids:
            filters.append(~KnowledgeChunk.document_id.in_(list(except_document_ids)))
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
            hint = getattr(chunk, "embedding_hint", None) or {}
            if effective_mode == "hybrid":
                score = hybrid_score(cleaned, chunk.content, hint if isinstance(hint, dict) else None)
            else:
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
                    mode=search_mode,
                )
            )

        scored.sort(key=lambda hit: (-hit.score, hit.document_title, hit.chunk_index))
        return KnowledgeSearchResponse(
            query=cleaned,
            hits=scored[: max(1, min(limit, MAX_SEARCH_HITS))],
            mode=search_mode,
        )

    @staticmethod
    def sync_data_room(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        knowledge_base_id: UUID,
        payload: DataRoomSyncRequest,
    ) -> DataRoomSyncResponse:
        """Ingest Data Room documents into a KB. External provider fetch is stubbed."""
        KnowledgeBaseService._get_base_or_404(db, organization_id, knowledge_base_id)
        docs = list(payload.documents or [])
        if not docs:
            # Hosted stub sample so the product flow is exercisable without ConeShare.
            folder = (payload.folder or "inbox").strip() or "inbox"
            docs = [
                {
                    "title": f"{folder} policy excerpt",
                    "filename": f"{folder}/policy.txt",
                    "contentType": "text/plain",
                    "contentText": (
                        f"Data Room folder '{folder}' sync stub. "
                        "Replace with ConeShare documents when the provider key is configured."
                    ),
                    "sourceRef": f"stub://{folder}/policy.txt",
                }
            ]
            if payload.sync_pdfs:
                docs.append(
                    {
                        "title": f"{folder} intake PDF (extracted)",
                        "filename": f"{folder}/intake.pdf",
                        "contentType": "application/pdf",
                        "contentText": (
                            "Extracted PDF text placeholder from hosted Data Room sync. "
                            "Binary PDF bytes are not stored; only extracted text is indexed."
                        ),
                        "sourceRef": f"stub://{folder}/intake.pdf",
                    }
                )

        created_rows: List[KnowledgeDocumentResponse] = []
        skipped = 0
        for item in docs[:50]:
            title = str(item.get("title") or "").strip()
            filename = str(item.get("filename") or title or "document.txt").strip()
            content = str(item.get("contentText") or item.get("content_text") or "").strip()
            if not title or not content:
                skipped += 1
                continue
            source_ref = str(item.get("sourceRef") or item.get("source_ref") or "").strip() or None
            if source_ref:
                existing = (
                    db.query(KnowledgeDocument)
                    .filter(
                        KnowledgeDocument.organization_id == organization_id,
                        KnowledgeDocument.knowledge_base_id == knowledge_base_id,
                        KnowledgeDocument.source_ref == source_ref,
                    )
                    .first()
                )
                if existing:
                    skipped += 1
                    continue
            if payload.dry_run:
                now = datetime.now(timezone.utc)
                created_rows.append(
                    KnowledgeDocumentResponse(
                        id=uuid4(),
                        knowledge_base_id=knowledge_base_id,
                        organization_id=organization_id,
                        title=title[:255],
                        filename=filename[:255],
                        content_type=str(item.get("contentType") or "text/plain"),
                        size_bytes=len(content.encode("utf-8")),
                        content_text=None,
                        source="data-room",
                        source_ref=source_ref,
                        doc_metadata={"dryRun": True},
                        created_by=user_id,
                        created_at=now,
                        updated_at=now,
                    )
                )
                continue
            row = KnowledgeBaseService.create_document(
                db,
                organization_id,
                user_id,
                knowledge_base_id,
                KnowledgeDocumentCreate(
                    title=title[:255],
                    filename=filename[:255],
                    content_type=str(item.get("contentType") or item.get("content_type") or "text/plain"),
                    content_text=content,
                    source="data-room",
                    source_ref=source_ref,
                    doc_metadata={"folder": payload.folder},
                ),
            )
            created_rows.append(row)

        return DataRoomSyncResponse(
            created=0 if payload.dry_run else len(created_rows),
            skipped=skipped,
            dry_run=payload.dry_run,
            documents=created_rows,
            note=(
                "Dry-run only; no documents written."
                if payload.dry_run
                else "External ConeShare fetch is stubbed; provided/stub documents were ingested."
            ),
        )

    #---------------------------------
    # Helpers
    #---------------------------------
    @staticmethod
    def _sync_document_vectors(
        chunks: List[KnowledgeChunk],
        *,
        replace_document: Optional[tuple] = None,
    ) -> None:
        """Best-effort upsert of chunk vectors. No-op when vectors disabled or embed unavailable."""
        if not vectors_enabled() or not chunks:
            return
        method_logger = class_logger.get_method_logger("_sync_document_vectors")
        try:
            model = embedding_model()
            collection = collection_for(model)
            store = get_vector_store()
            if replace_document is not None:
                org_id, kb_id, doc_id = replace_document
                store.delete_by_document(
                    collection,
                    organization_id=org_id,
                    knowledge_base_id=kb_id,
                    document_id=doc_id,
                )
            texts = [chunk.content for chunk in chunks]
            vectors = embed_batch(texts, model=model)
            if vectors is None:
                method_logger.info("Skipping vector upsert; embedding API key not configured")
                return
            rows = [
                VectorRow(
                    id=str(chunk.id),
                    organization_id=str(chunk.organization_id),
                    knowledge_base_id=str(chunk.knowledge_base_id),
                    document_id=str(chunk.document_id),
                    vector=vector,
                    text=chunk.content,
                )
                for chunk, vector in zip(chunks, vectors)
            ]
            store.upsert(collection, rows)
        except (EmbeddingError, VectorStoreError, Exception) as exc:
            method_logger.warning(
                "Vector sync failed; Postgres chunks remain searchable via hybrid/lexical",
                extra={"error": str(exc)},
            )

    @staticmethod
    def _delete_document_vectors(
        organization_id: UUID,
        knowledge_base_id: UUID,
        document_id: UUID,
    ) -> None:
        if not vectors_enabled():
            return
        method_logger = class_logger.get_method_logger("_delete_document_vectors")
        try:
            store = get_vector_store()
            store.delete_by_document(
                collection_for(embedding_model()),
                organization_id=organization_id,
                knowledge_base_id=knowledge_base_id,
                document_id=document_id,
            )
        except (VectorStoreError, Exception) as exc:
            method_logger.warning("Vector delete failed", extra={"error": str(exc)})

    @staticmethod
    def _delete_kb_vectors(organization_id: UUID, knowledge_base_id: UUID) -> None:
        if not vectors_enabled():
            return
        method_logger = class_logger.get_method_logger("_delete_kb_vectors")
        try:
            store = get_vector_store()
            store.delete_by_knowledge_base(
                collection_for(embedding_model()),
                organization_id=organization_id,
                knowledge_base_id=knowledge_base_id,
            )
        except (VectorStoreError, Exception) as exc:
            method_logger.warning("KB vector delete failed", extra={"error": str(exc)})

    @staticmethod
    def _semantic_search(
        db: Session,
        organization_id: UUID,
        knowledge_base_id: UUID,
        query: str,
        *,
        limit: int,
        only_document_ids: Optional[List[UUID]] = None,
        except_document_ids: Optional[List[UUID]] = None,
    ) -> Optional[List[KnowledgeSearchHit]]:
        """Return Milvus-ranked hits, or None to signal hybrid fallback."""
        if not vectors_enabled():
            return None
        method_logger = class_logger.get_method_logger("_semantic_search")
        try:
            model = embedding_model()
            query_vector = embed_one(query, model=model)
            if query_vector is None:
                return None
            store = get_vector_store()
            hits = store.search(
                collection_for(model),
                query_vector,
                organization_id=organization_id,
                knowledge_base_id=knowledge_base_id,
                limit=max(1, min(limit, MAX_SEARCH_HITS)),
                only_document_ids=only_document_ids,
                except_document_ids=except_document_ids,
            )
            if not hits:
                return []

            # Chunk PKs are BigInteger; Milvus stores them as VarChar ids.
            chunk_ids: List[int] = []
            distance_by_id: dict = {}
            for hit in hits:
                raw_id = hit.get("id")
                if raw_id is None:
                    continue
                try:
                    chunk_id = int(str(raw_id))
                except (TypeError, ValueError):
                    continue
                chunk_ids.append(chunk_id)
                distance = hit.get("distance")
                try:
                    distance_by_id[chunk_id] = float(distance) if distance is not None else 0.0
                except (TypeError, ValueError):
                    distance_by_id[chunk_id] = 0.0

            if not chunk_ids:
                return []

            rows = (
                db.query(KnowledgeChunk, KnowledgeDocument)
                .join(
                    KnowledgeDocument,
                    KnowledgeDocument.id == KnowledgeChunk.document_id,
                )
                .filter(
                    KnowledgeChunk.organization_id == organization_id,
                    KnowledgeChunk.knowledge_base_id == knowledge_base_id,
                    KnowledgeChunk.id.in_(chunk_ids),
                )
                .all()
            )
            by_id = {int(chunk.id): (chunk, document) for chunk, document in rows}
            scored: List[KnowledgeSearchHit] = []
            for chunk_id in chunk_ids:
                pair = by_id.get(chunk_id)
                if not pair:
                    continue
                chunk, document = pair
                # IP similarity on unit vectors is ~[-1, 1]; scale to int scores for the API.
                similarity = distance_by_id.get(chunk_id, 0.0)
                score = max(0, int(round(similarity * 1000)))
                if score <= 0:
                    continue
                scored.append(
                    KnowledgeSearchHit(
                        document_id=document.id,
                        document_title=document.title,
                        chunk_index=chunk.chunk_index,
                        content=chunk.content,
                        score=score,
                        mode="semantic",
                    )
                )
            return scored[: max(1, min(limit, MAX_SEARCH_HITS))]
        except (EmbeddingError, VectorStoreError, Exception) as exc:
            method_logger.warning(
                "Semantic search failed; falling back to hybrid",
                extra={"error": str(exc)},
            )
            return None

    @staticmethod
    def _reindex_document(db: Session, document: KnowledgeDocument) -> int:
        db.query(KnowledgeChunk).filter(KnowledgeChunk.document_id == document.id).delete(
            synchronize_session=False
        )
        chunks = _chunk_text(document.content_text or "")
        if not chunks:
            raise BadRequestError("document content produced no searchable chunks")
        for index, content in enumerate(chunks):
            db.add(
                KnowledgeChunk(
                    document_id=document.id,
                    knowledge_base_id=document.knowledge_base_id,
                    organization_id=document.organization_id,
                    chunk_index=index,
                    content=content,
                    embedding_hint=embedding_hint_for(content),
                )
            )
        return len(chunks)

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
            source=getattr(row, "source", None) or "upload",
            source_ref=getattr(row, "source_ref", None),
            doc_metadata=getattr(row, "doc_metadata", None) or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
