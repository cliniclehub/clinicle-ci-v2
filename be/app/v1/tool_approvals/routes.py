from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_CONVERSATIONS_READ, ORG_CONVERSATIONS_WRITE
from app.v1.tool_approvals.schema import ToolApprovalDecision
from app.v1.tool_approvals.services import ToolApprovalService

router = APIRouter(prefix="/tool-approvals", tags=["Tool Approvals"])


def _org(user: UserTokenInfo) -> UUID:
    if not user.organization_id:
        raise NotFoundError("Organization not found in token")
    return user.organization_id


@router.get("/")
async def list_approvals(
    status: Optional[str] = Query(None),
    conversation_id: Optional[UUID] = Query(None),
    limit: int = Query(100, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    rows = ToolApprovalService.list(
        db, _org(current_user), status=status, conversation_id=conversation_id, limit=limit
    )
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED
    )


@router.get("/{approval_id}")
async def get_approval(
    approval_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    data = ToolApprovalService.get(db, _org(current_user), approval_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.post("/{approval_id}/approve")
async def approve(
    approval_id: UUID,
    payload: Optional[ToolApprovalDecision] = None,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ToolApprovalService.decide(
        db,
        _org(current_user),
        approval_id,
        current_user.id,
        approved=True,
        note=payload.note if payload else None,
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.post("/{approval_id}/deny")
async def deny(
    approval_id: UUID,
    payload: Optional[ToolApprovalDecision] = None,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    data = ToolApprovalService.decide(
        db,
        _org(current_user),
        approval_id,
        current_user.id,
        approved=False,
        note=payload.note if payload else None,
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)
