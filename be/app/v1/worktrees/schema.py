from datetime import datetime
from typing import Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel

class WorktreeCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    branch_name: str = Field(..., min_length=1, max_length=255)
    status: str = "active"
    notes: Optional[str] = None
    @field_validator("name", "branch_name")
    @classmethod
    def strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("value cannot be empty")
        return cleaned

class WorktreeUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    branch_name: Optional[str] = Field(None, min_length=1, max_length=255)
    status: Optional[str] = None
    notes: Optional[str] = None

class WorktreeResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    branch_name: str
    status: str
    notes: Optional[str] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
