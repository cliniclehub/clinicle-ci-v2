from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.org_graph.model import OrgGraphAuthApply, OrgGraphEdge, OrgGraphNode
from app.v1.org_graph.schema import (
    AuthApplyRequest,
    AuthApplyResponse,
    EdgeCreate,
    EdgeResponse,
    NodeCreate,
    NodeResponse,
    NodeUpdate,
    OrgGraphPreviewResponse,
    OrgGraphResponse,
)

NODE_TYPES = frozenset({"entity", "person", "agent", "team", "bot", "department"})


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
        node_type = (payload.node_type or "entity").strip().lower()
        if node_type not in NODE_TYPES:
            raise BadRequestError(
                "node_type must be one of: entity, person, agent, team, bot, department"
            )
        row = OrgGraphNode(
            organization_id=organization_id,
            label=payload.label,
            node_type=node_type,
            node_metadata=payload.metadata or {},
            created_by=user_id,
        )
        db.add(row); db.commit(); db.refresh(row)
        return OrgGraphService._to_node(row)

    @staticmethod
    def update_node(
        db: Session, organization_id: UUID, node_id: UUID, payload: NodeUpdate
    ) -> NodeResponse:
        row = (
            db.query(OrgGraphNode)
            .filter(OrgGraphNode.id == node_id, OrgGraphNode.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Node not found")
        if payload.label is not None:
            row.label = payload.label
        if payload.node_type is not None:
            node_type = payload.node_type.strip().lower()
            if node_type not in NODE_TYPES:
                raise BadRequestError(
                    "node_type must be one of: entity, person, agent, team, bot, department"
                )
            row.node_type = node_type
        if payload.metadata is not None:
            row.node_metadata = payload.metadata
        db.commit()
        db.refresh(row)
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
    def delete_edge(db: Session, organization_id: UUID, edge_id: int) -> None:
        row = (
            db.query(OrgGraphEdge)
            .filter(OrgGraphEdge.id == edge_id, OrgGraphEdge.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Edge not found")
        db.delete(row)
        db.commit()

    @staticmethod
    def apply_auth(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        payload: AuthApplyRequest,
    ) -> AuthApplyResponse:
        """AccessMap-style publish: snapshot graph edges as applied grants (no OS ACLs)."""
        graph = OrgGraphService.get_graph(db, organization_id)
        grants = [
            {
                "fromNodeId": str(edge.from_node_id),
                "toNodeId": str(edge.to_node_id),
                "relation": edge.relation,
            }
            for edge in graph.edges
            if edge.relation in {"can_access", "member_of", "manages", "reports_to", "related_to"}
        ]
        snapshot = {
            "nodeCount": len(graph.nodes),
            "edgeCount": len(graph.edges),
            "grants": grants,
            "nodes": [
                {
                    "id": str(node.id),
                    "label": node.label,
                    "nodeType": node.node_type,
                    "x": (node.metadata or {}).get("x"),
                    "y": (node.metadata or {}).get("y"),
                }
                for node in graph.nodes
            ],
        }
        row = OrgGraphAuthApply(
            organization_id=organization_id,
            applied_by=user_id,
            summary=(payload.summary or f"Applied {len(grants)} graph grants").strip()[:1000],
            snapshot=snapshot,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return AuthApplyResponse(
            id=row.id,
            organization_id=row.organization_id,
            applied_by=row.applied_by,
            summary=row.summary,
            snapshot=row.snapshot or {},
            created_at=row.created_at,
            grants_applied=len(grants),
        )

    @staticmethod
    def list_auth_applies(
        db: Session, organization_id: UUID, limit: int = 20
    ) -> List[AuthApplyResponse]:
        rows = (
            db.query(OrgGraphAuthApply)
            .filter(OrgGraphAuthApply.organization_id == organization_id)
            .order_by(OrgGraphAuthApply.id.desc())
            .limit(max(1, min(limit, 100)))
            .all()
        )
        out: List[AuthApplyResponse] = []
        for row in rows:
            grants = (row.snapshot or {}).get("grants") if isinstance(row.snapshot, dict) else []
            out.append(
                AuthApplyResponse(
                    id=row.id,
                    organization_id=row.organization_id,
                    applied_by=row.applied_by,
                    summary=row.summary,
                    snapshot=row.snapshot or {},
                    created_at=row.created_at,
                    grants_applied=len(grants) if isinstance(grants, list) else 0,
                )
            )
        return out

    @staticmethod
    def preview(
        db: Session,
        organization_id: UUID,
        *,
        person_user_id: Optional[UUID] = None,
        person_node_id: Optional[UUID] = None,
    ) -> OrgGraphPreviewResponse:
        """View-as roster: nodes reachable from a person via access-ish relations."""
        graph = OrgGraphService.get_graph(db, organization_id)
        person = None
        if person_node_id is not None:
            person = next((n for n in graph.nodes if n.id == person_node_id), None)
        elif person_user_id is not None:
            person = next(
                (
                    n
                    for n in graph.nodes
                    if n.node_type in {"person", "entity"}
                    and str((n.metadata or {}).get("userId") or "") == str(person_user_id)
                ),
                None,
            )
            if person is None:
                # Fall back to first person-typed node when metadata lacks userId.
                person = next((n for n in graph.nodes if n.node_type == "person"), None)

        if person is None:
            return OrgGraphPreviewResponse(
                person_user_id=person_user_id,
                person_node_id=person_node_id,
                visible_nodes=[],
                visible_edges=[],
                note="No person node matched; add a person node with metadata.userId to preview.",
            )

        access_relations = {"can_access", "member_of", "manages", "reports_to"}
        visible_ids = {person.id}
        visible_edges: List[EdgeResponse] = []
        for edge in graph.edges:
            if edge.relation not in access_relations:
                continue
            if edge.from_node_id == person.id or edge.to_node_id == person.id:
                visible_ids.add(edge.from_node_id)
                visible_ids.add(edge.to_node_id)
                visible_edges.append(edge)

        visible_nodes = [n for n in graph.nodes if n.id in visible_ids]
        return OrgGraphPreviewResponse(
            person_user_id=person_user_id,
            person_node_id=person.id,
            visible_nodes=visible_nodes,
            visible_edges=visible_edges,
        )

    @staticmethod
    def _to_node(row: OrgGraphNode) -> NodeResponse:
        return NodeResponse(id=row.id, organization_id=row.organization_id, label=row.label, node_type=row.node_type, metadata=row.node_metadata or {}, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
    @staticmethod
    def _to_edge(row: OrgGraphEdge) -> EdgeResponse:
        return EdgeResponse(id=row.id, organization_id=row.organization_id, from_node_id=row.from_node_id, to_node_id=row.to_node_id, relation=row.relation, created_at=row.created_at)
