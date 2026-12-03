from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.meetings.schema import (
    MeetingCardCreate,
    MeetingCreate,
    MeetingJoinRequest,
    MeetingNotesPayload,
    MeetingTranscribeRequest,
    MeetingUpdate,
)
from app.v1.meetings.services import MeetingService

router = APIRouter(prefix="/meetings", tags=["Meetings"])

def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.post("/")
async def create_meeting(payload: MeetingCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)

@router.get("/")
async def list_meetings(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = MeetingService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)

@router.patch("/{meeting_id}")
async def update_meeting(meeting_id: UUID, payload: MeetingUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.update(db, _org(current_user), meeting_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.post("/{meeting_id}/notes")
async def save_meeting_notes(
    meeting_id: UUID,
    payload: MeetingNotesPayload,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.save_structured_notes(db, _org(current_user), meeting_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.post("/{meeting_id}/join")
async def join_meeting(
    meeting_id: UUID,
    payload: MeetingJoinRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.join(db, _org(current_user), meeting_id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.post("/{meeting_id}/transcribe")
async def transcribe_meeting(
    meeting_id: UUID,
    payload: MeetingTranscribeRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.transcribe(db, _org(current_user), meeting_id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.post("/{meeting_id}/cards")
async def add_meeting_card(
    meeting_id: UUID,
    payload: MeetingCardCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MeetingService.add_card(db, _org(current_user), meeting_id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.CREATED,
    )


@router.delete("/{meeting_id}")
async def delete_meeting(meeting_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    MeetingService.delete(db, _org(current_user), meeting_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
