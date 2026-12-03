from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.intelligence_settings.schema import IntelligenceSettingsUpdate, SettingsImportPayload
from app.v1.intelligence_settings.services import IntelligenceSettingsService

router = APIRouter(prefix="/intelligence-settings", tags=["Intelligence Settings"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.get("/")
async def get_settings(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = IntelligenceSettingsService.get(db, _org(current_user))
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.patch("/")
async def update_settings(payload: IntelligenceSettingsUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = IntelligenceSettingsService.update(db, _org(current_user), payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.get("/catalog")
async def get_catalog(current_user: UserTokenInfo = Depends(get_current_user)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = IntelligenceSettingsService.catalog()
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.get("/usage-summary")
async def get_usage_summary(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = IntelligenceSettingsService.usage_summary(db, _org(current_user))
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.get("/export")
async def export_settings(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = IntelligenceSettingsService.export_settings(db, _org(current_user))
    return success_response(data=data, message=SuccessMessages.RETRIEVED)


@router.post("/import")
async def import_settings(payload: SettingsImportPayload, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = IntelligenceSettingsService.update(db, _org(current_user), payload.settings)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.post("/usage-hooks/deliver")
def deliver_usage_webhook(
    dry_run: bool = Query(False, alias="dryRun"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Deliver (or dry-run) the usage summary to the configured usage webhook."""
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = IntelligenceSettingsService.deliver_usage_webhook(db, _org(current_user), dry_run=dry_run)
    return success_response(data=data, message=SuccessMessages.OPERATION_COMPLETED)
