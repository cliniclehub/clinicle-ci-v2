from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.agents.schema import AgentCreate, AgentUpdate
from app.v1.agents.services import AgentService
from app.v1.auth.permissions import ORG_AGENTS_READ, ORG_AGENTS_WRITE

router = APIRouter(prefix="/agents", tags=["Agents"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


@router.post("/")
async def create_agent(
    payload: AgentCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    data = AgentService.create(db, _require_org_id(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/")
async def list_agents(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    rows = AgentService.list(db, _require_org_id(current_user))
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows],
        message=SuccessMessages.LISTED,
    )


@router.get("/{agent_id}")
async def get_agent(
    agent_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    data = AgentService.get(db, _require_org_id(current_user), agent_id)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED
    )


@router.patch("/{agent_id}")
async def update_agent(
    agent_id: UUID,
    payload: AgentUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    data = AgentService.update(
        db, _require_org_id(current_user), agent_id, payload, user_id=current_user.id
    )
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED
    )


#********************************************************************************
# Bot Settings: overview preview, history, usage
#********************************************************************************
@router.get("/{agent_id}/prompt-preview")
async def prompt_preview(agent_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AGENTS_READ)
    data = AgentService.prompt_preview(db, _require_org_id(current_user), agent_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.get("/{agent_id}/revisions")
async def list_revisions(
    agent_id: UUID,
    limit: int = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    rows = AgentService.list_revisions(db, _require_org_id(current_user), agent_id, limit)
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.post("/{agent_id}/revisions/{revision_id}/restore")
async def restore_revision(
    agent_id: UUID,
    revision_id: int,
    target: str = Query("before"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    data = AgentService.restore_revision(
        db, _require_org_id(current_user), agent_id, revision_id, current_user.id, target
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.get("/{agent_id}/usage")
async def agent_usage(
    agent_id: UUID,
    window_days: int = Query(30, alias="windowDays", ge=1, le=365),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    data = AgentService.usage(db, _require_org_id(current_user), agent_id, window_days)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.delete("/{agent_id}")
async def delete_agent(
    agent_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    AgentService.delete(db, _require_org_id(current_user), agent_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.get("/{agent_id}/prompt-preview")
async def prompt_preview(
    agent_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    data = AgentService.prompt_preview(db, _require_org_id(current_user), agent_id)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED
    )


@router.get("/{agent_id}/usage")
async def agent_usage(
    agent_id: UUID,
    window_days: int = Query(30, ge=1, le=365),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    data = AgentService.usage(db, _require_org_id(current_user), agent_id, window_days=window_days)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED
    )


@router.get("/{agent_id}/revisions")
async def list_revisions(
    agent_id: UUID,
    limit: int = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_READ)
    rows = AgentService.list_revisions(db, _require_org_id(current_user), agent_id, limit=limit)
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows],
        message=SuccessMessages.LISTED,
    )


@router.post("/{agent_id}/revisions/{revision_id}/restore")
async def restore_revision(
    agent_id: UUID,
    revision_id: int,
    target: Optional[str] = Query("before"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    data = AgentService.restore_revision(
        db,
        _require_org_id(current_user),
        agent_id,
        revision_id,
        current_user.id,
        target=target or "before",
    )
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED
    )
