from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INSIGHTS_READ, ORG_INSIGHTS_WRITE
from app.v1.intelligence_insights.schema import AlertRuleCreate, AlertRuleUpdate, UsageEventCreate
from app.v1.intelligence_insights.services import InsightsService

router = APIRouter(prefix="/insights", tags=["Intelligence Insights"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.get("/analytics")
async def get_analytics(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    data = InsightsService.analytics_summary(db, _require_org_id(current_user))
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)


@router.get("/usage")
async def list_usage(limit: Optional[int] = Query(50, ge=1, le=200), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    rows = InsightsService.list_usage(db, _require_org_id(current_user), limit=limit or 50)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.get("/usage/grouped")
async def usage_grouped(
    group_by: str = Query("event_type", alias="groupBy"),
    limit: Optional[int] = Query(50, ge=1, le=100),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    data = InsightsService.usage_grouped(
        db, _require_org_id(current_user), group_by=group_by, limit=limit or 50
    )
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.LISTED)


@router.post("/usage")
async def create_usage(payload: UsageEventCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_WRITE)
    data = InsightsService.record_usage(db, _require_org_id(current_user), payload, actor_user_id=current_user.id)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.get("/alerts")
async def list_alerts(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    rows = InsightsService.list_alerts(db, _require_org_id(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.post("/alerts")
async def create_alert(payload: AlertRuleCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_WRITE)
    data = InsightsService.create_alert(db, _require_org_id(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)


@router.patch("/alerts/{alert_id}")
async def update_alert(alert_id: UUID, payload: AlertRuleUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_WRITE)
    data = InsightsService.update_alert(db, _require_org_id(current_user), alert_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


@router.delete("/alerts/{alert_id}")
async def delete_alert(alert_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_WRITE)
    InsightsService.delete_alert(db, _require_org_id(current_user), alert_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/alerts/evaluate")
async def evaluate_alerts(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INSIGHTS_WRITE)
    summary = InsightsService.evaluate_alerts(db, organization_id=_require_org_id(current_user))
    return success_response(data=summary, message=SuccessMessages.OPERATION_COMPLETED)


@router.get("/alert-firings")
async def list_alert_firings(
    limit: Optional[int] = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    rows = InsightsService.list_firings(db, _require_org_id(current_user), limit=limit or 50)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)


@router.get("/traces")
async def list_traces(limit: Optional[int] = Query(50, ge=1, le=200), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INSIGHTS_READ)
    rows = InsightsService.list_traces(db, _require_org_id(current_user), limit=limit or 50)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)
