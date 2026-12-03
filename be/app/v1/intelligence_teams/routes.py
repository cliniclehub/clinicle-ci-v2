from uuid import UUID

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.intelligence_teams.schema import (
    TeamAgentCreate,
    TeamAgentUpdate,
    TeamCreate,
    TeamExportRequest,
    TeamImportRequest,
    TeamInstructionsUpdate,
    TeamMapComposeRequest,
    TeamMemberCreate,
    TeamUpdate,
)
from app.v1.intelligence_teams.services import TeamService

router = APIRouter(prefix="/intelligence-teams", tags=["Intelligence Teams"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.post("/")
async def create_team(
    payload: TeamCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/")
async def list_teams(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = TeamService.list(db, _org(current_user))
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows],
        message=SuccessMessages.LISTED,
    )


@router.get("/map")
async def get_team_map(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = TeamService.get_map(db, _org(current_user))
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.post("/export")
async def export_teams(
    payload: TeamExportRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = TeamService.export_package(db, _org(current_user), payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.post("/import")
async def import_teams(
    payload: TeamImportRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.import_package(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.post("/map/compose")
async def compose_team_map(
    payload: TeamMapComposeRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.compose(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.patch("/{team_id}")
async def update_team(
    team_id: UUID,
    payload: TeamUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.update(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.delete("/{team_id}")
async def delete_team(
    team_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    TeamService.delete(db, _org(current_user), team_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.get("/{team_id}/members")
async def list_members(
    team_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = TeamService.list_members(db, _org(current_user), team_id)
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows],
        message=SuccessMessages.LISTED,
    )


@router.post("/{team_id}/members")
async def add_member(
    team_id: UUID,
    payload: TeamMemberCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.add_member(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.delete("/{team_id}/members/{member_id}")
async def remove_member(
    team_id: UUID,
    member_id: int,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    TeamService.remove_member(db, _org(current_user), team_id, member_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/{team_id}/agents")
async def assign_agent(
    team_id: UUID,
    payload: TeamAgentCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.assign_agent(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.patch("/{team_id}/agents/{agent_id}")
async def update_agent(
    team_id: UUID,
    agent_id: UUID,
    payload: TeamAgentUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.update_agent(db, _org(current_user), team_id, agent_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.delete("/{team_id}/agents/{agent_id}")
async def remove_agent(
    team_id: UUID,
    agent_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    TeamService.remove_agent(db, _org(current_user), team_id, agent_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.get("/{team_id}/instructions")
async def get_instructions(
    team_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = TeamService.get_instructions(db, _org(current_user), team_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.put("/{team_id}/instructions")
async def put_instructions(
    team_id: UUID,
    payload: TeamInstructionsUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = TeamService.put_instructions(db, _org(current_user), team_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)
