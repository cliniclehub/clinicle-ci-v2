from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

MEETING_STATUSES = frozenset({"scheduled", "in_progress", "completed", "cancelled"})
MEETING_PLATFORMS = frozenset({"meet", "teams", "jitsi", "other", ""})


class MeetingCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: str = "scheduled"
    platform: Optional[str] = None
    meeting_url: Optional[str] = None
    agent_id: Optional[UUID] = None
    structured_notes: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title cannot be empty")
        return cleaned

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str) -> str:
        cleaned = (value or "scheduled").strip()
        if cleaned not in MEETING_STATUSES:
            raise ValueError("invalid status")
        return cleaned

    @field_validator("platform")
    @classmethod
    def validate_platform(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip().lower()
        if cleaned and cleaned not in MEETING_PLATFORMS:
            raise ValueError("platform must be meet, teams, jitsi, or other")
        return cleaned or None


class MeetingUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: Optional[str] = None
    platform: Optional[str] = None
    meeting_url: Optional[str] = None
    agent_id: Optional[UUID] = None
    structured_notes: Optional[Dict[str, Any]] = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if cleaned not in MEETING_STATUSES:
            raise ValueError("invalid status")
        return cleaned

    @field_validator("platform")
    @classmethod
    def validate_platform(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip().lower()
        if cleaned and cleaned not in MEETING_PLATFORMS:
            raise ValueError("platform must be meet, teams, jitsi, or other")
        return cleaned or None


class MeetingResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    notes: Optional[str] = None
    scheduled_at: Optional[datetime] = None
    status: str
    platform: Optional[str] = None
    meeting_url: Optional[str] = None
    agent_id: Optional[UUID] = None
    structured_notes: Dict[str, Any] = Field(default_factory=dict)
    live_cards: List[Dict[str, Any]] = Field(default_factory=list)
    transcript_text: Optional[str] = None
    join_mode: str = "stub"
    join_error: Optional[str] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class MeetingNotesPayload(CamelModel):
    summary: Optional[str] = None
    decisions: List[str] = Field(default_factory=list)
    action_items: List[Dict[str, Any]] = Field(default_factory=list)
    open_questions: List[str] = Field(default_factory=list)
    attendees: List[str] = Field(default_factory=list)


class MeetingJoinRequest(CamelModel):
    """Hosted meetbot join. External guest join is stubbed unless mode=live is forced."""

    mode: str = "stub"

    @field_validator("mode")
    @classmethod
    def validate_mode(cls, value: str) -> str:
        cleaned = (value or "stub").strip().lower()
        if cleaned not in {"stub", "live"}:
            raise ValueError("mode must be stub or live")
        return cleaned


class MeetingTranscribeRequest(CamelModel):
    transcript_text: Optional[str] = Field(None, max_length=200000)
    append: bool = True


class MeetingCardCreate(CamelModel):
    kind: str = Field("note", max_length=64)
    title: str = Field(..., min_length=1, max_length=255)
    body: Optional[str] = Field(None, max_length=8000)
    metadata: Dict[str, Any] = Field(default_factory=dict)
