from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.org_graph.access_map import AccessMapService
from app.v1.org_graph.schema import (
    AccessMapApplyRequest,
    AccessMapLayoutRequest,
    AuthApplyRequest,
    DepartmentAclPublishRequest,
    EdgeCreate,
    NodeCreate,
    NodeUpdate,
)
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

@router.patch("/nodes/{node_id}")
async def update_node(
    node_id: UUID,
    payload: NodeUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = OrgGraphService.update_node(db, _org(current_user), node_id, payload)
    return success_response(data=data.model_dump(by_alias=True), message=SuccessMessages.UPDATED)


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


@router.delete("/edges/{edge_id}")
async def delete_edge(
    edge_id: int,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    OrgGraphService.delete_edge(db, _org(current_user), edge_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@router.post("/apply-auth")
async def apply_auth(
    payload: AuthApplyRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = OrgGraphService.apply_auth(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.get("/auth-applies")
async def list_auth_applies(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    rows = OrgGraphService.list_auth_applies(db, _org(current_user))
    return success_response(
        data=[r.model_dump(by_alias=True, mode="json") for r in rows],
        message=SuccessMessages.LISTED,
    )


@router.get("/preview")
async def preview_graph(
    person_user_id: Optional[UUID] = Query(None, alias="personUserId"),
    person_node_id: Optional[UUID] = Query(None, alias="personNodeId"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = OrgGraphService.preview(
        db,
        _org(current_user),
        person_user_id=person_user_id,
        person_node_id=person_node_id,
    )
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.RETRIEVED,
    )


@router.get("/access-map")
async def get_access_map(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_READ)
    data = AccessMapService.view(db, _org(current_user))
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.RETRIEVED,
    )


@router.post("/access-map/apply")
async def apply_access_map(
    payload: AccessMapApplyRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = AccessMapService.apply(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.put("/access-map/layout")
async def save_access_map_layout(
    payload: AccessMapLayoutRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = AccessMapService.save_layout(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.UPDATED,
    )


@router.post("/access-map/department-acl")
async def publish_department_acl(
    payload: DepartmentAclPublishRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_INTELLIGENCE_WRITE)
    data = AccessMapService.publish_department_acl(db, _org(current_user), current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )
