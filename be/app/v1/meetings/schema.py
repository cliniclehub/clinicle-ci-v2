from datetime import datetime
from typing import Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel

class MeetingCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: str = "scheduled"
    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("title cannot be empty")
        return cleaned

class MeetingUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: Optional[str] = None

class MeetingResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: str
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
