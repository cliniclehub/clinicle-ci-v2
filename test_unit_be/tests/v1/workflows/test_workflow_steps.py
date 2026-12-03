"""Workflow step normalization."""

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.workflows.services import WorkflowService


def test_normalize_steps_empty():
    assert WorkflowService._normalize_steps(None) == []
    assert WorkflowService._normalize_steps([]) == []


def test_normalize_steps_accepts_type_and_kind():
    steps = WorkflowService._normalize_steps(
        [
            {"type": "memory_recall", "name": "Recall", "query": "policy"},
            {"kind": "note", "message": "hello"},
        ]
    )
    assert steps[0]["type"] == "memory_recall"
    assert steps[1]["type"] == "note"


def test_normalize_steps_rejects_non_list():
    with pytest.raises(BadRequestError):
        WorkflowService._normalize_steps({"type": "note"})
