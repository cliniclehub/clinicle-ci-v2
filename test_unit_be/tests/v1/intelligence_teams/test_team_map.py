"""Hosted TeamMap projection and compose helpers (mocked DB)."""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.v1.intelligence_teams.schema import (
    TEAM_MAP_INSTRUCTIONS_MAX_BYTES,
    TeamInstructionsUpdate,
    TeamMapComposeRequest,
)
from app.v1.intelligence_teams.services import TeamService


def test_compose_request_rejects_blank_text():
    with pytest.raises(ValidationError):
        TeamMapComposeRequest(text="   ", targets=["everyone"])


def test_instructions_update_respects_byte_cap_in_schema():
    ok = TeamInstructionsUpdate(text="x" * 100)
    assert ok.text == "x" * 100
    with pytest.raises(ValidationError):
        TeamInstructionsUpdate(text="y" * (TEAM_MAP_INSTRUCTIONS_MAX_BYTES + 1))


def test_get_map_groups_agents_and_unassigned():
    org_id = uuid4()
    team_id = uuid4()
    agent_on = uuid4()
    agent_off = uuid4()
    now = datetime.now(timezone.utc)

    team = SimpleNamespace(
        id=team_id,
        organization_id=org_id,
        name="Clinic Ops",
        instructions="Keep PHI out of Slack.",
        updated_at=now,
    )
    membership = SimpleNamespace(
        id=1,
        team_id=team_id,
        organization_id=org_id,
        agent_id=agent_on,
        chief=True,
        layout={"x": 10, "y": 20},
        created_at=now,
        updated_at=now,
    )
    agent_a = SimpleNamespace(
        id=agent_on, name="Ada", title="Chief", is_active=True, organization_id=org_id
    )
    agent_b = SimpleNamespace(
        id=agent_off, name="Bob", title="Runner", is_active=True, organization_id=org_id
    )

    db = MagicMock()

    def query_side_effect(model):
        q = MagicMock()
        name = getattr(model, "__name__", str(model))
        if name == "IntelligenceTeam":
            q.filter.return_value.order_by.return_value.all.return_value = [team]
        elif name == "IntelligenceTeamAgent":
            q.filter.return_value.all.return_value = [membership]
        elif name == "Agent":
            q.filter.return_value.all.return_value = [agent_a, agent_b]
        elif name == "Conversation":
            chained = q.filter.return_value.order_by.return_value.limit.return_value
            chained.all.return_value = []
        elif name == "ToolApproval":
            chained = q.filter.return_value.order_by.return_value.limit.return_value
            chained.all.return_value = []
        else:
            q.filter.return_value.all.return_value = []
        return q

    db.query.side_effect = query_side_effect

    result = TeamService.get_map(db, org_id)
    assert result.agent_count == 2
    assert len(result.teams) == 1
    assert result.teams[0].name == "Clinic Ops"
    assert result.teams[0].agents[0].agent_id == agent_on
    assert result.teams[0].agents[0].chief is True
    assert result.teams[0].instructions_preview and "PHI" in result.teams[0].instructions_preview
    assert len(result.unassigned) == 1
    assert result.unassigned[0].agent_id == agent_off
    assert result.edges == []


def test_compose_resolves_everyone_and_creates_deliveries():
    org_id = uuid4()
    user_id = uuid4()
    agent_id = uuid4()
    conversation_id = uuid4()
    now = datetime.now(timezone.utc)

    agent = SimpleNamespace(id=agent_id, name="Ada", organization_id=org_id)
    conversation = SimpleNamespace(
        id=conversation_id,
        organization_id=org_id,
        agent_id=agent_id,
        mode="direct",
        status="active",
        updated_at=now,
    )

    db = MagicMock()

    def query_side_effect(model):
        q = MagicMock()
        name = getattr(model, "__name__", str(model))
        if name == "Agent":
            q.filter.return_value.all.return_value = [agent]
        elif name == "IntelligenceTeam":
            q.filter.return_value.all.return_value = []
        elif name == "IntelligenceTeamAgent":
            q.filter.return_value.all.return_value = []
        elif name == "Conversation":
            chained = q.filter.return_value.order_by.return_value
            chained.first.return_value = conversation
        else:
            q.filter.return_value.all.return_value = []
        return q

    db.query.side_effect = query_side_effect

    result = TeamService.compose(
        db,
        org_id,
        user_id,
        TeamMapComposeRequest(text="Standup in 5", targets=["everyone"]),
    )
    assert len(result.deliveries) == 1
    assert result.deliveries[0].agent_id == agent_id
    assert result.deliveries[0].conversation_id == conversation_id
    assert result.unresolved == []
    db.add.assert_called()
    db.commit.assert_called()


def test_assert_instructions_size_raises():
    with pytest.raises(Exception) as exc:
        TeamService._assert_instructions_size("z" * (TEAM_MAP_INSTRUCTIONS_MAX_BYTES + 10))
    assert "instructions exceed" in str(exc.value)
