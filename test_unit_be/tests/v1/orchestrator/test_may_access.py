"""Orchestrator audience membership checks."""

from app.v1.orchestrator.services import OrchestratorService


def test_may_access_everyone_team_person():
    assert OrchestratorService._may_access(True, [], [], set(), "a@b.com")
    assert OrchestratorService._may_access(False, ["t1"], [], {"t1"}, "a@b.com")
    assert OrchestratorService._may_access(False, [], ["a@b.com"], set(), "a@b.com")
    assert not OrchestratorService._may_access(False, ["t1"], [], {"t2"}, "a@b.com")
