from datetime import datetime
from typing import List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

ALLOWANCES = frozenset({"any", "local-only", "approved"})


class DataProtectionPolicyUpdate(CamelModel):
    knowledge_base_allowance: Optional[str] = None
    conversations_allowance: Optional[str] = None
    deidentify_enabled: Optional[bool] = None

    @field_validator("knowledge_base_allowance", "conversations_allowance")
    @classmethod
    def validate_allowance(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip().lower()
        if cleaned not in ALLOWANCES:
            raise ValueError("allowance must be one of: any, local-only, approved")
        return cleaned


class DataProtectionPolicyResponse(CamelModel):
    id: UUID
    organization_id: UUID
    knowledge_base_allowance: str
    conversations_allowance: str
    deidentify_enabled: bool
    created_at: datetime
    updated_at: datetime


class DataProtectionAuditEventResponse(CamelModel):
    id: int
    organization_id: UUID
    actor_user_id: Optional[UUID] = None
    purpose: str
    decision: str
    redaction_count: int
    resource_type: Optional[str] = None
    resource_id: Optional[UUID] = None
    created_at: datetime


class DeidentifyPreviewRequest(CamelModel):
    text: str = Field(..., min_length=1, max_length=200000)
    purpose: str = Field("knowledge-base", min_length=1, max_length=64)


class DeidentifyPreviewResponse(CamelModel):
    text: str
    redaction_count: int
    decision: str
