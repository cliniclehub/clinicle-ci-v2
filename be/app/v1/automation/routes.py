from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_AUTOMATION_READ, ORG_AUTOMATION_WRITE
from app.v1.automation.schema import AutomationScheduleCreate, AutomationScheduleUpdate
from app.v1.automation.services import AutomationService

router = APIRouter(prefix="/automation", tags=["Automation"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.post("/schedules/")
async def create_schedule(payload: AutomationScheduleCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_WRITE)
    data = AutomationService.create(db, _require_org_id(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.get("/schedules/")
async def list_schedules(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_READ)
    rows = AutomationService.list(db, _require_org_id(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.get("/schedules/{schedule_id}")
async def get_schedule(schedule_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_READ)
    data = AutomationService.get(db, _require_org_id(current_user), schedule_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)


@router.patch("/schedules/{schedule_id}")
async def update_schedule(schedule_id: UUID, payload: AutomationScheduleUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_WRITE)
    data = AutomationService.update(db, _require_org_id(current_user), schedule_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.delete("/schedules/{schedule_id}")
async def delete_schedule(schedule_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_WRITE)
    AutomationService.delete(db, _require_org_id(current_user), schedule_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.get("/schedules/{schedule_id}/runs")
async def list_runs(schedule_id: UUID, limit: Optional[int] = Query(50, ge=1, le=200), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AUTOMATION_READ)
    rows = AutomationService.list_runs(db, _require_org_id(current_user), schedule_id, limit=limit or 50)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.post("/schedules/{schedule_id}/run")
async def run_schedule_now(
    schedule_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AUTOMATION_WRITE)
    data = AutomationService.run_now(db, _require_org_id(current_user), schedule_id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.OPERATION_COMPLETED)
