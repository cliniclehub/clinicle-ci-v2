from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field

from app.common.base_schema import CamelModel

APPROVAL_STATUSES = frozenset({"pending", "approved", "denied"})


class ToolApprovalDecision(CamelModel):
    note: Optional[str] = Field(None, max_length=2000)


class ToolApprovalResponse(CamelModel):
    id: UUID
    organization_id: UUID
    agent_id: Optional[UUID] = None
    conversation_id: Optional[UUID] = None
    requested_by: Optional[UUID] = None
    tool_name: str
    tool_args: Dict[str, Any] = Field(default_factory=dict)
    risk: str
    status: str
    result: Optional[Dict[str, Any]] = None
    decision_note: Optional[str] = None
    decided_by: Optional[UUID] = None
    decided_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime


class ToolApprovalDecisionResponse(CamelModel):
    approval: ToolApprovalResponse
    assistant_text: str
    approval_required: bool = False
    pending_approval_ids: List[str] = Field(default_factory=list)
    tool_calls: List[Dict[str, Any]] = Field(default_factory=list)
    message_id: Optional[int] = None
