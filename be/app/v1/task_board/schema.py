from datetime import datetime
from typing import Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel
STATUSES = frozenset({"todo", "in_progress", "blocked", "done"})

class TaskCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    status: str = "todo"
    assignee_user_id: Optional[UUID] = None
    sort_order: int = 0
    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("title cannot be empty")
        return cleaned
    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str) -> str:
        if value not in STATUSES: raise ValueError("invalid status")
        return value

class TaskUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    status: Optional[str] = None
    assignee_user_id: Optional[UUID] = None
    sort_order: Optional[int] = None
    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        if value is None: return value
        if value not in STATUSES: raise ValueError("invalid status")
        return value

class TaskResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    description: Optional[str] = None
    status: str
    assignee_user_id: Optional[UUID] = None
    sort_order: int
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class TaskReorderItem(CamelModel):
    id: UUID
    status: str
    sort_order: int

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str) -> str:
        if value not in STATUSES:
            raise ValueError("invalid status")
        return value


class TaskReorderRequest(CamelModel):
    items: list[TaskReorderItem] = Field(..., min_length=1, max_length=200)
