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
