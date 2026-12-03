from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.bot_builder.engine_routes import engine_router
from app.v1.bot_builder.schema import ArtifactCreate, ArtifactUpdate
from app.v1.bot_builder.services import BotBuilderService

router = APIRouter(prefix="/bot-builder", tags=["Bot Builder"])
# Typed engines first: their single-segment paths (/policy, /tools, ...) must win over /{artifact_id}.
router.include_router(engine_router)


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.post("/")
async def create_artifact(payload: ArtifactCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = BotBuilderService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/")
async def list_artifacts(kind: Optional[str] = Query(None), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = BotBuilderService.list(db, _org(current_user), kind)
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.get("/{artifact_id}")
async def get_artifact(artifact_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = BotBuilderService.get(db, _org(current_user), artifact_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.patch("/{artifact_id}")
async def update_artifact(artifact_id: UUID, payload: ArtifactUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = BotBuilderService.update(db, _org(current_user), artifact_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.delete("/{artifact_id}")
async def delete_artifact(artifact_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    BotBuilderService.delete(db, _org(current_user), artifact_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
