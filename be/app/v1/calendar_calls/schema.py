from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel


class CalendarCallCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=120)
    description: str = ""
    bot_ids: List[UUID] = Field(..., min_length=1, max_length=100)
    schedule: Dict[str, Any]
    duration_minutes: int = Field(30, ge=5, le=240)
    attachments: List[Dict[str, Any]] = Field(default_factory=list, max_length=50)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Give the call a title")
        return cleaned


class CalendarCallUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=120)
    description: Optional[str] = None
    bot_ids: Optional[List[UUID]] = Field(None, min_length=1, max_length=100)
    schedule: Optional[Dict[str, Any]] = None
    duration_minutes: Optional[int] = Field(None, ge=5, le=240)
    attachments: Optional[List[Dict[str, Any]]] = Field(None, max_length=50)


class CalendarCallResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: str
    bot_ids: List[UUID]
    schedule: Dict[str, Any]
    duration_minutes: int
    attachments: List[Dict[str, Any]] = Field(default_factory=list)
    room_id: Optional[UUID] = None
    next_run_at: Optional[datetime] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
