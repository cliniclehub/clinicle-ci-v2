from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.calendar_calls.schema import CalendarCallCreate, CalendarCallUpdate
from app.v1.calendar_calls.services import CalendarCallService

router = APIRouter(prefix="/calendar-calls", tags=["Calendar Calls"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.get("/")
async def list_calls(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = CalendarCallService.list(db, _org(current_user))
    return success_response(
        data={"calls": [r.model_dump(by_alias=True, mode="json") for r in rows]},
        message=SuccessMessages.LISTED,
    )


@router.post("/")
async def create_call(
    payload: CalendarCallCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CalendarCallService.create(db, _org(current_user), current_user.id, payload)
    return success_response(
        data={"call": data.model_dump(by_alias=True, mode="json")},
        message=SuccessMessages.CREATED,
    )


@router.patch("/{call_id}")
async def update_call(
    call_id: UUID,
    payload: CalendarCallUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CalendarCallService.update(db, _org(current_user), call_id, payload)
    return success_response(
        data={"call": data.model_dump(by_alias=True, mode="json")},
        message=SuccessMessages.UPDATED,
    )


@router.delete("/{call_id}")
async def delete_call(
    call_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    CalendarCallService.delete(db, _org(current_user), call_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/{call_id}/room")
async def join_room(
    call_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CalendarCallService.join_room(db, _org(current_user), current_user.id, call_id)
    return success_response(
        data={"call": data.model_dump(by_alias=True, mode="json")},
        message=SuccessMessages.OPERATION_COMPLETED,
    )
