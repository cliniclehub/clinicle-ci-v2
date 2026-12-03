"""HTTP surface for the Python intelligence runtime (SSE turns)."""

from __future__ import annotations

from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from pydantic import Field
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.base_schema import CamelModel
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.intelligence_runtime.tools import TOOL_REGISTRY
from app.intelligence_runtime.turn_engine import TurnEngine
from app.v1.auth.permissions import ORG_CONVERSATIONS_READ, ORG_CONVERSATIONS_WRITE

router = APIRouter(prefix="/intelligence-runtime", tags=["Intelligence Runtime"])


def _org(user: UserTokenInfo) -> UUID:
    if not user.organization_id:
        raise NotFoundError("Organization not found in token")
    return user.organization_id


class TurnRequest(CamelModel):
    content: str = Field(..., min_length=1, max_length=50000)
    agent_id: Optional[UUID] = None
    knowledge_base_id: Optional[UUID] = None


@router.get("/tools")
async def list_tools(current_user: UserTokenInfo = Depends(get_current_user)):
    assert_permission(current_user, ORG_CONVERSATIONS_READ)
    return success_response(
        data=[{"name": t.name, "description": t.description} for t in TOOL_REGISTRY],
        message=SuccessMessages.LISTED,
    )


@router.post("/turns")
async def run_turn(
    payload: TurnRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    result = TurnEngine.run(
        db,
        organization_id=_org(current_user),
        user_id=current_user.id,
        user_text=payload.content,
        agent_id=payload.agent_id,
        knowledge_base_id=payload.knowledge_base_id,
        stream=False,
    )
    return success_response(
        data={
            "assistantText": result.assistant_text,
            "citations": result.citations,
            "approvalRequired": result.approval_required,
            "toolCalls": result.tool_calls,
            "provider": result.provider,
            "stubbed": result.stubbed,
        },
        message=SuccessMessages.CREATED,
    )


@router.post("/turns/stream")
async def run_turn_stream(
    payload: TurnRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_CONVERSATIONS_WRITE)
    org_id = _org(current_user)

    def event_stream():
        gen = TurnEngine.run(
            db,
            organization_id=org_id,
            user_id=current_user.id,
            user_text=payload.content,
            agent_id=payload.agent_id,
            knowledge_base_id=payload.knowledge_base_id,
            stream=True,
        )
        try:
            while True:
                event = next(gen)
                yield event.to_sse()
        except StopIteration:
            return

    return StreamingResponse(event_stream(), media_type="text/event-stream")
