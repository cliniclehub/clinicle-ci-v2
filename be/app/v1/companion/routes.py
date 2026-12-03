from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.companion.schema import CommandAckRequest, CommandCreate, DeviceUpdate, PairingCreate, PairRequest
from app.v1.companion.services import CompanionService, check_pair_rate_limit

router = APIRouter(prefix="/companion", tags=["Companion"])


def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id:
        raise NotFoundError("Organization not found in token")
    return u.organization_id


#********************************************************************************
# Staff routes (JWT + org.intelligence.*)
#********************************************************************************
@router.get("/devices")
async def list_devices(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = CompanionService.list(db, _org(current_user))
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.post("/pairings")
async def create_pairing(payload: PairingCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CompanionService.create_pairing(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.post("/devices/{device_id}/pairing")
async def regenerate_pairing(device_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CompanionService.regenerate_pairing(db, _org(current_user), device_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.patch("/devices/{device_id}")
async def rename_device(device_id: UUID, payload: DeviceUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CompanionService.rename(db, _org(current_user), device_id, payload.label)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.post("/devices/{device_id}/revoke")
async def revoke_device(device_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CompanionService.revoke(db, _org(current_user), device_id)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.UPDATED)


@router.delete("/devices/{device_id}")
async def delete_device(device_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    CompanionService.delete(db, _org(current_user), device_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/devices/{device_id}/commands")
async def enqueue_command(
    device_id: UUID,
    payload: CommandCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = CompanionService.enqueue_command(db, _org(current_user), current_user.id, device_id, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.CREATED)


@router.get("/devices/{device_id}/commands")
async def list_commands(
    device_id: UUID,
    status: Optional[str] = None,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = CompanionService.list_commands(db, _org(current_user), device_id, status=status)
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


#********************************************************************************
# Device routes (one-time code / device bearer token; no user JWT)
#********************************************************************************
@router.post("/pair")
async def pair_device(payload: PairRequest, request: Request, db: Session = Depends(get_db)):
    client = request.client.host if request.client else "unknown"
    check_pair_rate_limit(client)
    data = CompanionService.pair(db, payload)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.OPERATION_COMPLETED)


@router.post("/heartbeat")
async def heartbeat(authorization: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    device = CompanionService.authenticate_device(db, authorization)
    data = CompanionService.heartbeat(db, device)
    return success_response(data=data.model_dump(by_alias=True, mode="json"), message=SuccessMessages.OPERATION_COMPLETED)


@router.get("/commands")
async def poll_commands(authorization: Optional[str] = Header(default=None), db: Session = Depends(get_db)):
    device = CompanionService.authenticate_device(db, authorization)
    rows = CompanionService.poll_commands(db, device)
    return success_response(data=[r.model_dump(by_alias=True, mode="json") for r in rows], message=SuccessMessages.LISTED)


@router.post("/commands/ack")
async def ack_commands(
    payload: CommandAckRequest,
    authorization: Optional[str] = Header(default=None),
    db: Session = Depends(get_db),
):
    device = CompanionService.authenticate_device(db, authorization)
    count = CompanionService.ack_commands(db, device, payload.command_ids)
    return success_response(data={"acked": count}, message=SuccessMessages.OPERATION_COMPLETED)
