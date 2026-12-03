"""Meeting join stub behavior (mocked DB row)."""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from app.v1.meetings.schema import MeetingJoinRequest
from app.v1.meetings.services import MeetingService


def test_join_live_falls_back_to_stub():
    org_id = uuid4()
    meeting_id = uuid4()
    now = datetime.now(timezone.utc)
    row = SimpleNamespace(
        id=meeting_id,
        organization_id=org_id,
        title="Standup",
        notes=None,
        scheduled_at=None,
        status="scheduled",
        platform="meet",
        meeting_url="https://meet.example/abc",
        agent_id=None,
        structured_notes={},
        live_cards=[],
        transcript_text=None,
        join_mode="stub",
        join_error=None,
        created_by=None,
        created_at=now,
        updated_at=now,
    )
    db = MagicMock()
    MeetingService._get = staticmethod(lambda *_args, **_kwargs: row)

    result = MeetingService.join(db, org_id, meeting_id, MeetingJoinRequest(mode="live"))
    assert result.status == "in_progress"
    assert result.join_mode == "stub"
    assert result.join_error
    assert any(card.get("kind") == "join" for card in result.live_cards)
    db.commit.assert_called()
