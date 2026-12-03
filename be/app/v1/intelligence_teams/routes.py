from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.intelligence_teams.schema import TeamCreate, TeamMemberCreate, TeamUpdate
from app.v1.intelligence_teams.services import TeamService

router = APIRouter(prefix="/intelligence-teams", tags=["Intelligence Teams"])

def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.post("/")
async def create_team(payload: TeamCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)

@router.get("/")
async def list_teams(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = TeamService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)

@router.patch("/{team_id}")
async def update_team(team_id: UUID, payload: TeamUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.update(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)

@router.delete("/{team_id}")
async def delete_team(team_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    TeamService.delete(db, _org(current_user), team_id)
    return success_response(data=None, message=SuccessMessages.DELETED)

@router.get("/{team_id}/members")
async def list_members(team_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = TeamService.list_members(db, _org(current_user), team_id)
    return success_response(data=[r.model_dump(by_alias=True) for r in rows], message=SuccessMessages.LISTED)

@router.post("/{team_id}/members")
async def add_member(team_id: UUID, payload: TeamMemberCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.add_member(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)
