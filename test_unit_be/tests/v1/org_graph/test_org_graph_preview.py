"""Org graph AccessMap-style view-as preview."""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from app.v1.org_graph.schema import EdgeResponse, NodeResponse
from app.v1.org_graph.services import OrgGraphService


def test_preview_includes_access_neighbors():
    org_id = uuid4()
    person_id = uuid4()
    agent_id = uuid4()
    other_id = uuid4()
    now = datetime.now(timezone.utc)

    person = NodeResponse(
        id=person_id,
        organization_id=org_id,
        label="Pat",
        node_type="person",
        metadata={"userId": str(uuid4())},
        created_by=None,
        created_at=now,
        updated_at=now,
    )
    agent = NodeResponse(
        id=agent_id,
        organization_id=org_id,
        label="Ada",
        node_type="agent",
        metadata={},
        created_by=None,
        created_at=now,
        updated_at=now,
    )
    other = NodeResponse(
        id=other_id,
        organization_id=org_id,
        label="Other",
        node_type="bot",
        metadata={},
        created_by=None,
        created_at=now,
        updated_at=now,
    )
    edges = [
        EdgeResponse(
            id=1,
            organization_id=org_id,
            from_node_id=person_id,
            to_node_id=agent_id,
            relation="can_access",
            created_at=now,
        ),
        EdgeResponse(
            id=2,
            organization_id=org_id,
            from_node_id=other_id,
            to_node_id=agent_id,
            relation="related_to",
            created_at=now,
        ),
    ]

    OrgGraphService.get_graph = staticmethod(
        lambda *_args, **_kwargs: SimpleNamespace(nodes=[person, agent, other], edges=edges)
    )

    result = OrgGraphService.preview(MagicMock(), org_id, person_node_id=person_id)
    visible_ids = {n.id for n in result.visible_nodes}
    assert person_id in visible_ids
    assert agent_id in visible_ids
    assert other_id not in visible_ids
    assert len(result.visible_edges) == 1
