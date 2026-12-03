"""Typed Bot Builder engine routes (mounted under /bot-builder before the generic artifact routes)."""

from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.auth_helper import UserTokenInfo, assert_permission, get_current_user
from app.common.business_exceptions import AuthorizationError, NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE
from app.v1.bot_builder.audit_service import BuilderAuditService, BuilderRunService
from app.v1.bot_builder.bot_services import (
    BotService,
    BuilderTeamService,
    OverviewService,
    PolicyService,
    SemanticService,
    TemplateService,
    ToolService,
)
from app.v1.bot_builder.engine_schema import (
    ConnectorCreate,
    ConnectorQueryRequest,
    ConnectorUpdate,
    DraftSave,
    LiveSnapshotRequest,
    MappingSetCreate,
    MappingSetUpdate,
    NoteBody,
    PolicyUpdate,
    ProposalAccept,
    PublishBody,
    RollbackBody,
    SemanticCreate,
    SemanticUpdate,
    SnapshotCreate,
    StateBody,
    TemplateCreate,
    TemplateUpdate,
    ToolCreate,
    ToolExecuteRequest,
    ToolUpdate,
)
from app.v1.bot_builder.sql_services import CatalogService, ConnectorService, MappingService

engine_router = APIRouter()


def _org(user: UserTokenInfo) -> UUID:
    if not user.organization_id:
        raise NotFoundError("Organization not found in token")
    return user.organization_id


def _is_admin(user: UserTokenInfo) -> bool:
    return user.has_role("org_admin")


def _require_admin(user: UserTokenInfo, message: str = "Only an organization admin can do this") -> None:
    if not _is_admin(user):
        raise AuthorizationError(message)


def _dump(model) -> dict:
    return model.model_dump(by_alias=True, mode="json")


def _dump_list(items) -> list:
    return [_dump(i) for i in items]


def _read(user: UserTokenInfo) -> UUID:
    assert_permission(user, ORG_INTELLIGENCE_READ)
    return _org(user)


def _write(user: UserTokenInfo) -> UUID:
    assert_permission(user, ORG_INTELLIGENCE_WRITE)
    return _org(user)


#********************************************************************************
# Overview / policy
#********************************************************************************
@engine_router.get("/overview")
async def overview(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(OverviewService.get(db, org, _is_admin(current_user))), message=SuccessMessages.RETRIEVED)


@engine_router.get("/policy")
async def get_policy(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(PolicyService.view(db, org, _is_admin(current_user))), message=SuccessMessages.RETRIEVED)


@engine_router.put("/policy")
async def save_policy(payload: PolicyUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = PolicyService.save(db, org, current_user.id, _is_admin(current_user), payload)
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


#********************************************************************************
# Runs / audit / teams
#********************************************************************************
@engine_router.get("/runs")
async def list_runs(
    run_kind: Optional[str] = Query(None, alias="runKind"),
    status: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=500),
    before: Optional[int] = Query(None, ge=1),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    rows = BuilderRunService.list(db, org, run_kind=run_kind, status=status, limit=limit, before=before)
    return success_response(data=_dump_list(rows), message=SuccessMessages.LISTED)


@engine_router.get("/audit")
async def list_audit(
    target_kind: Optional[str] = Query(None, alias="targetKind"),
    target_id: Optional[str] = Query(None, alias="targetId"),
    action: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=500),
    before: Optional[int] = Query(None, ge=1),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    rows = BuilderAuditService.list(db, org, target_kind=target_kind, target_id=target_id, action=action, limit=limit, before=before)
    return success_response(data=_dump_list(rows), message=SuccessMessages.LISTED)


@engine_router.get("/teams")
async def list_teams(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump_list(BuilderTeamService.list(db, org)), message=SuccessMessages.LISTED)


#********************************************************************************
# SQL connectors
#********************************************************************************
@engine_router.get("/sql/connectors")
async def list_connectors(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump_list(ConnectorService.list(db, org)), message=SuccessMessages.LISTED)


@engine_router.post("/sql/connectors")
async def create_connector(payload: ConnectorCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = ConnectorService.create(db, org, current_user.id, _is_admin(current_user), payload)
    return success_response(data=_dump(data), message=SuccessMessages.CREATED)


@engine_router.get("/sql/connectors/{connector_id}")
async def get_connector(connector_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(ConnectorService.get(db, org, connector_id)), message=SuccessMessages.RETRIEVED)


@engine_router.patch("/sql/connectors/{connector_id}")
async def update_connector(connector_id: UUID, payload: ConnectorUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = ConnectorService.update(db, org, current_user.id, _is_admin(current_user), connector_id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@engine_router.delete("/sql/connectors/{connector_id}")
async def delete_connector(connector_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    ConnectorService.delete(db, org, current_user.id, connector_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@engine_router.post("/sql/connectors/{connector_id}/test")
def test_connector(connector_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = ConnectorService.test_connection(db, org, current_user.id, connector_id)
    return success_response(data=_dump(data), message=SuccessMessages.OPERATION_COMPLETED)


@engine_router.post("/sql/connectors/{connector_id}/introspect")
def introspect_connector(connector_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    objects = ConnectorService.introspect(db, org, current_user.id, connector_id)
    return success_response(data={"objects": objects, "objectCount": len(objects)}, message=SuccessMessages.OPERATION_COMPLETED)


@engine_router.post("/sql/connectors/{connector_id}/query")
def query_connector(
    connector_id: UUID,
    payload: ConnectorQueryRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _write(current_user)
    data = ConnectorService.execute_query(db, org, current_user.id, connector_id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.OPERATION_COMPLETED)


#********************************************************************************
# SQL mapping sets
#********************************************************************************
@engine_router.get("/sql/mapping-sets")
async def list_mapping_sets(
    connector_id: Optional[UUID] = Query(None, alias="connectorId"),
    status: Optional[str] = Query(None),
    include_history: bool = Query(False, alias="includeHistory"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    rows = MappingService.list(db, org, connector_id=connector_id, status=status, include_history=include_history)
    return success_response(data=_dump_list(rows), message=SuccessMessages.LISTED)


@engine_router.post("/sql/mapping-sets")
async def create_mapping_set(payload: MappingSetCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(MappingService.create(db, org, current_user.id, payload)), message=SuccessMessages.CREATED)


@engine_router.get("/sql/mapping-sets/{mapping_id}")
async def get_mapping_set(mapping_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(MappingService.get(db, org, mapping_id)), message=SuccessMessages.RETRIEVED)


@engine_router.patch("/sql/mapping-sets/{mapping_id}")
async def update_mapping_set(mapping_id: UUID, payload: MappingSetUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(MappingService.update(db, org, current_user.id, mapping_id, payload)), message=SuccessMessages.UPDATED)


@engine_router.post("/sql/mapping-sets/{mapping_id}/approve")
async def approve_mapping_set(mapping_id: UUID, payload: NoteBody = NoteBody(), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can approve a mapping set")
    return success_response(data=_dump(MappingService.approve(db, org, current_user.id, mapping_id, payload.note)), message=SuccessMessages.UPDATED)


@engine_router.post("/sql/mapping-sets/{mapping_id}/retire")
async def retire_mapping_set(mapping_id: UUID, payload: NoteBody = NoteBody(), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can retire a mapping set")
    return success_response(data=_dump(MappingService.retire(db, org, current_user.id, mapping_id, payload.note)), message=SuccessMessages.UPDATED)


@engine_router.get("/sql/mapping-sets/{mapping_id}/approvals")
async def mapping_set_approvals(mapping_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump_list(MappingService.approvals(db, org, mapping_id)), message=SuccessMessages.LISTED)


#********************************************************************************
# Catalog
#********************************************************************************
@engine_router.get("/catalog/snapshots")
async def list_snapshots(
    connector_id: Optional[UUID] = Query(None, alias="connectorId"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    return success_response(data=_dump_list(CatalogService.list_snapshots(db, org, connector_id)), message=SuccessMessages.LISTED)


@engine_router.post("/catalog/snapshots")
async def create_snapshot(payload: SnapshotCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(CatalogService.create_snapshot(db, org, current_user.id, payload)), message=SuccessMessages.CREATED)


@engine_router.post("/catalog/snapshots/live")
def create_live_snapshot(payload: LiveSnapshotRequest, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = CatalogService.create_live_snapshot(db, org, current_user.id, payload.connector_id)
    return success_response(data=_dump(data), message=SuccessMessages.CREATED)


@engine_router.get("/catalog/proposals")
async def list_proposals(
    status: Optional[str] = Query(None),
    snapshot_id: Optional[UUID] = Query(None, alias="snapshotId"),
    connector_id: Optional[UUID] = Query(None, alias="connectorId"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    rows = CatalogService.list_proposals(db, org, status=status, snapshot_id=snapshot_id, connector_id=connector_id)
    return success_response(data=_dump_list(rows), message=SuccessMessages.LISTED)


@engine_router.post("/catalog/proposals/{proposal_id}/accept")
async def accept_proposal(proposal_id: UUID, payload: ProposalAccept = ProposalAccept(), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(CatalogService.accept(db, org, current_user.id, proposal_id, payload)), message=SuccessMessages.UPDATED)


@engine_router.post("/catalog/proposals/{proposal_id}/reject")
async def reject_proposal(proposal_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(CatalogService.reject(db, org, current_user.id, proposal_id)), message=SuccessMessages.UPDATED)


#********************************************************************************
# Meaning (semantic definitions)
#********************************************************************************
@engine_router.get("/meaning")
async def list_meaning(
    kind: Optional[str] = Query(None),
    status: Optional[str] = Query(None),
    include_history: bool = Query(False, alias="includeHistory"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    rows = SemanticService.list(db, org, kind=kind, status=status, include_history=include_history)
    return success_response(data=_dump_list(rows), message=SuccessMessages.LISTED)


@engine_router.post("/meaning")
async def create_meaning(payload: SemanticCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(SemanticService.create(db, org, current_user.id, payload)), message=SuccessMessages.CREATED)


@engine_router.patch("/meaning/{definition_id}")
async def update_meaning(definition_id: UUID, payload: SemanticUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(SemanticService.update(db, org, current_user.id, definition_id, payload)), message=SuccessMessages.UPDATED)


@engine_router.post("/meaning/{definition_id}/approve")
async def approve_meaning(definition_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can approve a definition")
    return success_response(data=_dump(SemanticService.approve(db, org, current_user.id, definition_id)), message=SuccessMessages.UPDATED)


@engine_router.post("/meaning/{definition_id}/retire")
async def retire_meaning(definition_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can retire a definition")
    return success_response(data=_dump(SemanticService.retire(db, org, current_user.id, definition_id)), message=SuccessMessages.UPDATED)


#********************************************************************************
# Tools registry
#********************************************************************************
@engine_router.get("/tools")
async def list_tools(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump_list(ToolService.list(db, org)), message=SuccessMessages.LISTED)


@engine_router.post("/tools")
async def create_tool(payload: ToolCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(ToolService.create(db, org, current_user.id, payload)), message=SuccessMessages.CREATED)


@engine_router.patch("/tools/{tool_id}")
async def update_tool(tool_id: UUID, payload: ToolUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    return success_response(data=_dump(ToolService.update(db, org, current_user.id, tool_id, payload)), message=SuccessMessages.UPDATED)


@engine_router.delete("/tools/{tool_id}")
async def delete_tool(tool_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    ToolService.delete(db, org, current_user.id, tool_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@engine_router.post("/tools/{tool_id}/execute")
def execute_tool(
    tool_id: UUID,
    payload: ToolExecuteRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _write(current_user)
    data = ToolService.execute(db, org, current_user.id, tool_id, payload)
    return success_response(data=_dump(data), message=SuccessMessages.OPERATION_COMPLETED)


#********************************************************************************
# Templates
#********************************************************************************
@engine_router.get("/templates")
async def list_templates(
    include_archived: bool = Query(False, alias="includeArchived"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    org = _read(current_user)
    return success_response(data=_dump_list(TemplateService.list(db, org, include_archived)), message=SuccessMessages.LISTED)


@engine_router.post("/templates")
async def create_template(payload: TemplateCreate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can change Bot Builder templates")
    return success_response(data=_dump(TemplateService.create(db, org, current_user.id, payload)), message=SuccessMessages.CREATED)


@engine_router.patch("/templates/{template_id}")
async def update_template(template_id: UUID, payload: TemplateUpdate, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can change Bot Builder templates")
    return success_response(data=_dump(TemplateService.update(db, org, current_user.id, template_id, payload)), message=SuccessMessages.UPDATED)


@engine_router.delete("/templates/{template_id}")
async def delete_template(template_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    _require_admin(current_user, "Only an organization admin can change Bot Builder templates")
    TemplateService.delete(db, org, current_user.id, template_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


#********************************************************************************
# Bots (types, capability configs, publication)
#********************************************************************************
@engine_router.get("/bot-types")
async def bot_types(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(BotService.types(db, org, _is_admin(current_user))), message=SuccessMessages.RETRIEVED)


@engine_router.get("/bots")
async def list_bots(current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump_list(BotService.list(db, org)), message=SuccessMessages.LISTED)


@engine_router.get("/bots/{agent_id}")
async def get_bot(agent_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _read(current_user)
    return success_response(data=_dump(BotService.detail(db, org, agent_id)), message=SuccessMessages.RETRIEVED)


@engine_router.put("/bots/{agent_id}/draft")
async def save_bot_draft(agent_id: UUID, payload: DraftSave, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    check_base = "base_version" in payload.model_fields_set
    data = BotService.save_draft(db, org, current_user.id, agent_id, payload, check_base=check_base)
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@engine_router.delete("/bots/{agent_id}/draft")
async def discard_bot_draft(agent_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    BotService.discard_draft(db, org, current_user.id, agent_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


@engine_router.post("/bots/{agent_id}/validate")
async def validate_bot(agent_id: UUID, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = BotService.validate(db, org, current_user.id, agent_id, _is_admin(current_user))
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@engine_router.post("/bots/{agent_id}/publish")
async def publish_bot(agent_id: UUID, payload: PublishBody = PublishBody(), current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    check_base = "base_version" in payload.model_fields_set
    data = BotService.publish(db, org, current_user.id, agent_id, payload.base_version, _is_admin(current_user), check_base=check_base)
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@engine_router.post("/bots/{agent_id}/rollback")
async def rollback_bot(agent_id: UUID, payload: RollbackBody, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = BotService.rollback(db, org, current_user.id, agent_id, payload.version, _is_admin(current_user))
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)


@engine_router.post("/bots/{agent_id}/state")
async def set_bot_state(agent_id: UUID, payload: StateBody, current_user: UserTokenInfo = Depends(get_current_user), db: Session = Depends(get_db)):
    org = _write(current_user)
    data = BotService.set_state(db, org, current_user.id, agent_id, payload.state, _is_admin(current_user))
    return success_response(data=_dump(data), message=SuccessMessages.UPDATED)
