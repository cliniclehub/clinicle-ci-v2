from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_CONVERSATIONS_READ, ORG_CONVERSATIONS_WRITE
from app.v1.conversations.schema import (
    ConversationCreate,
    ConversationMessageCreate,
    ConversationUpdate,
    MessagePinRequest,
)
from app.v1.conversations.services import ConversationService

router = APIRouter(prefix="/conversations", tags=["Conversations"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.post("/")
async def create_conversation(payload: ConversationCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ConversationService.create(db, _require_org_id(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/")
async def list_conversations(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    rows = ConversationService.list(db, _require_org_id(current_user))
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.get("/{conversation_id}")
async def get_conversation(
    conversation_id: UUID,
    after_id: Optional[int] = Query(None, ge=0),
    pinned_only: bool = Query(False),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    data = ConversationService.get_detail(
        db,
        _require_org_id(current_user),
        conversation_id,
        after_id=after_id,
        pinned_only=pinned_only,
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.patch("/{conversation_id}")
async def update_conversation(
    conversation_id: UUID,
    payload: ConversationUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ConversationService.update(db, _require_org_id(current_user), conversation_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.get("/{conversation_id}/search")
async def search_messages(
    conversation_id: UUID,
    q: str = Query(..., min_length=1, max_length=200),
    limit: int = Query(50, ge=1, le=100),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    data = ConversationService.search_messages(
        db, _require_org_id(current_user), conversation_id, q, limit=limit
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.LISTED)


@router.post("/{conversation_id}/messages/{message_id}/pin")
async def pin_message(
    conversation_id: UUID,
    message_id: int,
    payload: MessagePinRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ConversationService.set_pin(
        db, _require_org_id(current_user), conversation_id, message_id, payload.pinned
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.post("/{conversation_id}/messages")
async def post_message(
    conversation_id: UUID,
    payload: ConversationMessageCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ConversationService.post_message(
        db, _require_org_id(current_user), current_user.id, conversation_id, payload
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.post("/{conversation_id}/messages/stream")
async def post_message_stream(
    conversation_id: UUID,
    payload: ConversationMessageCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """SSE variant of post_message: streams turn events, persists both messages."""
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    org_id = _require_org_id(current_user)
    ConversationService.ensure_exists(db, org_id, conversation_id)

    def event_stream():
        for event in ConversationService.post_message_stream(
            db, org_id, current_user.id, conversation_id, payload
        ):
            yield event.to_sse()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.delete("/{conversation_id}")
async def delete_conversation(conversation_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    ConversationService.delete(db, _require_org_id(current_user), conversation_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
