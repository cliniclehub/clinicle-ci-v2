"""DataProtectionService policy wrap writes content-free audit rows."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from app.v1.data_protection.model import DataProtectionAuditEvent
from app.v1.data_protection.services import DataProtectionService


def test_protect_text_redacts_and_audit_has_no_content():
    db = MagicMock()
    org_id = uuid4()
    actor_id = uuid4()
    resource_id = uuid4()
    policy = SimpleNamespace(
        knowledge_base_allowance="local-only",
        conversations_allowance="local-only",
        deidentify_enabled=True,
    )
    db.query.return_value.filter.return_value.first.return_value = policy

    raw = "Email nurse@clinic.example about patient 9876543210"
    result = DataProtectionService.protect_text(
        db,
        org_id,
        text=raw,
        purpose="knowledge-base",
        actor_user_id=actor_id,
        resource_type="knowledge_base",
        resource_id=resource_id,
        commit=False,
    )

    assert "[EMAIL]" in result.text
    assert "nurse@clinic.example" not in result.text
    assert result.decision == "allow-local"
    assert result.redaction_count >= 1

    event = db.add.call_args.args[0]
    assert isinstance(event, DataProtectionAuditEvent)
    stored = {
        "purpose": event.purpose,
        "decision": event.decision,
        "redaction_count": event.redaction_count,
        "resource_type": event.resource_type,
        "resource_id": event.resource_id,
        "organization_id": event.organization_id,
        "actor_user_id": event.actor_user_id,
    }
    assert stored["purpose"] == "knowledge-base"
    assert stored["redaction_count"] == result.redaction_count
    assert stored["resource_id"] == resource_id
    assert raw not in repr(stored)
    assert "nurse@clinic.example" not in repr(stored)
    db.commit.assert_not_called()
    db.flush.assert_called()
