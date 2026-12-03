"""ToolApprovalService: list filters, approve/deny, conflict handling, digest sync."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.intelligence_runtime.turn_engine import TurnResult
from app.v1.conversations.model import Conversation, ConversationMessage
from app.v1.tool_approvals.model import ToolApproval
from app.v1.tool_approvals.services import ToolApprovalService


def _approval(**overrides):
    now = datetime.now(timezone.utc)
    data = {
        "id": uuid4(),
        "organization_id": uuid4(),
        "agent_id": uuid4(),
        "conversation_id": uuid4(),
        "requested_by": uuid4(),
        "tool_name": "memory_write",
        "tool_args": {"title": "t", "content": "c"},
        "risk": "write",
        "status": "pending",
        "turn_state": {},
        "result": None,
        "decision_note": None,
        "decided_by": None,
        "decided_at": None,
        "created_at": now,
        "updated_at": now,
    }
    data.update(overrides)
    return ToolApproval(**data)


def _db(approval, *, messages=None, conversation=None):
    db = MagicMock()

    def query(model):
        q = MagicMock()
        q.filter.return_value = q
        q.with_for_update.return_value = q
        q.order_by.return_value = q
        q.limit.return_value = q
        if model is ToolApproval:
            q.first.return_value = approval
            q.all.return_value = [approval] if approval else []
        elif model is ConversationMessage:
            q.all.return_value = messages or []
        elif model is Conversation:
            q.first.return_value = conversation
        return q

    db.query.side_effect = query
    return db


def _turn(**overrides):
    data = dict(
        assistant_text="done",
        citations=[],
        approval_required=False,
        tool_calls=[{"id": "m1", "name": "memory_write", "status": "ok"}],
        provider="scripted",
        stubbed=False,
    )
    data.update(overrides)
    return TurnResult(**data)


def test_list_rejects_unknown_status():
    with pytest.raises(BadRequestError):
        ToolApprovalService.list(MagicMock(), uuid4(), status="bogus")


def test_list_returns_responses():
    approval = _approval()
    rows = ToolApprovalService.list(_db(approval), approval.organization_id, status="pending")
    assert rows[0].tool_name == "memory_write" and rows[0].status == "pending"


def test_get_not_found():
    with pytest.raises(NotFoundError):
        ToolApprovalService.get(_db(None), uuid4(), uuid4())


def test_approve_resumes_turn_persists_reply_and_syncs_digest():
    approval = _approval()
    earlier = ConversationMessage(
        id=1,
        conversation_id=approval.conversation_id,
        organization_id=approval.organization_id,
        role="assistant",
        content="Waiting for approval",
        citations=[],
        tool_calls=[
            {"id": "m1", "name": "memory_write", "status": "pending_approval", "approvalId": str(approval.id)},
            {"id": "x", "name": "echo", "status": "ok"},
        ],
    )
    conversation = SimpleNamespace(status="active")
    db = _db(approval, messages=[earlier], conversation=conversation)
    user_id = uuid4()
    with patch(
        "app.v1.tool_approvals.services.TurnEngine.resume", return_value=_turn()
    ) as resume, patch("app.v1.tool_approvals.services.InsightsService.record_trace") as trace:
        result = ToolApprovalService.decide(
            db, approval.organization_id, approval.id, user_id, approved=True, note="ok"
        )

    assert resume.call_args.kwargs["approved"] is True
    assert resume.call_args.kwargs["acting_user_id"] == user_id
    assert approval.status == "approved"
    assert approval.decided_by == user_id and approval.decision_note == "ok"
    assert approval.decided_at is not None
    assert result.assistant_text == "done"
    assert result.approval.status == "approved"
    assert earlier.tool_calls[0]["status"] == "ok"
    assert earlier.tool_calls[1]["status"] == "ok"
    saved = [c.args[0] for c in db.add.call_args_list if isinstance(c.args[0], ConversationMessage)]
    assert len(saved) == 1 and saved[0].role == "assistant" and saved[0].content == "done"
    db.commit.assert_called_once()
    trace.assert_called_once()


def test_deny_marks_digest_denied():
    approval = _approval()
    earlier = ConversationMessage(
        id=1,
        conversation_id=approval.conversation_id,
        organization_id=approval.organization_id,
        role="assistant",
        content="Waiting",
        citations=[],
        tool_calls=[{"id": "m1", "status": "pending_approval", "approvalId": str(approval.id)}],
    )
    db = _db(approval, messages=[earlier], conversation=SimpleNamespace(status="active"))
    with patch("app.v1.tool_approvals.services.TurnEngine.resume", return_value=_turn()) as resume, patch(
        "app.v1.tool_approvals.services.InsightsService.record_trace"
    ):
        ToolApprovalService.decide(
            db, approval.organization_id, approval.id, uuid4(), approved=False
        )
    assert resume.call_args.kwargs["approved"] is False
    assert approval.status == "denied"
    assert earlier.tool_calls[0]["status"] == "denied"


def test_decide_twice_conflicts():
    approval = _approval(status="approved")
    with pytest.raises(ConflictError):
        ToolApprovalService.decide(
            _db(approval), approval.organization_id, approval.id, uuid4(), approved=True
        )


def test_decide_without_conversation_skips_message_persistence():
    approval = _approval(conversation_id=None)
    db = _db(approval)
    with patch(
        "app.v1.tool_approvals.services.TurnEngine.resume",
        return_value=_turn(approval_required=True, approval_ids=["next"]),
    ), patch("app.v1.tool_approvals.services.InsightsService.record_trace"):
        result = ToolApprovalService.decide(
            db, approval.organization_id, approval.id, uuid4(), approved=True
        )
    assert result.approval_required is True and result.pending_approval_ids == ["next"]
    assert not [c for c in db.add.call_args_list if isinstance(c.args[0], ConversationMessage)]


def test_decide_unknown_approval_404():
    with pytest.raises(NotFoundError):
        ToolApprovalService.decide(_db(None), uuid4(), uuid4(), uuid4(), approved=True)
