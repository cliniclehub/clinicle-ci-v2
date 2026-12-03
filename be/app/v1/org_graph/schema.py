from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel

class NodeCreate(CamelModel):
    label: str = Field(..., min_length=1, max_length=255)
    node_type: str = Field("entity", min_length=1, max_length=64)
    metadata: Dict[str, Any] = Field(default_factory=dict)
    @field_validator("label")
    @classmethod
    def strip_label(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("label cannot be empty")
        return cleaned

class EdgeCreate(CamelModel):
    from_node_id: UUID
    to_node_id: UUID
    relation: str = Field("related_to", min_length=1, max_length=128)

class NodeUpdate(CamelModel):
    label: Optional[str] = Field(None, min_length=1, max_length=255)
    node_type: Optional[str] = Field(None, min_length=1, max_length=64)
    metadata: Optional[Dict[str, Any]] = None

    @field_validator("label")
    @classmethod
    def strip_label(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("label cannot be empty")
        return cleaned

class NodeResponse(CamelModel):
    id: UUID
    organization_id: UUID
    label: str
    node_type: str
    metadata: Dict[str, Any]
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime

class EdgeResponse(CamelModel):
    id: int
    organization_id: UUID
    from_node_id: UUID
    to_node_id: UUID
    relation: str
    created_at: datetime

class OrgGraphResponse(CamelModel):
    nodes: List[NodeResponse]
    edges: List[EdgeResponse]


class AuthApplyRequest(CamelModel):
    summary: Optional[str] = Field(None, max_length=1000)


class AuthApplyResponse(CamelModel):
    id: int
    organization_id: UUID
    applied_by: Optional[UUID] = None
    summary: Optional[str] = None
    snapshot: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime
    grants_applied: int = 0


class OrgGraphPreviewResponse(CamelModel):
    """AccessMap-style view-as roster (hosted; no OS ACLs)."""

    person_user_id: Optional[UUID] = None
    person_node_id: Optional[UUID] = None
    visible_nodes: List[NodeResponse] = Field(default_factory=list)
    visible_edges: List[EdgeResponse] = Field(default_factory=list)
    note: str = "Hosted preview of can_access / member_of / manages edges from the person node."


class Audience(CamelModel):
    everyone: bool = False
    teams: List[str] = Field(default_factory=list)
    people: List[str] = Field(default_factory=list)


class MapTarget(CamelModel):
    kind: str = Field(..., pattern="^(everyone|team|person)$")
    id: Optional[str] = None
    email: Optional[str] = None


class AccessMapBot(CamelModel):
    id: UUID
    name: str
    description: str = ""
    bot_type: Optional[str] = None
    state: Optional[str] = None
    version: Optional[int] = None
    access: Optional[Audience] = None
    knowledge: bool = False
    delegation: Optional[Dict[str, Any]] = None
    has_draft: bool = False


class AccessMapTeam(CamelModel):
    id: str
    name: str
    members: List[str] = Field(default_factory=list)
    description: str = ""
    color: Optional[str] = None


class AccessMapPerson(CamelModel):
    email: str
    name: str
    role: str = "member"


class AccessMapView(CamelModel):
    revision: str
    bots: List[AccessMapBot] = Field(default_factory=list)
    teams: List[AccessMapTeam] = Field(default_factory=list)
    people: List[AccessMapPerson] = Field(default_factory=list)
    orchestrator_order: List[str] = Field(default_factory=list)
    layout: Dict[str, Dict[str, float]] = Field(default_factory=dict)


class AccessMapChange(CamelModel):
    kind: str
    bot_id: Optional[UUID] = None
    target: Optional[MapTarget] = None
    team_id: Optional[str] = None
    name: Optional[str] = None
    color: Optional[str] = None
    description: Optional[str] = None
    email: Optional[str] = None
    bot_ids: Optional[List[UUID]] = None


class AccessMapApplyRequest(CamelModel):
    revision: str = Field(..., min_length=1, max_length=128)
    changes: List[AccessMapChange] = Field(default_factory=list, max_length=200)


class AccessMapApplyResult(CamelModel):
    view: AccessMapView
    published: List[Dict[str, Any]] = Field(default_factory=list)
    created_teams: Dict[str, str] = Field(default_factory=dict)
    apply_id: Optional[int] = None


class AccessMapPoint(CamelModel):
    x: float
    y: float


class AccessMapLayoutRequest(CamelModel):
    nodes: Dict[str, AccessMapPoint] = Field(default_factory=dict)


class DepartmentAclPublishRequest(CamelModel):
    team_id: UUID


class DepartmentAclPublishResult(CamelModel):
    team_id: UUID
    team_name: str
    published: List[Dict[str, Any]] = Field(default_factory=list)
    apply_id: Optional[int] = None
