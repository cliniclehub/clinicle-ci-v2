from datetime import datetime
from typing import Any, Dict, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

KINDS = frozenset({"bots", "sql", "catalog", "meaning", "tools", "teams", "templates", "policy"})
STATUSES = frozenset({"draft", "active", "archived"})


def _validate_kind(value: str) -> str:
    if value not in KINDS:
        raise ValueError("invalid kind")
    return value


def _validate_status(value: str) -> str:
    if value not in STATUSES:
        raise ValueError("invalid status")
    return value


class ArtifactCreate(CamelModel):
    kind: str
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    payload: Dict[str, Any] = Field(default_factory=dict)
    status: str = "draft"

    @field_validator("kind")
    @classmethod
    def validate_kind(cls, value: str) -> str:
        return _validate_kind(value)

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str) -> str:
        return _validate_status(value)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name cannot be empty")
        return cleaned


class ArtifactUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    payload: Optional[Dict[str, Any]] = None
    status: Optional[str] = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else _validate_status(value)


class ArtifactResponse(CamelModel):
    id: UUID
    organization_id: UUID
    kind: str
    name: str
    description: Optional[str] = None
    payload: Dict[str, Any] = Field(default_factory=dict)
    status: str
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
