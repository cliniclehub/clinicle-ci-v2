from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.published_apps.schema import PublishedAppCreate
from app.v1.published_apps.services import PublishedAppsService

router = APIRouter(prefix="/published-apps", tags=["Published Apps"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.get("/")
async def list_apps(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = PublishedAppsService.list(db, _org(current_user))
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.LISTED)


@router.post("/")
async def create_app(
    payload: PublishedAppCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = PublishedAppsService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.post("/delete")
async def delete_app(
    payload: dict,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    app_id = payload.get("id")
    if not app_id:
        raise NotFoundError("Delete takes id, the published app to delete.")
    PublishedAppsService.delete(db, _org(current_user), UUID(str(app_id)))
    return success_response(data={"ok": True}, message=SuccessMessages.DELETED)


@router.get("/framing")
async def framing(
    url: str = Query(...),
    origin: str = Query(...),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = PublishedAppsService.framing(db, _org(current_user), url, origin)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)
