from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

COMPARISONS = frozenset({"gte", "lte", "eq"})


class UsageEventCreate(CamelModel):
    event_type: str = Field(..., min_length=1, max_length=64)
    resource_type: Optional[str] = Field(None, max_length=64)
    resource_id: Optional[UUID] = None
    metadata: Dict[str, Any] = Field(default_factory=dict)


class UsageEventResponse(CamelModel):
    id: int
    organization_id: UUID
    event_type: str
    resource_type: Optional[str] = None
    resource_id: Optional[UUID] = None
    actor_user_id: Optional[UUID] = None
    metadata: Dict[str, Any]
    created_at: datetime


class AlertRuleCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    metric_key: str = Field(..., min_length=1, max_length=64)
    threshold_value: int = 0
    comparison: str = "gte"
    is_enabled: bool = True

    @field_validator("name", "metric_key")
    @classmethod
    def strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned

    @field_validator("comparison")
    @classmethod
    def validate_comparison(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in COMPARISONS:
            raise ValueError("comparison must be gte, lte, or eq")
        return cleaned


class AlertRuleUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    metric_key: Optional[str] = Field(None, min_length=1, max_length=64)
    threshold_value: Optional[int] = None
    comparison: Optional[str] = None
    is_enabled: Optional[bool] = None

    @field_validator("comparison")
    @classmethod
    def validate_comparison(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if cleaned not in COMPARISONS:
            raise ValueError("comparison must be gte, lte, or eq")
        return cleaned


class AlertRuleResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    description: Optional[str] = None
    metric_key: str
    threshold_value: int
    comparison: str
    is_enabled: bool
    last_fired_at: Optional[datetime] = None
    last_metric_value: Optional[int] = None
    fire_count: int = 0
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class AlertFiringResponse(CamelModel):
    id: int
    organization_id: UUID
    alert_rule_id: UUID
    metric_key: str
    metric_value: int
    threshold_value: int
    comparison: str
    detail: Dict[str, Any]
    created_at: datetime


class TraceResponse(CamelModel):
    id: int
    organization_id: UUID
    trace_type: str
    resource_type: Optional[str] = None
    resource_id: Optional[UUID] = None
    status: str
    detail: Dict[str, Any]
    created_at: datetime


class UsageGroupBucket(CamelModel):
    key: str
    count: int


class UsageGroupedResponse(CamelModel):
    group_by: str
    buckets: List[UsageGroupBucket]


class AnalyticsSummaryResponse(CamelModel):
    usage_count: int
    ask_count: int
    conversation_message_count: int
    automation_run_count: int
    open_alert_rule_count: int
    recent_event_types: List[str]
    fired_alert_count: int = 0
