from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.task_board.schema import TaskCreate, TaskReorderRequest, TaskUpdate
from app.v1.task_board.services import TaskBoardService

router = APIRouter(prefix="/task-board", tags=["Task Board"])
def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.post("/")
async def create_task(payload: TaskCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TaskBoardService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)

@router.get("/")
async def list_tasks(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = TaskBoardService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)

@router.patch("/{task_id}")
async def update_task(task_id: UUID, payload: TaskUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TaskBoardService.update(db, _org(current_user), task_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.post("/reorder")
async def reorder_tasks(
    payload: TaskReorderRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    rows = TaskBoardService.reorder(db, _org(current_user), payload)
    return success_response(
        data=[r.model_dump(by_alias=True) for r in rows],
        message=SuccessMessages.UPDATED,
    )


@router.delete("/{task_id}")
async def delete_task(task_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    TaskBoardService.delete(db, _org(current_user), task_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
