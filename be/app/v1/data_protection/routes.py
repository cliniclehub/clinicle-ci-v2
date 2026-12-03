from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_DATA_PROTECTION_READ, ORG_DATA_PROTECTION_WRITE
from app.v1.data_protection.schema import DataProtectionPolicyUpdate, DeidentifyPreviewRequest
from app.v1.data_protection.services import DataProtectionService

router = APIRouter(prefix="/data-protection", tags=["Data Protection"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.get("/policy")
async def get_policy(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_DATA_PROTECTION_READ)
    org_id = _require_org_id(current_user)
    data = DataProtectionService.get_or_create_policy(db, org_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)


@router.patch("/policy")
async def update_policy(
    payload: DataProtectionPolicyUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_DATA_PROTECTION_WRITE)
    org_id = _require_org_id(current_user)
    data = DataProtectionService.update_policy(db, org_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.get("/audit")
async def list_audit(
    limit: Optional[int] = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_DATA_PROTECTION_READ)
    org_id = _require_org_id(current_user)
    rows = DataProtectionService.list_audit_events(db, org_id, limit=limit or 50)
    return success_response(
        data=[row.model_dump(by_alias=True) for row in rows],
        message=SuccessMessages.LISTED,
    )


@router.post("/preview")
async def preview_deidentify(
    payload: DeidentifyPreviewRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_DATA_PROTECTION_WRITE)
    org_id = _require_org_id(current_user)
    data = DataProtectionService.preview(
        db,
        org_id,
        text=payload.text,
        purpose=payload.purpose,
        actor_user_id=current_user.id,
    )
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)
