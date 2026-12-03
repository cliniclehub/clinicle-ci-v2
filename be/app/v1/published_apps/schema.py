from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel


class PublishedAppCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    url: str = Field("", max_length=4000)
    agent_id: Optional[UUID] = None
    source: str = Field("hosted", max_length=32)
    access: str = Field("link", max_length=32)
    status: Optional[str] = Field(None, max_length=32)
    thread_id: Optional[UUID] = None
    manage_url: Optional[str] = None
    metadata: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title cannot be empty")
        return cleaned


class PublishedAppResponse(CamelModel):
    id: UUID
    organization_id: UUID
    agent_id: Optional[UUID] = None
    agent_name: str = ""
    title: str
    url: str
    source: str
    access: str
    status: Optional[str] = None
    thread_id: Optional[UUID] = None
    manage_url: Optional[str] = None
    metadata: Dict[str, Any] = Field(default_factory=dict)
    can_delete: bool = True
    published_at: datetime
    created_at: datetime


class PublishedAppsList(CamelModel):
    apps: List[PublishedAppResponse] = Field(default_factory=list)
    included: Optional[Dict[str, int]] = None


class FramingResponse(CamelModel):
    framing: str
