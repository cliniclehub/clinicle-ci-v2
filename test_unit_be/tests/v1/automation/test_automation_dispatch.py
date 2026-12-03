"""Automation action validation and dispatch helpers."""

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.automation.services import AutomationService, KNOWN_ACTION_TYPES


def test_known_action_types_include_runtime_actions():
    assert "record_run" in KNOWN_ACTION_TYPES
    assert "agent_turn" in KNOWN_ACTION_TYPES
    assert "workflow_run" in KNOWN_ACTION_TYPES
    assert "webhook_ping" in KNOWN_ACTION_TYPES


def test_validate_action_requires_agent_id():
    with pytest.raises(BadRequestError):
        AutomationService._validate_action("agent_turn", {})


def test_validate_action_requires_workflow_id():
    with pytest.raises(BadRequestError):
        AutomationService._validate_action("workflow_run", {"prompt": "x"})


def test_validate_action_requires_webhook_url():
    with pytest.raises(BadRequestError):
        AutomationService._validate_action("webhook_ping", {})


def test_validate_record_run_ok():
    AutomationService._validate_action("record_run", {})
