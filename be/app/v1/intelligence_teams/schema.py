from datetime import datetime
from typing import List, Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel

class TeamCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("name cannot be empty")
        return cleaned

class TeamUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None

class TeamMemberCreate(CamelModel):
    user_id: UUID
    role_label: str = Field("member", min_length=1, max_length=64)

class TeamMemberResponse(CamelModel):
    id: int
    team_id: UUID
    organization_id: UUID
    user_id: UUID
    role_label: str
    created_at: datetime

class TeamResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    member_count: int = 0
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
