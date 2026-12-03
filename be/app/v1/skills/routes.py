from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import (
    ORG_AGENTS_READ,
    ORG_AGENTS_WRITE,
    ORG_INTELLIGENCE_READ,
    ORG_INTELLIGENCE_WRITE,
)
from pydantic import BaseModel, Field

from app.v1.skills.schema import (
    AgentSkillAssign,
    SkillCreate,
    SkillImport,
    SkillImportUrl,
    SkillReview,
    SkillUpdate,
)
from app.v1.skills.services import SkillService


class BuiltinImport(BaseModel):
    slug: str = Field(..., min_length=1, max_length=64)

router = APIRouter(prefix="/skills", tags=["Skills"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


def _ok(data, message=SuccessMessages.RETRIEVED):
    if isinstance(data, list):
        payload = [d.model_dump(by_alias=True, mode="json") if hasattr(d, "model_dump") else d for d in data]
    elif hasattr(data, "model_dump"):
        payload = data.model_dump(by_alias=True, mode="json")
    else:
        payload = data
    return success_response(data=payload, message=message)


#********************************************************************************
# Library
#********************************************************************************
@router.post("/")
async def create_skill(payload: SkillCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(SkillService.create(db, _org(current_user), current_user.id, payload), SuccessMessages.CREATED)


@router.post("/import")
async def import_skill(payload: SkillImport, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(SkillService.import_markdown(db, _org(current_user), current_user.id, payload), SuccessMessages.CREATED)


@router.post("/import-url")
async def import_skill_url(
    payload: SkillImportUrl,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(
        SkillService.import_from_url(db, _org(current_user), current_user.id, payload.url, payload.slug),
        SuccessMessages.CREATED,
    )


@router.get("/builtins")
async def list_builtin_skills(current_user: UserTokenInfo = Depends(get_current_user)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    return success_response(data=SkillService.list_builtins(), message=SuccessMessages.LISTED)


@router.post("/builtins/import")
async def import_builtin_skill(
    payload: BuiltinImport,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(
        SkillService.import_builtin(db, _org(current_user), current_user.id, payload.slug),
        SuccessMessages.CREATED,
    )


@router.get("/")
async def list_skills(
    status: Optional[str] = Query(None),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    return _ok(SkillService.list(db, _org(current_user), status), SuccessMessages.LISTED)


@router.get("/agent/{agent_id}")
async def list_agent_skills(agent_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AGENTS_READ)
    return _ok(SkillService.list_for_agent(db, _org(current_user), agent_id), SuccessMessages.LISTED)


@router.put("/agent/{agent_id}")
async def assign_agent_skill(
    agent_id: UUID,
    payload: AgentSkillAssign,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    return _ok(SkillService.assign(db, _org(current_user), current_user.id, agent_id, payload), SuccessMessages.UPDATED)


@router.delete("/agent/{agent_id}/{skill_id}")
async def unassign_agent_skill(
    agent_id: UUID, skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)
):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    SkillService.unassign(db, _org(current_user), agent_id, skill_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.get("/{skill_id}")
async def get_skill(skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    return _ok(SkillService.get(db, _org(current_user), skill_id))


@router.patch("/{skill_id}")
async def update_skill(skill_id: UUID, payload: SkillUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(SkillService.update(db, _org(current_user), skill_id, payload), SuccessMessages.UPDATED)


@router.delete("/{skill_id}")
async def delete_skill(skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    SkillService.delete(db, _org(current_user), skill_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


#********************************************************************************
# Review flow
#********************************************************************************
@router.get("/{skill_id}/review")
async def review_flags(skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    return _ok(SkillService.review_flags(db, _org(current_user), skill_id))


@router.post("/{skill_id}/submit")
async def submit_skill(skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    return _ok(SkillService.submit(db, _org(current_user), skill_id), SuccessMessages.UPDATED)


@router.post("/{skill_id}/approve")
async def approve_skill(skill_id: UUID, payload: SkillReview, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    return _ok(SkillService.approve(db, _org(current_user), skill_id, current_user.id, payload.note), SuccessMessages.UPDATED)


@router.post("/{skill_id}/reject")
async def reject_skill(skill_id: UUID, payload: SkillReview, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    return _ok(SkillService.reject(db, _org(current_user), skill_id, current_user.id, payload.note), SuccessMessages.UPDATED)


@router.post("/{skill_id}/archive")
async def archive_skill(skill_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_AGENTS_WRITE)
    return _ok(SkillService.archive(db, _org(current_user), skill_id), SuccessMessages.UPDATED)
