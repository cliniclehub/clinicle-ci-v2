from datetime import datetime
from typing import Any, Dict, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

PLATFORMS = ("ios", "android", "web", "desktop", "unknown")


def _platform(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    value = value.strip().lower()
    if value not in PLATFORMS:
        raise ValueError(f"platform must be one of: {', '.join(PLATFORMS)}")
    return value


class PairingCreate(CamelModel):
    label: str = Field(..., min_length=1, max_length=255)
    platform: str = "unknown"

    @field_validator("platform")
    @classmethod
    def _p(cls, v: str) -> str:
        return _platform(v) or "unknown"


class DeviceUpdate(CamelModel):
    label: str = Field(..., min_length=1, max_length=255)


class PairRequest(CamelModel):
    code: str = Field(..., min_length=4, max_length=32)
    device_name: Optional[str] = Field(default=None, max_length=255)
    platform: Optional[str] = None
    app_version: Optional[str] = Field(default=None, max_length=64)

    @field_validator("platform")
    @classmethod
    def _p(cls, v: Optional[str]) -> Optional[str]:
        return _platform(v)


class DeviceResponse(CamelModel):
    id: UUID
    organization_id: UUID
    user_id: Optional[UUID] = None
    label: str
    platform: str
    # pending | paired | revoked | expired (derived for stale pending pairings)
    status: str
    pairing_expires_at: Optional[datetime] = None
    device_info: Dict[str, Any] = Field(default_factory=dict)
    paired_at: Optional[datetime] = None
    last_seen_at: Optional[datetime] = None
    revoked_at: Optional[datetime] = None
    created_at: Optional[datetime] = None


class PairingResponse(CamelModel):
    """Returned once when a pairing is created: the code is never retrievable again."""

    device: DeviceResponse
    pairing_code: str
    expires_at: datetime


class PairResult(CamelModel):
    """Returned once to the device on successful pairing: the token is never retrievable again."""

    device_id: UUID
    organization_id: UUID
    label: str
    device_token: str


class HeartbeatResponse(CamelModel):
    device_id: UUID
    label: str
    status: str
    server_time: datetime
    config: Dict[str, Any] = Field(default_factory=dict)
    pending_commands: int = 0


COMMAND_KINDS = ("ping", "refresh_config", "open_chat", "show_notification", "request_location")


class CommandCreate(CamelModel):
    kind: str = Field(..., min_length=1, max_length=64)
    payload: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("kind")
    @classmethod
    def _kind(cls, v: str) -> str:
        value = v.strip().lower()
        if value not in COMMAND_KINDS:
            raise ValueError(f"kind must be one of: {', '.join(COMMAND_KINDS)}")
        return value


class CommandResponse(CamelModel):
    id: UUID
    device_id: UUID
    kind: str
    payload: Dict[str, Any] = Field(default_factory=dict)
    status: str
    created_at: Optional[datetime] = None
    delivered_at: Optional[datetime] = None
    acked_at: Optional[datetime] = None


class CommandAckRequest(CamelModel):
    command_ids: list[UUID] = Field(default_factory=list, max_length=50)
