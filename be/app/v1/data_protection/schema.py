from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

ALLOWANCES = frozenset({"any", "local-only", "approved"})
PHI_AREAS = (
    "demographics",
    "clinical_notes",
    "medications",
    "labs",
    "billing",
    "imaging",
    "scheduling",
)
PHI_LEVELS = frozenset({"hidden", "masked", "role", "full"})


class DataProtectionPolicyUpdate(CamelModel):
    knowledge_base_allowance: Optional[str] = None
    conversations_allowance: Optional[str] = None
    speech_allowance: Optional[str] = None
    deidentify_enabled: Optional[bool] = None
    refuse_unmasked: Optional[bool] = None
    approved_instances: Optional[List[str]] = None
    phi_matrix: Optional[Dict[str, str]] = None
    admin_overlay: Optional[Dict[str, Any]] = None

    @field_validator("knowledge_base_allowance", "conversations_allowance", "speech_allowance")
    @classmethod
    def validate_allowance(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip().lower()
        if cleaned not in ALLOWANCES:
            raise ValueError("allowance must be one of: any, local-only, approved")
        return cleaned

    @field_validator("approved_instances")
    @classmethod
    def clean_instances(cls, value: Optional[List[str]]) -> Optional[List[str]]:
        if value is None:
            return value
        cleaned: List[str] = []
        for item in value:
            text = (item or "").strip()
            if text and text not in cleaned:
                cleaned.append(text[:128])
        return cleaned[:100]

    @field_validator("phi_matrix")
    @classmethod
    def clean_phi_matrix(cls, value: Optional[Dict[str, str]]) -> Optional[Dict[str, str]]:
        if value is None:
            return value
        out: Dict[str, str] = {}
        for key, level in value.items():
            area = str(key).strip().lower()
            cleaned_level = str(level).strip().lower()
            if area not in PHI_AREAS:
                raise ValueError(f"unknown PHI area: {area}")
            if cleaned_level not in PHI_LEVELS:
                raise ValueError("PHI level must be hidden, masked, role, or full")
            out[area] = cleaned_level
        return out

    @field_validator("admin_overlay")
    @classmethod
    def clean_overlay(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if value is None:
            return value
        # Keep a small, JSON-safe overlay for chat/KB refusal banners.
        allowed = {"bannerMessage", "showOnChat", "showOnKnowledgeAsk", "blockModelEgressUi"}
        return {k: value[k] for k in allowed if k in value}


class DataProtectionPolicyResponse(CamelModel):
    id: UUID
    organization_id: UUID
    knowledge_base_allowance: str
    conversations_allowance: str
    speech_allowance: str = "local-only"
    deidentify_enabled: bool
    refuse_unmasked: bool = False
    approved_instances: List[str] = Field(default_factory=list)
    phi_matrix: Dict[str, str] = Field(default_factory=dict)
    admin_overlay: Dict[str, Any] = Field(default_factory=dict)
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
