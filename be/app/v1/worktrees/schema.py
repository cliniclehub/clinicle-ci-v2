from datetime import datetime
from typing import Any, Dict, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

HOSTED_ACTIONS = frozenset({"checkpoint", "mark_dirty", "archive", "activate", "note"})


class WorktreeCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    branch_name: str = Field(..., min_length=1, max_length=255)
    status: str = "active"
    notes: Optional[str] = None
    agent_id: Optional[UUID] = None
    path: Optional[str] = Field(None, max_length=1000)
    remote_url: Optional[str] = Field(None, max_length=1000)

    @field_validator("name", "branch_name")
    @classmethod
    def strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned


class WorktreeUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    branch_name: Optional[str] = Field(None, min_length=1, max_length=255)
    status: Optional[str] = None
    notes: Optional[str] = None
    agent_id: Optional[UUID] = None
    path: Optional[str] = Field(None, max_length=1000)
    remote_url: Optional[str] = Field(None, max_length=1000)


class WorktreeActionRequest(CamelModel):
    action: str = Field(..., min_length=1, max_length=64)
    note: Optional[str] = Field(None, max_length=2000)

    @field_validator("action")
    @classmethod
    def validate_action(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if cleaned not in HOSTED_ACTIONS:
            raise ValueError(
                "action must be one of: checkpoint, mark_dirty, archive, activate, note"
            )
        return cleaned


class WorktreeResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    branch_name: str
    status: str
    notes: Optional[str] = None
    agent_id: Optional[UUID] = None
    path: Optional[str] = None
    remote_url: Optional[str] = None
    last_action: Optional[str] = None
    last_action_at: Optional[datetime] = None
    last_action_result: Dict[str, Any] = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
    hosted_only: bool = True
    electron_only_note: str = (
        "Local git create/checkout/pull/push remain Electron-only; hosted tracks metadata and actions only."
    )
