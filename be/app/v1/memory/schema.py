from datetime import date, datetime
from typing import List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

MEMORY_KINDS = ("note", "topic", "journal", "team")


def _clean_topic(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    cleaned = value.strip().lower()
    return cleaned[:128] or None


class MemoryCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    content: str = Field(..., min_length=1, max_length=100000)
    tags: List[str] = Field(default_factory=list)
    agent_id: Optional[UUID] = None
    kind: str = "note"
    topic: Optional[str] = Field(None, max_length=128)
    pinned: bool = False
    entry_date: Optional[date] = None

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title cannot be empty")
        return cleaned

    @field_validator("kind")
    @classmethod
    def validate_kind(cls, value: str) -> str:
        if value not in MEMORY_KINDS:
            raise ValueError("kind must be note, topic, journal, or team")
        return value

    @field_validator("topic")
    @classmethod
    def clean_topic(cls, value: Optional[str]) -> Optional[str]:
        return _clean_topic(value)


class MemoryUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    content: Optional[str] = Field(None, min_length=1, max_length=100000)
    tags: Optional[List[str]] = None
    topic: Optional[str] = Field(None, max_length=128)
    pinned: Optional[bool] = None

    @field_validator("topic")
    @classmethod
    def clean_topic(cls, value: Optional[str]) -> Optional[str]:
        return _clean_topic(value)


class MemoryJournalCreate(CamelModel):
    content: str = Field(..., min_length=1, max_length=20000)
    agent_id: Optional[UUID] = None
    topic: Optional[str] = Field(None, max_length=128)
    entry_date: Optional[date] = None

    @field_validator("topic")
    @classmethod
    def clean_topic(cls, value: Optional[str]) -> Optional[str]:
        return _clean_topic(value)


class MemoryResponse(CamelModel):
    id: UUID
    organization_id: UUID
    agent_id: Optional[UUID] = None
    title: str
    content: str
    tags: List[str]
    kind: str = "note"
    topic: Optional[str] = None
    pinned: bool = False
    entry_date: Optional[date] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class MemoryTopicSummary(CamelModel):
    topic: str
    entries: int
    last_updated: Optional[datetime] = None


class MemoryUpkeepRequest(CamelModel):
    agent_id: Optional[UUID] = None
    journal_retention_days: int = Field(30, ge=1, le=3650)
    dry_run: bool = False


class MemoryUpkeepReport(CamelModel):
    duplicates_removed: int
    journal_entries_compacted: int
    topic_summaries_written: int
    dry_run: bool


class MemoryRevisionResponse(CamelModel):
    id: int
    organization_id: UUID
    entry_id: UUID
    title: str
    content: str
    topic: Optional[str] = None
    kind: str
    revised_by: Optional[UUID] = None
    created_at: datetime


class MemoryTreeNode(CamelModel):
    """Hosted MEMORY.md-style tree node (topic/kind folders + entries)."""

    id: str
    label: str
    kind: str
    path: str
    entry_id: Optional[UUID] = None
    children: List["MemoryTreeNode"] = Field(default_factory=list)


class MemoryTreeResponse(CamelModel):
    roots: List[MemoryTreeNode] = Field(default_factory=list)
    entry_count: int = 0
