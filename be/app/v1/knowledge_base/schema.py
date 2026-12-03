from datetime import datetime
from typing import List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel
from app.v1.knowledge_base.ingest import ALLOWED_CONTENT_TYPES, normalize_content_type

MAX_DOCUMENT_BYTES = 256 * 1024


class KnowledgeBaseCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name cannot be empty")
        return cleaned


class KnowledgeBaseUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name cannot be empty")
        return cleaned


class KnowledgeBaseResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    document_count: int = 0
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class KnowledgeDocumentCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    filename: str = Field(..., min_length=1, max_length=255)
    content_type: str = Field(..., min_length=1, max_length=128)
    content_text: str = Field(..., min_length=1)
    source: str = Field("upload", max_length=32)
    source_ref: Optional[str] = Field(None, max_length=500)
    doc_metadata: Optional[dict] = None

    @field_validator("title", "filename")
    @classmethod
    def validate_required_text(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned

    @field_validator("content_type")
    @classmethod
    def validate_content_type(cls, value: str) -> str:
        return normalize_content_type(value)

    @field_validator("source")
    @classmethod
    def validate_source(cls, value: str) -> str:
        cleaned = (value or "upload").strip().lower()
        if cleaned not in {"upload", "data-room", "paste", "sync"}:
            raise ValueError("source must be upload, data-room, paste, or sync")
        return cleaned

    @field_validator("content_text")
    @classmethod
    def validate_content_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("content_text cannot be empty")
        size = len(value.encode("utf-8"))
        if size > MAX_DOCUMENT_BYTES:
            raise ValueError(f"document exceeds {MAX_DOCUMENT_BYTES} bytes")
        return value


class KnowledgeDocumentUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    content_text: Optional[str] = Field(None, min_length=1)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title cannot be empty")
        return cleaned

    @field_validator("content_text")
    @classmethod
    def validate_content_text(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        if not value.strip():
            raise ValueError("content_text cannot be empty")
        size = len(value.encode("utf-8"))
        if size > MAX_DOCUMENT_BYTES:
            raise ValueError(f"document exceeds {MAX_DOCUMENT_BYTES} bytes")
        return value


class KnowledgeDocumentResponse(CamelModel):
    id: UUID
    knowledge_base_id: UUID
    organization_id: UUID
    title: str
    filename: str
    content_type: str
    size_bytes: int
    content_text: Optional[str] = None
    source: str = "upload"
    source_ref: Optional[str] = None
    doc_metadata: dict = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class KnowledgeSearchHit(CamelModel):
    document_id: UUID
    document_title: str
    chunk_index: int
    content: str
    score: int
    mode: str = "lexical"


class KnowledgeSearchResponse(CamelModel):
    query: str
    hits: List[KnowledgeSearchHit]
    mode: str = "lexical"


class DataRoomSyncRequest(CamelModel):
    """Stubbed Data Room → KB sync. External ConeShare join is not hosted."""

    folder: Optional[str] = Field(None, max_length=200)
    sync_pdfs: bool = True
    dry_run: bool = False
    documents: List[dict] = Field(default_factory=list)


class DataRoomSyncResponse(CamelModel):
    created: int = 0
    skipped: int = 0
    dry_run: bool = False
    documents: List[KnowledgeDocumentResponse] = Field(default_factory=list)
    note: str = ""


class KnowledgeAskRequest(CamelModel):
    question: str = Field(..., min_length=1, max_length=8000)
    limit: Optional[int] = Field(5, ge=1, le=20)
    model: Optional[str] = Field(None, max_length=128)
    only_document_ids: Optional[List[UUID]] = None
    except_document_ids: Optional[List[UUID]] = None

    @field_validator("question")
    @classmethod
    def validate_question(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("question cannot be empty")
        return cleaned


class KnowledgeAskCitation(CamelModel):
    document_id: UUID
    document_title: str
    chunk_index: int
    content: str
    score: int


class KnowledgeAskResponse(CamelModel):
    question: str
    answer: str
    citations: List[KnowledgeAskCitation]
    provider: str
    model: str
    stubbed: bool
    decision: str
