from __future__ import annotations
from uuid import UUID
from sqlalchemy.orm import Session
from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.org_graph.model import OrgGraphEdge, OrgGraphNode
from app.v1.org_graph.schema import EdgeCreate, EdgeResponse, NodeCreate, NodeResponse, OrgGraphResponse

class OrgGraphService:
    @staticmethod
    def get_graph(db: Session, organization_id: UUID) -> OrgGraphResponse:
        nodes = db.query(OrgGraphNode).filter(OrgGraphNode.organization_id == organization_id).order_by(OrgGraphNode.label.asc()).all()
        edges = db.query(OrgGraphEdge).filter(OrgGraphEdge.organization_id == organization_id).order_by(OrgGraphEdge.id.asc()).all()
        return OrgGraphResponse(
            nodes=[OrgGraphService._to_node(n) for n in nodes],
            edges=[OrgGraphService._to_edge(e) for e in edges],
        )
    @staticmethod
    def create_node(db: Session, organization_id: UUID, user_id: UUID, payload: NodeCreate) -> NodeResponse:
        row = OrgGraphNode(organization_id=organization_id, label=payload.label, node_type=payload.node_type, node_metadata=payload.metadata or {}, created_by=user_id)
        db.add(row); db.commit(); db.refresh(row)
        return OrgGraphService._to_node(row)
    @staticmethod
    def delete_node(db: Session, organization_id: UUID, node_id: UUID) -> None:
        row = db.query(OrgGraphNode).filter(OrgGraphNode.id == node_id, OrgGraphNode.organization_id == organization_id).first()
        if not row: raise NotFoundError("Node not found")
        db.delete(row); db.commit()
    @staticmethod
    def create_edge(db: Session, organization_id: UUID, payload: EdgeCreate) -> EdgeResponse:
        for node_id in (payload.from_node_id, payload.to_node_id):
            exists = db.query(OrgGraphNode).filter(OrgGraphNode.id == node_id, OrgGraphNode.organization_id == organization_id).first()
            if not exists: raise BadRequestError("Both nodes must exist in the organization graph")
        row = OrgGraphEdge(organization_id=organization_id, from_node_id=payload.from_node_id, to_node_id=payload.to_node_id, relation=payload.relation)
        db.add(row); db.commit(); db.refresh(row)
        return OrgGraphService._to_edge(row)
    @staticmethod
    def _to_node(row: OrgGraphNode) -> NodeResponse:
        return NodeResponse(id=row.id, organization_id=row.organization_id, label=row.label, node_type=row.node_type, metadata=row.node_metadata or {}, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
    @staticmethod
    def _to_edge(row: OrgGraphEdge) -> EdgeResponse:
        return EdgeResponse(id=row.id, organization_id=row.organization_id, from_node_id=row.from_node_id, to_node_id=row.to_node_id, relation=row.relation, created_at=row.created_at)
