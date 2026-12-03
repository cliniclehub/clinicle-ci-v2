"""Request/response schemas for the typed Bot Builder engines."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Dict, List, Literal, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel
from app.v1.bot_builder.capabilities import BOT_TYPES, CAPABILITY_KEYS, POLICY_MODES, PUBLICATION_STATES
from app.v1.bot_builder.sql_definitions import SEMANTIC_KINDS, validate_semantic_key

_HOST = re.compile(r"^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:]+\]$")
_NO_SPECIAL = re.compile(r"^[^\0;]+$")


class Issue(CamelModel):
    level: Literal["error", "warning"]
    path: str
    message: str


#---------------------------------
# SQL connectors
#---------------------------------
class ConnectorCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=100)
    host: str = Field(..., min_length=1, max_length=253)
    port: int = Field(1433, ge=1, le=65535)
    database_name: str = Field(..., min_length=1, max_length=128)
    username: str = Field(..., min_length=1, max_length=128)
    # A reference into the intelligence-settings vault; secrets are never stored or returned here.
    credential_ref: Optional[str] = Field(None, max_length=255)
    encrypt: bool = True
    trust_server_certificate: bool = False
    max_rows: int = Field(500, ge=1, le=5000)
    timeout_ms: int = Field(30_000, ge=1000, le=120_000)
    tier: Literal["general", "finance", "restricted"] = "general"

    @field_validator("host")
    @classmethod
    def _host_ok(cls, value: str) -> str:
        if not _HOST.match(value):
            raise ValueError("Use a host name or IP address.")
        return value

    @field_validator("database_name", "username")
    @classmethod
    def _no_special(cls, value: str) -> str:
        if not _NO_SPECIAL.match(value):
            raise ValueError("Contains characters that are not allowed.")
        return value


class ConnectorUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    host: Optional[str] = Field(None, min_length=1, max_length=253)
    port: Optional[int] = Field(None, ge=1, le=65535)
    database_name: Optional[str] = Field(None, min_length=1, max_length=128)
    username: Optional[str] = Field(None, min_length=1, max_length=128)
    credential_ref: Optional[str] = Field(None, max_length=255)
    encrypt: Optional[bool] = None
    trust_server_certificate: Optional[bool] = None
    max_rows: Optional[int] = Field(None, ge=1, le=5000)
    timeout_ms: Optional[int] = Field(None, ge=1000, le=120_000)
    tier: Optional[Literal["general", "finance", "restricted"]] = None
    status: Optional[Literal["active", "disabled"]] = None

    @field_validator("host")
    @classmethod
    def _host_ok(cls, value: Optional[str]) -> Optional[str]:
        if value is not None and not _HOST.match(value):
            raise ValueError("Use a host name or IP address.")
        return value


class ConnectorResponse(CamelModel):
    id: UUID
    name: str
    host: str
    port: int
    database_name: str
    username: str
    has_credential: bool
    encrypt: bool
    trust_server_certificate: bool
    max_rows: int
    timeout_ms: int
    tier: str
    disabled: bool
    created_at: datetime
    updated_at: datetime


#---------------------------------
# SQL mapping sets
#---------------------------------
class Audience(CamelModel):
    everyone: bool = True
    teams: List[str] = Field(default_factory=list, max_length=32)
    people: List[str] = Field(default_factory=list, max_length=500)


class MappingSetCreate(CamelModel):
    connector_id: UUID
    name: str = Field(..., min_length=1, max_length=100)
    definition: Dict[str, Any]
    audience: Audience = Field(default_factory=Audience)


class MappingSetUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    definition: Optional[Dict[str, Any]] = None
    audience: Optional[Audience] = None


class NoteBody(CamelModel):
    note: str = Field("", max_length=500)


class MappingSetResponse(CamelModel):
    id: UUID
    set_key: UUID
    version: int
    connector_id: UUID
    name: str
    status: str
    definition: Dict[str, Any] = Field(default_factory=dict)
    schema_hash: str
    audience: Dict[str, Any] = Field(default_factory=dict)
    issues: List[Issue] = Field(default_factory=list)
    object_count: int = 0
    created_by: Optional[UUID] = None
    created_at: datetime
    approved_by: Optional[UUID] = None
    approved_at: Optional[datetime] = None


class MappingApprovalResponse(CamelModel):
    id: int
    version: int
    action: str
    actor_id: Optional[UUID] = None
    note: str
    created_at: datetime


#---------------------------------
# Catalog
#---------------------------------
class CatalogColumn(CamelModel):
    name: str = Field(..., min_length=1, max_length=256)
    type: Optional[str] = Field(None, max_length=64)


class CatalogObject(CamelModel):
    name: str = Field(..., min_length=1, max_length=256)
    description: str = Field("", max_length=1000)
    columns: List[CatalogColumn] = Field(..., min_length=1, max_length=300)


class SnapshotCreate(CamelModel):
    connector_id: UUID
    objects: List[CatalogObject] = Field(..., min_length=1, max_length=300)


class SnapshotResponse(CamelModel):
    id: UUID
    connector_id: UUID
    fingerprint: str
    object_count: int
    changed: bool = False
    proposals_created: int = 0
    taken_by: Optional[UUID] = None
    taken_at: datetime


class ProposalResponse(CamelModel):
    id: UUID
    snapshot_id: UUID
    connector_id: UUID
    object_name: str
    status: str
    payload: Dict[str, Any] = Field(default_factory=dict)
    provenance: Dict[str, Any] = Field(default_factory=dict)
    reviewed_by: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    mapping_set_key: Optional[UUID] = None
    created_at: datetime


class ProposalAccept(CamelModel):
    # Add the object to an existing mapping set (a new draft is opened when it is approved)...
    mapping_set_key: Optional[UUID] = None
    # ...or start a new mapping set with this name (defaults to the object name).
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    payload: Optional[Dict[str, Any]] = None


#---------------------------------
# Semantic / meaning
#---------------------------------
class SemanticCreate(CamelModel):
    def_key: str = Field(..., min_length=1, max_length=64)
    kind: str
    name: str = Field(..., min_length=1, max_length=100)
    description: str = Field("", max_length=1000)
    mapping_set_key: Optional[UUID] = None
    definition: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("def_key")
    @classmethod
    def _key(cls, value: str) -> str:
        return validate_semantic_key(value)

    @field_validator("kind")
    @classmethod
    def _kind(cls, value: str) -> str:
        if value not in SEMANTIC_KINDS:
            raise ValueError("invalid kind")
        return value


class SemanticUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    description: Optional[str] = Field(None, max_length=1000)
    mapping_set_key: Optional[UUID] = None
    definition: Optional[Dict[str, Any]] = None


class SemanticResponse(CamelModel):
    id: UUID
    def_key: str
    version: int
    kind: str
    name: str
    description: str
    mapping_set_key: Optional[UUID] = None
    definition: Dict[str, Any] = Field(default_factory=dict)
    status: str
    issues: List[Issue] = Field(default_factory=list)
    created_by: Optional[UUID] = None
    created_at: datetime
    approved_by: Optional[UUID] = None
    approved_at: Optional[datetime] = None


#---------------------------------
# Tools
#---------------------------------
class ToolCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=100)
    description: str = Field("", max_length=1000)
    kind: Literal["follow_up", "webhook"]
    url: Optional[str] = Field(None, max_length=2000)
    signing_secret_ref: Optional[str] = Field(None, max_length=255)

    @field_validator("url")
    @classmethod
    def _https(cls, value: Optional[str]) -> Optional[str]:
        if value is not None and not re.match(r"^https?://[^\s/]+", value):
            raise ValueError("Use an http(s) URL.")
        return value or None


class ToolUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    description: Optional[str] = Field(None, max_length=1000)
    url: Optional[str] = Field(None, max_length=2000)
    signing_secret_ref: Optional[str] = Field(None, max_length=255)
    status: Optional[Literal["active", "disabled"]] = None


class ToolResponse(CamelModel):
    id: UUID
    name: str
    description: str
    kind: str
    url: Optional[str] = None
    has_signing_secret: bool
    status: str
    disabled: bool
    created_at: datetime
    updated_at: datetime


class ToolExecuteRequest(CamelModel):
    """Outbound webhook execution payload (title/detail for audit; body for the HTTP POST)."""

    title: str = Field(..., min_length=1, max_length=200)
    detail: str = Field("", max_length=4000)
    payload: Dict[str, Any] = Field(default_factory=dict)
    dry_run: bool = False


class ToolExecuteResponse(CamelModel):
    status: str  # sent | dry_run | failed | skipped
    http_status: Optional[int] = None
    detail: Dict[str, Any] = Field(default_factory=dict)


class ConnectorTestResponse(CamelModel):
    server_version: Optional[str] = None
    checks: List[Dict[str, str]] = Field(default_factory=list)
    ok: bool = False


class ConnectorQueryRequest(CamelModel):
    sql: str = Field(..., min_length=1, max_length=20_000)
    parameters: Dict[str, Any] = Field(default_factory=dict)
    max_rows: Optional[int] = Field(None, ge=1, le=5000)


class ConnectorQueryResponse(CamelModel):
    columns: List[str] = Field(default_factory=list)
    rows: List[List[Any]] = Field(default_factory=list)
    truncated: bool = False
    row_count: int = 0


class LiveSnapshotRequest(CamelModel):
    connector_id: UUID


#---------------------------------
# Bots
#---------------------------------
class BotSummary(CamelModel):
    id: UUID
    name: str
    description: Optional[str] = None
    bot_type: Optional[str] = None
    published_version: Optional[int] = None
    state: Optional[str] = None
    draft_version: Optional[int] = None
    orchestrator_id: Optional[str] = None


class ConfigVersionResponse(CamelModel):
    agent_id: UUID
    version: int
    status: str
    bot_type: str
    config: Dict[str, Any]
    config_hash: str
    issues: Optional[List[Issue]] = None
    validated_at: Optional[datetime] = None
    note: str = ""
    created_by: Optional[UUID] = None
    created_at: datetime
    published_by: Optional[UUID] = None
    published_at: Optional[datetime] = None


class BotDetail(BotSummary):
    draft: Optional[ConfigVersionResponse] = None
    published: Optional[ConfigVersionResponse] = None
    versions: List[ConfigVersionResponse] = Field(default_factory=list)


class DraftSave(CamelModel):
    config: Dict[str, Any]
    note: str = Field("", max_length=500)
    # Optimistic check: the published version the editor was opened at (null = never published).
    base_version: Optional[int] = None


class PublishBody(CamelModel):
    base_version: Optional[int] = None


class RollbackBody(CamelModel):
    version: int = Field(..., ge=1)


class StateBody(CamelModel):
    state: str

    @field_validator("state")
    @classmethod
    def _state(cls, value: str) -> str:
        if value not in PUBLICATION_STATES:
            raise ValueError("invalid state")
        return value


class BotTypeInfo(CamelModel):
    key: str
    default_config: Dict[str, Any]


class BotTypesResponse(CamelModel):
    bot_types: List[BotTypeInfo]
    capabilities: List[Dict[str, str]]
    policy_modes: List[str]
    policy: "PolicyResponse"


#---------------------------------
# Templates
#---------------------------------
class TemplateCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=100)
    description: str = Field("", max_length=1000)
    bot_type: str = "custom"
    config: Optional[Dict[str, Any]] = None

    @field_validator("bot_type")
    @classmethod
    def _type(cls, value: str) -> str:
        if value not in BOT_TYPES:
            raise ValueError("invalid bot type")
        return value


class TemplateUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=100)
    description: Optional[str] = Field(None, max_length=1000)
    config: Optional[Dict[str, Any]] = None
    status: Optional[Literal["active", "archived"]] = None


class TemplateResponse(CamelModel):
    id: UUID
    name: str
    description: str
    bot_type: str
    config: Dict[str, Any]
    status: str
    created_at: datetime
    updated_at: datetime


#---------------------------------
# Policy
#---------------------------------
class PolicyUpdate(CamelModel):
    revision: int = Field(..., ge=0)
    modes: Dict[str, str] = Field(default_factory=dict)
    sql_agent_template: Optional[bool] = None

    @field_validator("modes")
    @classmethod
    def _modes(cls, value: Dict[str, str]) -> Dict[str, str]:
        for key, mode in value.items():
            if key not in CAPABILITY_KEYS:
                raise ValueError(f"unknown capability {key}")
            if mode not in POLICY_MODES:
                raise ValueError(f"invalid mode for {key}")
        return value


class PolicyResponse(CamelModel):
    revision: int
    modes: Dict[str, str]
    sql_agent_template: bool
    can_manage: bool
    can_manage_templates: bool


#---------------------------------
# Runs, audit, teams, overview
#---------------------------------
class RunResponse(CamelModel):
    id: int
    run_kind: str
    status: str
    target_kind: str
    target_id: str
    summary: Dict[str, Any] = Field(default_factory=dict)
    duration_ms: Optional[int] = None
    created_by: Optional[UUID] = None
    created_at: datetime


class AuditResponse(CamelModel):
    id: int
    actor_id: Optional[UUID] = None
    action: str
    target_kind: str
    target_id: str
    outcome: str
    detail: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class TeamSummary(CamelModel):
    id: UUID
    name: str
    description: Optional[str] = None
    member_count: int
    bots: List[UUID] = Field(default_factory=list)


class OverviewResponse(CamelModel):
    counts: Dict[str, int]
    policy: PolicyResponse


BotTypesResponse.model_rebuild()
