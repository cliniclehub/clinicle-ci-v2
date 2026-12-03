from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

SESSION_TYPES = frozenset({"browser", "computer"})
STATUSES = frozenset({"idle", "running", "stopped", "error"})
BROWSER_ACTIONS = ("navigate", "click", "type", "screenshot", "extract_text")
DESKTOP_ACTIONS = (
    "screenshot",
    "get_screen_size",
    "get_cursor_position",
    "click",
    "double_click",
    "right_click",
    "type_text",
    "press_key",
    "hotkey",
    "scroll",
    "drag",
    "wait",
    "hold",
    "release",
)
ALL_ACTIONS = frozenset(BROWSER_ACTIONS) | frozenset(DESKTOP_ACTIONS)


class SessionCreate(CamelModel):
    label: str = Field(..., min_length=1, max_length=255)
    session_type: str = "browser"
    status: str = "idle"
    metadata: Dict[str, Any] = Field(default_factory=dict)
    agent_id: Optional[UUID] = None
    profile_id: Optional[str] = Field(None, max_length=64)

    @field_validator("label")
    @classmethod
    def strip_label(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("label cannot be empty")
        return cleaned

    @field_validator("session_type")
    @classmethod
    def validate_session_type(cls, value: str) -> str:
        if value not in SESSION_TYPES:
            raise ValueError("invalid session type")
        return value

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: str) -> str:
        if value not in STATUSES:
            raise ValueError("invalid status")
        return value


class SessionUpdate(CamelModel):
    label: Optional[str] = Field(None, min_length=1, max_length=255)
    status: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        if value is not None and value not in STATUSES:
            raise ValueError("invalid status")
        return value


class SessionResponse(CamelModel):
    id: UUID
    organization_id: UUID
    label: str
    session_type: str
    status: str
    metadata: Dict[str, Any] = Field(default_factory=dict)
    agent_id: Optional[UUID] = None
    profile_id: Optional[str] = None
    engine: str = "none"
    current_url: Optional[str] = None
    current_title: Optional[str] = None
    step_count: int = 0
    last_action_at: Optional[datetime] = None
    started_at: Optional[datetime] = None
    stopped_at: Optional[datetime] = None
    last_error: Optional[str] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class SessionStatusResponse(CamelModel):
    session_id: UUID
    status: str
    live: bool
    engine: str
    current_url: Optional[str] = None
    current_title: Optional[str] = None
    step_count: int
    actions_remaining: Optional[int] = None
    last_action_at: Optional[datetime] = None
    last_error: Optional[str] = None
    browser_feature_enabled: bool
    desktop_feature_enabled: bool = False
    desktop: Optional[Dict[str, Any]] = None


class SessionStartRequest(CamelModel):
    profile_id: Optional[str] = Field(None, max_length=64)
    start_url: Optional[str] = Field(None, max_length=2000)


class SessionActionRequest(CamelModel):
    action: str
    args: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("action")
    @classmethod
    def validate_action(cls, value: str) -> str:
        if value not in ALL_ACTIONS:
            raise ValueError(f"unsupported action '{value}'")
        return value


class ArtifactResponse(CamelModel):
    id: UUID
    session_id: UUID
    kind: str
    name: str
    mime_type: str
    size_bytes: int
    step_index: int
    detail: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class ArtifactListResponse(CamelModel):
    items: List[ArtifactResponse]
