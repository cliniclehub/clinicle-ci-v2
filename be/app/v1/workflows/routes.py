from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_WORKFLOWS_READ, ORG_WORKFLOWS_WRITE
from app.v1.workflows.schema import WorkflowCreate, WorkflowUpdate
from app.v1.workflows.services import WorkflowService

router = APIRouter(prefix="/workflows", tags=["Workflows"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.post("/")
async def create_workflow(payload: WorkflowCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_WRITE)
    data = WorkflowService.create(db, _require_org_id(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.get("/")
async def list_workflows(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_READ)
    rows = WorkflowService.list(db, _require_org_id(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.get("/{workflow_id}")
async def get_workflow(workflow_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_READ)
    data = WorkflowService.get(db, _require_org_id(current_user), workflow_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)


@router.patch("/{workflow_id}")
async def update_workflow(workflow_id: UUID, payload: WorkflowUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_WRITE)
    data = WorkflowService.update(db, _require_org_id(current_user), workflow_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.delete("/{workflow_id}")
async def delete_workflow(workflow_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_WRITE)
    WorkflowService.delete(db, _require_org_id(current_user), workflow_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/{workflow_id}/runs")
async def run_workflow(workflow_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_WRITE)
    data = WorkflowService.run(db, _require_org_id(current_user), workflow_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.get("/{workflow_id}/runs")
async def list_runs(workflow_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_WORKFLOWS_READ)
    rows = WorkflowService.list_runs(db, _require_org_id(current_user), workflow_id)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)
