from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.memory.schema import (
    MemoryCreate,
    MemoryJournalCreate,
    MemoryUpdate,
    MemoryUpkeepRequest,
)
from app.v1.memory.services import MemoryService

router = APIRouter(prefix="/memory", tags=["Memory"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


@router.post("/")
async def create_memory(
    payload: MemoryCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MemoryService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/")
async def list_memory(
    agent_id: Optional[UUID] = Query(None, alias="agentId"),
    kind: Optional[str] = Query(None),
    topic: Optional[str] = Query(None),
    q: Optional[str] = Query(None, max_length=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = MemoryService.list(db, _org(current_user), agent_id=agent_id, kind=kind, topic=topic, query=q)
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED
    )


@router.get("/topics")
async def list_topics(
    agent_id: Optional[UUID] = Query(None, alias="agentId"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = MemoryService.topics(db, _org(current_user), agent_id)
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED
    )


@router.post("/journal")
async def append_journal(
    payload: MemoryJournalCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MemoryService.append_journal(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.post("/upkeep")
async def run_upkeep(
    payload: MemoryUpkeepRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    report = MemoryService.upkeep(db, _org(current_user), payload)
    return success_response(
        data=report.model_dump(by_alias=True, mode="json"), message=SuccessMessages.OPERATION_COMPLETED
    )


@router.get("/tree")
async def memory_tree(
    agent_id: Optional[UUID] = Query(None, alias="agentId"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = MemoryService.tree(db, _org(current_user), agent_id=agent_id)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED
    )


@router.get("/{entry_id}")
async def get_memory(
    entry_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = MemoryService.get(db, _org(current_user), entry_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.RETRIEVED)


@router.patch("/{entry_id}")
async def update_memory(
    entry_id: UUID,
    payload: MemoryUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MemoryService.update(
        db, _org(current_user), entry_id, payload, revised_by=current_user.id
    )
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.get("/{entry_id}/revisions")
async def list_revisions(
    entry_id: UUID,
    limit: Optional[int] = Query(50, ge=1, le=200),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = MemoryService.list_revisions(db, _org(current_user), entry_id, limit=limit or 50)
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED
    )


@router.post("/{entry_id}/revisions/{revision_id}/revert")
async def revert_memory(
    entry_id: UUID,
    revision_id: int,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = MemoryService.revert(
        db, _org(current_user), entry_id, revision_id, revised_by=current_user.id
    )
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.OPERATION_COMPLETED
    )


@router.delete("/{entry_id}")
async def delete_memory(
    entry_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    MemoryService.delete(db, _org(current_user), entry_id)
    return success_response(data=None, message=SuccessMessages.DELETED)
