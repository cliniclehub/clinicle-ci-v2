from uuid import UUID

from fastapi import APIRouter, Depends
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.computer.schema import (
    SessionActionRequest,
    SessionCreate,
    SessionStartRequest,
    SessionUpdate,
)
from app.v1.computer.services import ComputerSessionService

router = APIRouter(prefix="/computer", tags=["Computer"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


def _dump(model):
    return model.model_dump(by_alias=True, mode="json")


@router.post("/sessions")
async def create_session(payload: SessionCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ComputerSessionService.create(db, _org(current_user), current_user.id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.CREATED)


@router.get("/sessions")
async def list_sessions(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = ComputerSessionService.list(db, _org(current_user))
    return success_response(data=[_dump(r) for r in rows], message=SuccessMessages.LISTED)


@router.get("/sessions/{session_id}")
async def get_session(session_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = ComputerSessionService.get(db, _org(current_user), session_id)
    return success_response(data=_dump(data), message=SuccessMessages.RETRIEVED)


@router.patch("/sessions/{session_id}")
async def update_session(session_id: UUID, payload: SessionUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ComputerSessionService.update(db, _org(current_user), session_id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@router.delete("/sessions/{session_id}")
async def delete_session(session_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    ComputerSessionService.delete(db, _org(current_user), session_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


#********************************************************************************
# Session control (sync handlers: Playwright work runs off the event loop)
#********************************************************************************
@router.post("/sessions/{session_id}/start")
def start_session(session_id: UUID, payload: SessionStartRequest, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ComputerSessionService.start(db, _org(current_user), session_id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.OPERATION_COMPLETED)


@router.post("/sessions/{session_id}/stop")
def stop_session(session_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ComputerSessionService.stop(db, _org(current_user), session_id)
    return success_response(data=_dump(data), message=SuccessMessages.OPERATION_COMPLETED)


@router.get("/sessions/{session_id}/status")
def session_status(session_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = ComputerSessionService.status(db, _org(current_user), session_id)
    return success_response(data=_dump(data), message=SuccessMessages.RETRIEVED)


@router.post("/sessions/{session_id}/actions")
def run_action(session_id: UUID, payload: SessionActionRequest, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = ComputerSessionService.execute_action(db, _org(current_user), session_id, payload)
    return success_response(data=data, message=SuccessMessages.OPERATION_COMPLETED)


@router.get("/sessions/{session_id}/artifacts")
async def list_artifacts(session_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = ComputerSessionService.list_artifacts(db, _org(current_user), session_id)
    return success_response(data=[_dump(r) for r in rows], message=SuccessMessages.LISTED)


@router.get("/sessions/{session_id}/artifacts/{artifact_id}/content")
async def artifact_content(session_id: UUID, artifact_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data, mime, name = ComputerSessionService.get_artifact_content(db, _org(current_user), session_id, artifact_id)
    safe_name = name.replace('"', "_")
    return Response(
        content=data,
        media_type=mime,
        headers={
            "Content-Disposition": f'inline; filename="{safe_name}"',
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Cache-Control": "private, no-store",
        },
    )
