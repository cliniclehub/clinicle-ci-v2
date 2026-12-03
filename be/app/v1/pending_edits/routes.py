from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.pending_edits.schema import PendingEditCreate, PendingEditUpdate
from app.v1.pending_edits.services import PendingEditService

router = APIRouter(prefix="/pending-edits", tags=["Pending Edits"])
def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.post("/")
async def create_edit(payload: PendingEditCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = PendingEditService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)

@router.get("/")
async def list_edits(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = PendingEditService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)

@router.patch("/{edit_id}")
async def update_edit(edit_id: UUID, payload: PendingEditUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = PendingEditService.update(db, _org(current_user), edit_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.post("/{edit_id}/apply")
async def apply_edit(
    edit_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = PendingEditService.apply(db, _org(current_user), edit_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.OPERATION_COMPLETED)


@router.delete("/{edit_id}")
async def delete_edit(edit_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    PendingEditService.delete(db, _org(current_user), edit_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
