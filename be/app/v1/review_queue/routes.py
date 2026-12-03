from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.review_queue.schema import ReviewCreate, ReviewUpdate
from app.v1.review_queue.services import ReviewQueueService

router = APIRouter(prefix="/review-queue", tags=["Review Queue"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.post("/")
async def create_item(
    payload: ReviewCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ReviewQueueService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.get("/")
async def list_items(
    current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = ReviewQueueService.list(db, _org(current_user))
    return success_response(
        data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED
    )


@router.get("/inbox")
async def review_inbox(
    status: Optional[str] = Query("pending"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = ReviewQueueService.inbox(db, _org(current_user), status=status)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.LISTED)


@router.post("/sync-approvals")
async def sync_approvals(
    current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    summary = ReviewQueueService.sync_from_approvals(db, _org(current_user))
    return success_response(data=summary, message=SuccessMessages.OPERATION_COMPLETED)


@router.patch("/{item_id}")
async def update_item(
    item_id: UUID,
    payload: ReviewUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ReviewQueueService.update(db, _org(current_user), item_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.delete("/{item_id}")
async def delete_item(
    item_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    ReviewQueueService.delete(db, _org(current_user), item_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
