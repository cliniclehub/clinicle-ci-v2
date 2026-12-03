from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from app.common.base_schema import CamelModel

CONVERSATION_MODES = ("direct", "room")
ROUTING_MODES = ("mention", "round_robin", "all", "primary")


class ConversationCreate(CamelModel):
    title: str = Field("New conversation", min_length=1, max_length=255)
    agent_id: Optional[UUID] = None
    knowledge_base_id: Optional[UUID] = None
    mode: str = "direct"
    participant_agent_ids: List[UUID] = Field(default_factory=list)
    routing_mode: str = "mention"
    channel_hook_id: Optional[UUID] = None
    room_settings: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        return cleaned or "New conversation"

    @field_validator("mode")
    @classmethod
    def _mode(cls, value: str) -> str:
        cleaned = (value or "direct").strip().lower()
        if cleaned not in CONVERSATION_MODES:
            raise ValueError(f"mode must be one of: {', '.join(CONVERSATION_MODES)}")
        return cleaned

    @field_validator("routing_mode")
    @classmethod
    def _routing(cls, value: str) -> str:
        cleaned = (value or "mention").strip().lower()
        if cleaned not in ROUTING_MODES:
            raise ValueError(f"routingMode must be one of: {', '.join(ROUTING_MODES)}")
        return cleaned

    @field_validator("participant_agent_ids")
    @classmethod
    def _participants(cls, value: List[UUID]) -> List[UUID]:
        return list(dict.fromkeys(value or []))

    @model_validator(mode="after")
    def _room_needs_members(self) -> "ConversationCreate":
        if self.mode == "room":
            members = list(self.participant_agent_ids)
            if self.agent_id and self.agent_id not in members:
                members.insert(0, self.agent_id)
            if len(members) < 2:
                raise ValueError("room mode requires at least two participantAgentIds (or agentId + one more)")
            self.participant_agent_ids = members
        return self


class ConversationUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    agent_id: Optional[UUID] = None
    knowledge_base_id: Optional[UUID] = None
    participant_agent_ids: Optional[List[UUID]] = None
    routing_mode: Optional[str] = None
    channel_hook_id: Optional[UUID] = None
    room_settings: Optional[Dict[str, Any]] = None
    status: Optional[str] = None

    @field_validator("routing_mode")
    @classmethod
    def _routing(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip().lower()
        if cleaned not in ROUTING_MODES:
            raise ValueError(f"routingMode must be one of: {', '.join(ROUTING_MODES)}")
        return cleaned


class ConversationResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    agent_id: Optional[UUID] = None
    knowledge_base_id: Optional[UUID] = None
    status: str
    mode: str = "direct"
    participant_agent_ids: List[UUID] = Field(default_factory=list)
    routing_mode: str = "mention"
    turn_cursor: int = 0
    channel_hook_id: Optional[UUID] = None
    room_settings: Dict[str, Any] = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class ConversationMessageCreate(CamelModel):
    content: str = Field(..., min_length=1, max_length=50000)
    target_agent_ids: List[UUID] = Field(default_factory=list)
    mention_picks: List[UUID] = Field(default_factory=list)
    deliver_outbound: bool = False

    @field_validator("target_agent_ids", "mention_picks")
    @classmethod
    def _ids(cls, value: List[UUID]) -> List[UUID]:
        return list(dict.fromkeys(value or []))[:20]


class ConversationMessageResponse(CamelModel):
    id: int
    conversation_id: UUID
    organization_id: UUID
    role: str
    content: str
    citations: List[Dict[str, Any]]
    tool_calls: List[Dict[str, Any]] = Field(default_factory=list)
    agent_id: Optional[UUID] = None
    pinned: bool = False
    metadata: Dict[str, Any] = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime


class ConversationDetailResponse(CamelModel):
    conversation: ConversationResponse
    messages: List[ConversationMessageResponse]
    queue: List[Dict[str, Any]] = Field(default_factory=list)


class MessagePinRequest(CamelModel):
    pinned: bool = True


class MessageSearchResponse(CamelModel):
    query: str
    messages: List[ConversationMessageResponse]
    total: int
