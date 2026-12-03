from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ
from app.v1.orchestrator.services import OrchestratorService
from app.v1.users.model import User

router = APIRouter(prefix="/orchestrator", tags=["Orchestrator"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


def _user(db: Session, current_user: UserTokenInfo) -> User:
    row = (
        db.query(User)
        .filter(User.id == current_user.id, User.organization_id == current_user.organization_id)
        .first()
    )
    if not row:
        raise NotFoundError("User not found")
    return row


@router.get("/me")
async def my_orchestrator(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = OrchestratorService.my_orchestrator(db, _org(current_user), _user(db, current_user))
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.get("/roster")
async def person_roster(
    person: Optional[str] = Query(None, description="Person email to preview"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = OrchestratorService.person_roster(
        db, _org(current_user), _user(db, current_user), email=person
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)
