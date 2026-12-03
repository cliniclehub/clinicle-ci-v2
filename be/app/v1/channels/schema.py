from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from app.common.base_schema import CamelModel

CHANNEL_KINDS = ("slack", "webhook")
_RAW_SECRET_PREFIXES = ("sk-", "sk_", "xoxb-", "xoxp-", "ghp_", "gho_", "AKIA", "AIza", "eyJ")


def _ref_or_none(value: Optional[str], label: str) -> Optional[str]:
    if value is None or not str(value).strip():
        return None
    cleaned = str(value).strip()
    if cleaned.startswith(_RAW_SECRET_PREFIXES):
        raise ValueError(f"{label} must name a vault entry, not contain a raw secret")
    if len(cleaned) > 64 or " " in cleaned:
        raise ValueError(f"{label} must be a short vault ref")
    return cleaned


class ChannelHookConfig(CamelModel):
    """Outbound config — secret refs only; never raw tokens."""

    channel_id: Optional[str] = Field(None, max_length=64)
    bot_token_ref: Optional[str] = None
    signing_secret_ref: Optional[str] = None
    webhook_url: Optional[str] = Field(None, max_length=500)
    webhook_secret_ref: Optional[str] = None
    username: Optional[str] = Field(None, max_length=80)

    @field_validator("bot_token_ref", "signing_secret_ref", "webhook_secret_ref")
    @classmethod
    def _refs(cls, value: Optional[str], info) -> Optional[str]:
        return _ref_or_none(value, info.field_name)

    @field_validator("channel_id")
    @classmethod
    def _channel(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        cleaned = value.strip()
        if not cleaned.replace("-", "").replace("_", "").isalnum():
            raise ValueError("channelId may only contain letters, digits, '-' and '_'")
        return cleaned


class ChannelHookCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    kind: str = "slack"
    enabled: bool = False
    agent_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    config: ChannelHookConfig = Field(default_factory=ChannelHookConfig)

    @field_validator("name")
    @classmethod
    def _name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name is required")
        return cleaned

    @field_validator("kind")
    @classmethod
    def _kind(cls, value: str) -> str:
        cleaned = (value or "slack").strip().lower()
        if cleaned not in CHANNEL_KINDS:
            raise ValueError(f"kind must be one of: {', '.join(CHANNEL_KINDS)}")
        return cleaned

    @model_validator(mode="after")
    def _config_for_kind(self) -> "ChannelHookCreate":
        if self.kind == "slack" and self.enabled and not self.config.bot_token_ref:
            raise ValueError("enabled Slack hooks require config.botTokenRef")
        if self.kind == "webhook" and self.enabled and not self.config.webhook_url:
            raise ValueError("enabled webhook hooks require config.webhookUrl")
        return self


class ChannelHookUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    enabled: Optional[bool] = None
    agent_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    config: Optional[ChannelHookConfig] = None


class ChannelHookResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    kind: str
    enabled: bool
    agent_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    config: ChannelHookConfig
    last_delivery_at: Optional[datetime] = None
    last_delivery_status: Optional[str] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class ChannelDeliverRequest(CamelModel):
    text: str = Field(..., min_length=1, max_length=40000)
    conversation_id: Optional[UUID] = None
    message_id: Optional[int] = None
    agent_id: Optional[UUID] = None


class ChannelDeliveryResponse(CamelModel):
    id: int
    organization_id: UUID
    channel_hook_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    message_id: Optional[int] = None
    agent_id: Optional[UUID] = None
    kind: str
    status: str
    target_ref: Optional[str] = None
    detail: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class ChannelDeliveryListResponse(CamelModel):
    items: List[ChannelDeliveryResponse]
