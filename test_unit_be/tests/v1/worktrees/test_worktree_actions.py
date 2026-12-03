"""Hosted worktree action validation."""

import pytest
from pydantic import ValidationError

from app.v1.worktrees.schema import WorktreeActionRequest


def test_allowed_actions():
    assert WorktreeActionRequest(action="checkpoint").action == "checkpoint"
    assert WorktreeActionRequest(action="archive").action == "archive"


def test_rejects_git_harness_actions():
    with pytest.raises(ValidationError):
        WorktreeActionRequest(action="git_pull")
