"""Data protection allowance helpers."""

from types import SimpleNamespace
from uuid import uuid4

from app.v1.data_protection.schema import DataProtectionPolicyResponse
from app.v1.data_protection.services import DataProtectionService


def test_allowance_for_speech():
    policy = SimpleNamespace(
        knowledge_base_allowance="any",
        conversations_allowance="approved",
        speech_allowance="local-only",
    )
    assert DataProtectionService._allowance_for(policy, "speech") == "local-only"
    assert DataProtectionService._allowance_for(policy, "knowledge-base") == "any"
    assert DataProtectionService._allowance_for(policy, "conversation") == "approved"


def test_allowance_from_response():
    now = __import__("datetime").datetime.now(__import__("datetime").timezone.utc)
    resp = DataProtectionPolicyResponse(
        id=uuid4(),
        organization_id=uuid4(),
        knowledge_base_allowance="any",
        conversations_allowance="approved",
        speech_allowance="local-only",
        deidentify_enabled=True,
        refuse_unmasked=True,
        approved_instances=["openai"],
        created_at=now,
        updated_at=now,
    )
    assert DataProtectionService._allowance_from_response(resp, "speech") == "local-only"
