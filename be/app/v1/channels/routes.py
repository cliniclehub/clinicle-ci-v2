from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_CONVERSATIONS_READ, ORG_CONVERSATIONS_WRITE
from app.v1.channels.schema import ChannelDeliverRequest, ChannelHookCreate, ChannelHookUpdate
from app.v1.channels.services import ChannelService

router = APIRouter(prefix="/channels", tags=["Channels"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.get("/hooks")
async def list_hooks(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    rows = ChannelService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.post("/hooks")
async def create_hook(
    payload: ChannelHookCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ChannelService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/hooks/{hook_id}")
async def get_hook(hook_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    data = ChannelService.get(db, _org(current_user), hook_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.patch("/hooks/{hook_id}")
async def update_hook(
    hook_id: UUID,
    payload: ChannelHookUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ChannelService.update(db, _org(current_user), hook_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.delete("/hooks/{hook_id}")
async def delete_hook(hook_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    ChannelService.delete(db, _org(current_user), hook_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/hooks/{hook_id}/deliver")
async def deliver(
    hook_id: UUID,
    payload: ChannelDeliverRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ChannelService.deliver(db, _org(current_user), current_user.id, hook_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.OPERATION_COMPLETED)


@router.get("/deliveries")
async def list_deliveries(
    hook_id: Optional[UUID] = Query(None),
    limit: int = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    rows = ChannelService.list_deliveries(db, _org(current_user), hook_id=hook_id, limit=limit)
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)
