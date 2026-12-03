from uuid import UUID
from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.org_graph.schema import EdgeCreate, NodeCreate
from app.v1.org_graph.services import OrgGraphService

router = APIRouter(prefix="/org-graph", tags=["Org Graph"])

def _org(u: UserTokenInfo) -> UUID:
    if not u.organization_id: raise NotFoundError("Organization not found in token")
    return u.organization_id

@router.get("/")
async def get_graph(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = OrgGraphService.get_graph(db, _org(current_user))
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.RETRIEVED)

@router.post("/nodes")
async def create_node(payload: NodeCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = OrgGraphService.create_node(db, _org(current_user), current_user.id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)

@router.delete("/nodes/{node_id}")
async def delete_node(node_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    OrgGraphService.delete_node(db, _org(current_user), node_id)
    return success_response(data=None, message=SuccessMessages.DELETED)

@router.post("/edges")
async def create_edge(payload: EdgeCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = OrgGraphService.create_edge(db, _org(current_user), payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.CREATED)
