"""AgentService create/list/update/delete with mocked DB."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.agents.schema import AgentCreate, AgentUpdate
from app.v1.agents.services import AgentService


def _q(result=None, *, all_rows=None):
    q = MagicMock()
    q.filter.return_value = q
    q.order_by.return_value = q
    q.first.return_value = result
    q.all.return_value = all_rows if all_rows is not None else []
    return q


def _agent(**overrides):
    now = datetime.now(timezone.utc)
    data = {
        "id": uuid4(),
        "organization_id": uuid4(),
        "name": "Triage Bot",
        "title": None,
        "description": "Helps staff",
        "instructions": "Be concise",
        "soul": "",
        "reply_style": "default",
        "model_choice": "platform-default",
        "model_fallback": [],
        "approval_level": "ask",
        "visibility": "everyone",
        "browser_enabled": False,
        "memory_enabled": True,
        "voice_enabled": False,
        "knowledge_base_id": None,
        "access_config": {},
        "is_active": True,
        "created_by": uuid4(),
        "created_at": now,
        "updated_at": now,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def test_create_agent_success():
    db = MagicMock()
    db.query.return_value = _q(None)
    org_id = uuid4()
    user_id = uuid4()
    # Legacy require_approval must normalize to ask before persistence.
    payload = AgentCreate(
        name="Triage Bot", instructions="Be concise", approval_level="require_approval"
    )
    assert payload.approval_level == "ask"

    def refresh(row):
        row.id = uuid4()
        row.created_at = datetime.now(timezone.utc)
        row.updated_at = row.created_at
        row.organization_id = org_id
        row.created_by = user_id
        row.title = None
        row.description = None
        row.is_active = True
        row.model_choice = payload.model_choice
        row.model_fallback = []
        row.approval_level = payload.approval_level
        row.instructions = payload.instructions
        row.soul = ""
        row.reply_style = "default"
        row.visibility = "everyone"
        row.browser_enabled = False
        row.memory_enabled = True
        row.voice_enabled = False
        row.knowledge_base_id = None
        row.access_config = {}
        row.name = payload.name

    db.refresh.side_effect = refresh
    result = AgentService.create(db, org_id, user_id, payload)
    assert result.name == "Triage Bot"
    assert result.approval_level == "ask"
    assert db.add.call_count == 2  # agent + creation revision
    db.commit.assert_called_once()


def test_to_response_normalizes_legacy_approval_level():
    row = _agent(approval_level="require_approval")
    response = AgentService._to_response(row)
    assert response.approval_level == "ask"


def test_get_agent_not_found():
    db = MagicMock()
    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        AgentService.get(db, uuid4(), uuid4())


def test_update_conflict(monkeypatch):
    row = _agent()
    db = MagicMock()
    db.query.return_value = _q(row)
    db.commit.side_effect = __import__("sqlalchemy").exc.IntegrityError("stmt", {}, None)
    with pytest.raises(ConflictError):
        AgentService.update(
            db, row.organization_id, row.id, AgentUpdate(name="Other")
        )
