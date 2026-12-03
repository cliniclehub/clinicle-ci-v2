from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.intelligence_files.schema import IntelligenceFileCreate
from app.v1.intelligence_files.services import IntelligenceFilesService

router = APIRouter(prefix="/intelligence-files", tags=["Intelligence Files"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.get("/")
async def browse_files(
    path: str = Query("/", alias="path"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = IntelligenceFilesService.browse(db, _org(current_user), path)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.LISTED)


@router.post("/")
async def create_file(
    payload: IntelligenceFileCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = IntelligenceFilesService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.delete("/{file_id}")
async def delete_file(
    file_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    IntelligenceFilesService.delete(db, _org(current_user), file_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
