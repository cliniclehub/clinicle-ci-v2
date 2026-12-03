from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

from app.intelligence_runtime.approval_policy import APPROVAL_LEVELS, normalize_approval_mode
from app.v1.agents.settings_schema import (
    AvatarMeta,
    ChiefOfStaff,
    ComputerAccess,
    ConnectorGrant,
    DataRoomConfig,
    McpServer,
    OutboundPolicy,
    SlackConfig,
    ToolScope,
    unique_by,
    validate_cwd,
)

APPROVAL_ERROR = (
    "approval_level must be one of ask, edits, auto, full, custom, or manual_only"
)


def _normalize_level(cleaned: str) -> str:
    if cleaned not in APPROVAL_LEVELS:
        raise ValueError(APPROVAL_ERROR)
    # Hosted legacy alias require_approval maps to the legacy "ask" mode.
    return normalize_approval_mode(cleaned)

REPLY_STYLES = frozenset({"default", "conversational"})
VISIBILITY_OPTIONS = frozenset({"everyone", "admins", "people"})


class AgentCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    title: Optional[str] = Field(None, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    instructions: str = Field("", max_length=50000)
    soul: str = Field("", max_length=50000)
    reply_style: str = Field("default")
    model_choice: str = Field("platform-default", min_length=1, max_length=128)
    model_fallback: List[Dict[str, Any]] = Field(default_factory=list)
    approval_level: str = Field("ask")
    visibility: str = Field("everyone")
    browser_enabled: bool = False
    memory_enabled: bool = True
    voice_enabled: bool = False
    knowledge_base_id: Optional[UUID] = None
    access_config: Dict[str, Any] = Field(default_factory=dict)
    is_active: bool = True
    avatar: AvatarMeta = Field(default_factory=AvatarMeta)
    computer: ComputerAccess = Field(default_factory=ComputerAccess)
    cwd: Optional[str] = Field(None, max_length=500)
    mcp_servers: List[McpServer] = Field(default_factory=list, max_length=50)
    connector_grants: List[ConnectorGrant] = Field(default_factory=list, max_length=50)
    tool_scope: ToolScope = Field(default_factory=ToolScope)
    outbound_policy: OutboundPolicy = Field(default_factory=OutboundPolicy)
    chief_of_staff: ChiefOfStaff = Field(default_factory=ChiefOfStaff)
    slack: SlackConfig = Field(default_factory=SlackConfig)
    data_room: DataRoomConfig = Field(default_factory=DataRoomConfig)

    @field_validator("cwd")
    @classmethod
    def validate_cwd_field(cls, value: Optional[str]) -> Optional[str]:
        return validate_cwd(value)

    @field_validator("mcp_servers")
    @classmethod
    def unique_mcp(cls, value: List[McpServer]) -> List[McpServer]:
        unique_by(value, "id", "mcpServers")
        return value

    @field_validator("connector_grants")
    @classmethod
    def unique_connectors(cls, value: List[ConnectorGrant]) -> List[ConnectorGrant]:
        unique_by(value, "connector", "connectorGrants")
        return value

    @field_validator("name", "model_choice")
    @classmethod
    def strip_required(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        return cleaned or None

    @field_validator("approval_level")
    @classmethod
    def validate_approval(cls, value: str) -> str:
        return _normalize_level(value.strip())

    @field_validator("reply_style")
    @classmethod
    def validate_reply_style(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in REPLY_STYLES:
            raise ValueError("reply_style must be default or conversational")
        return cleaned

    @field_validator("visibility")
    @classmethod
    def validate_visibility(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in VISIBILITY_OPTIONS:
            raise ValueError("visibility must be everyone, admins, or people")
        return cleaned


class AgentUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    title: Optional[str] = Field(None, max_length=255)
    description: Optional[str] = Field(None, max_length=4000)
    instructions: Optional[str] = Field(None, max_length=50000)
    soul: Optional[str] = Field(None, max_length=50000)
    reply_style: Optional[str] = None
    model_choice: Optional[str] = Field(None, min_length=1, max_length=128)
    model_fallback: Optional[List[Dict[str, Any]]] = None
    approval_level: Optional[str] = None
    visibility: Optional[str] = None
    browser_enabled: Optional[bool] = None
    memory_enabled: Optional[bool] = None
    voice_enabled: Optional[bool] = None
    knowledge_base_id: Optional[UUID] = None
    access_config: Optional[Dict[str, Any]] = None
    is_active: Optional[bool] = None
    avatar: Optional[AvatarMeta] = None
    computer: Optional[ComputerAccess] = None
    cwd: Optional[str] = Field(None, max_length=500)
    mcp_servers: Optional[List[McpServer]] = Field(None, max_length=50)
    connector_grants: Optional[List[ConnectorGrant]] = Field(None, max_length=50)
    tool_scope: Optional[ToolScope] = None
    outbound_policy: Optional[OutboundPolicy] = None
    chief_of_staff: Optional[ChiefOfStaff] = None
    slack: Optional[SlackConfig] = None
    data_room: Optional[DataRoomConfig] = None

    @field_validator("cwd")
    @classmethod
    def validate_cwd_field(cls, value: Optional[str]) -> Optional[str]:
        return validate_cwd(value)

    @field_validator("mcp_servers")
    @classmethod
    def unique_mcp(cls, value: Optional[List[McpServer]]) -> Optional[List[McpServer]]:
        if value is not None:
            unique_by(value, "id", "mcpServers")
        return value

    @field_validator("connector_grants")
    @classmethod
    def unique_connectors(cls, value: Optional[List[ConnectorGrant]]) -> Optional[List[ConnectorGrant]]:
        if value is not None:
            unique_by(value, "connector", "connectorGrants")
        return value

    @field_validator("name", "model_choice")
    @classmethod
    def strip_optional(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("value cannot be empty")
        return cleaned

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        return cleaned or None

    @field_validator("approval_level")
    @classmethod
    def validate_approval(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        return _normalize_level(value.strip())

    @field_validator("reply_style")
    @classmethod
    def validate_reply_style(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if cleaned not in REPLY_STYLES:
            raise ValueError("reply_style must be default or conversational")
        return cleaned

    @field_validator("visibility")
    @classmethod
    def validate_visibility(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if cleaned not in VISIBILITY_OPTIONS:
            raise ValueError("visibility must be everyone, admins, or people")
        return cleaned


class AgentResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    title: Optional[str] = None
    description: Optional[str] = None
    instructions: str
    soul: str = ""
    reply_style: str = "default"
    model_choice: str
    model_fallback: List[Dict[str, Any]] = Field(default_factory=list)
    approval_level: str
    visibility: str = "everyone"
    browser_enabled: bool = False
    memory_enabled: bool = True
    voice_enabled: bool = False
    knowledge_base_id: Optional[UUID] = None
    access_config: Dict[str, Any] = Field(default_factory=dict)
    is_active: bool
    avatar: AvatarMeta = Field(default_factory=AvatarMeta)
    computer: ComputerAccess = Field(default_factory=ComputerAccess)
    cwd: Optional[str] = None
    mcp_servers: List[McpServer] = Field(default_factory=list)
    connector_grants: List[ConnectorGrant] = Field(default_factory=list)
    tool_scope: ToolScope = Field(default_factory=ToolScope)
    outbound_policy: OutboundPolicy = Field(default_factory=OutboundPolicy)
    chief_of_staff: ChiefOfStaff = Field(default_factory=ChiefOfStaff)
    slack: SlackConfig = Field(default_factory=SlackConfig)
    data_room: DataRoomConfig = Field(default_factory=DataRoomConfig)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class AgentRevisionResponse(CamelModel):
    id: int
    agent_id: UUID
    changed_by: Optional[UUID] = None
    action: str
    changed_fields: List[str] = Field(default_factory=list)
    before_state: Dict[str, Any] = Field(default_factory=dict)
    after_state: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class AgentUsageResponse(CamelModel):
    agent_id: UUID
    window_days: int
    conversations: int
    messages: int
    tool_calls: int
    by_event_type: Dict[str, int] = Field(default_factory=dict)
    last_active_at: Optional[datetime] = None


class AgentPromptPreview(CamelModel):
    system_prompt: str
    sections: List[Dict[str, Any]] = Field(default_factory=list)
    tools: List[Dict[str, Any]] = Field(default_factory=list)
    approval_mode: str
    model: str
    limits: Dict[str, Any] = Field(default_factory=dict)
    notes: List[str] = Field(default_factory=list)
