from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.worktrees.schema import WorktreeActionRequest, WorktreeCreate, WorktreeUpdate
from app.v1.worktrees.services import WorktreeService

router = APIRouter(prefix="/worktrees", tags=["Worktrees"])
def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.post("/")
async def create_worktree(payload: WorktreeCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = WorktreeService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)

@router.get("/")
async def list_worktrees(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = WorktreeService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)

@router.patch("/{worktree_id}")
async def update_worktree(worktree_id: UUID, payload: WorktreeUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = WorktreeService.update(db, _org(current_user), worktree_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.post("/{worktree_id}/actions")
async def worktree_action(
    worktree_id: UUID,
    payload: WorktreeActionRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = WorktreeService.run_action(db, _org(current_user), worktree_id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )

@router.delete("/{worktree_id}")
async def delete_worktree(worktree_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    WorktreeService.delete(db, _org(current_user), worktree_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
