from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ
from app.v1.system_status.services import SystemStatusService

router = APIRouter(prefix="/system-status", tags=["System Status"])

@router.get("/")
async def get_system_status(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = SystemStatusService.get_status(db)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)
