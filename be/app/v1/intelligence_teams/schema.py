from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

TEAM_MAP_INSTRUCTIONS_MAX_BYTES = 24_000


class TeamCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    description: Optional[str] = None
    instructions: Optional[str] = None

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("name cannot be empty")
        return cleaned


class TeamUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = None
    instructions: Optional[str] = None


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
    instructions: str = ""
    member_count: int = 0
    agent_count: int = 0
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class TeamAgentCreate(CamelModel):
    agent_id: UUID
    chief: bool = False
    layout: Optional[Dict[str, Any]] = None


class TeamAgentUpdate(CamelModel):
    chief: Optional[bool] = None
    layout: Optional[Dict[str, Any]] = None
    team_id: Optional[UUID] = None


class TeamAgentResponse(CamelModel):
    id: int
    team_id: UUID
    organization_id: UUID
    agent_id: UUID
    name: str
    title: Optional[str] = None
    chief: bool = False
    is_active: bool = True
    activity: str = "idle"
    layout: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    updated_at: datetime


class TeamInstructionsResponse(CamelModel):
    team_id: UUID
    text: str
    updated_at: Optional[datetime] = None
    max_bytes: int = TEAM_MAP_INSTRUCTIONS_MAX_BYTES


class TeamInstructionsUpdate(CamelModel):
    text: str = Field(default="", max_length=TEAM_MAP_INSTRUCTIONS_MAX_BYTES)


class TeamMapAgent(CamelModel):
    agent_id: UUID
    name: str
    title: Optional[str] = None
    chief: bool = False
    is_active: bool = True
    activity: str = "idle"
    layout: Dict[str, Any] = Field(default_factory=dict)


class TeamMapSection(CamelModel):
    id: Optional[UUID] = None
    name: str
    instructions_preview: Optional[str] = None
    agents: List[TeamMapAgent] = Field(default_factory=list)


class TeamMapEdge(CamelModel):
    source_agent_id: UUID
    target_agent_id: UUID
    state: str = "connected"
    reason: Optional[str] = None
    conversation_id: Optional[UUID] = None
    last_at: Optional[datetime] = None


class TeamMapResponse(CamelModel):
    teams: List[TeamMapSection] = Field(default_factory=list)
    unassigned: List[TeamMapAgent] = Field(default_factory=list)
    edges: List[TeamMapEdge] = Field(default_factory=list)
    agent_count: int = 0


class TeamMapComposeRequest(CamelModel):
    text: str = Field(..., min_length=1, max_length=8_000)
    targets: List[str] = Field(default_factory=list)

    @field_validator("text")
    @classmethod
    def strip_text(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("text cannot be empty")
        return cleaned


class TeamMapComposeDelivery(CamelModel):
    agent_id: UUID
    conversation_id: UUID


class TeamMapComposeResponse(CamelModel):
    deliveries: List[TeamMapComposeDelivery] = Field(default_factory=list)
    unresolved: List[str] = Field(default_factory=list)


class TeamExportRequest(CamelModel):
    team_id: Optional[UUID] = None
    format: str = Field("package", pattern="^(package|manifest)$")
    name: Optional[str] = Field(None, max_length=255)
    include_agents: bool = True
    include_members: bool = True
    dry_run: bool = False


class TeamExportResponse(CamelModel):
    document: Dict[str, Any]
    filename: str
    summary: Dict[str, Any] = Field(default_factory=dict)


class TeamImportRequest(CamelModel):
    document: Dict[str, Any]
    dry_run: bool = False


class TeamImportResponse(CamelModel):
    team_id: Optional[UUID] = None
    team_name: str
    agents_linked: int = 0
    members_added: int = 0
    dry_run: bool = False
    warnings: List[str] = Field(default_factory=list)
