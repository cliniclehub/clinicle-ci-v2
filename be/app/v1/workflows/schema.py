from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel


class WorkflowCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    definition: Dict[str, Any] = Field(default_factory=dict)
    status: str = Field("draft", max_length=32)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name cannot be empty")
        return cleaned


class WorkflowUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    definition: Optional[Dict[str, Any]] = None
    status: Optional[str] = Field(None, max_length=32)


class WorkflowResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    definition: Dict[str, Any]
    status: str
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class WorkflowRunResponse(CamelModel):
    id: int
    workflow_id: UUID
    organization_id: UUID
    status: str
    result: Dict[str, Any]
    started_at: datetime
    finished_at: Optional[datetime] = None
