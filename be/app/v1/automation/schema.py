from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel


class AutomationScheduleCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    cron_expression: str = Field(..., min_length=1, max_length=128)
    timezone: str = Field("UTC", min_length=1, max_length=64)
    action_type: str = Field("record_run", min_length=1, max_length=64)
    action_payload: Dict[str, Any] = Field(default_factory=dict)
    is_enabled: bool = True

    @field_validator("name", "cron_expression", "timezone", "action_type")
    @classmethod
    def strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned


class AutomationScheduleUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    cron_expression: Optional[str] = Field(None, min_length=1, max_length=128)
    timezone: Optional[str] = Field(None, min_length=1, max_length=64)
    action_type: Optional[str] = Field(None, min_length=1, max_length=64)
    action_payload: Optional[Dict[str, Any]] = None
    is_enabled: Optional[bool] = None


class AutomationScheduleResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    cron_expression: str
    timezone: str
    action_type: str
    action_payload: Dict[str, Any]
    is_enabled: bool
    last_run_at: Optional[datetime] = None
    next_run_at: Optional[datetime] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class AutomationRunResponse(CamelModel):
    id: int
    schedule_id: UUID
    organization_id: UUID
    status: str
    summary: Dict[str, Any]
    error_message: Optional[str] = None
    started_at: datetime
    finished_at: Optional[datetime] = None
