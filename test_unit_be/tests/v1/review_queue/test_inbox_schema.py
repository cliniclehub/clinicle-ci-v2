"""Review inbox response shaping."""

from datetime import datetime, timezone
from uuid import uuid4

from app.v1.review_queue.schema import ReviewInboxItem, ReviewInboxResponse


def test_inbox_response_counts():
    now = datetime.now(timezone.utc)
    items = [
        ReviewInboxItem(
            kind="review_queue",
            id=uuid4(),
            title="A",
            status="pending",
            created_at=now,
        ),
        ReviewInboxItem(
            kind="tool_approval",
            id=uuid4(),
            title="B",
            status="approved",
            created_at=now,
        ),
    ]
    resp = ReviewInboxResponse(pending_count=1, items=items)
    assert resp.pending_count == 1
    assert len(resp.items) == 2
