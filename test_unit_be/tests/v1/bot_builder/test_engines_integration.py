"""Typed Bot Builder engines against Postgres (rolled back per test)."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import text

from app.common.business_exceptions import AuthorizationError, BadRequestError, ConflictError
from app.common.schema_name import SCHEMA
from app.v1.bot_builder.audit_service import BuilderAuditService, BuilderRunService
from app.v1.bot_builder.bot_services import BotService, PolicyService, SemanticService, TemplateService, ToolService
from app.v1.bot_builder.capabilities import default_capability_config, config_to_dict
from app.v1.bot_builder.engine_schema import (
    ConnectorCreate,
    ConnectorUpdate,
    DraftSave,
    MappingSetCreate,
    MappingSetUpdate,
    PolicyUpdate,
    ProposalAccept,
    SemanticCreate,
    SemanticUpdate,
    SnapshotCreate,
    TemplateCreate,
    ToolCreate,
)
from app.v1.bot_builder.sql_services import CatalogService, ConnectorService, MappingService
from app.v1.users.model import User

pytestmark = pytest.mark.integration

_DEFINITION = {
    "objects": [
        {
            "name": "dbo.Visits",
            "columns": [
                {"name": "VisitId", "role": "identifier"},
                {"name": "Department", "role": "dimension"},
                {"name": "Cost", "role": "measure"},
            ],
        }
    ]
}


def _agent(db, org, user, name: str):
    """Insert only the stable agent columns (agent settings columns evolve in other waves)."""
    agent_id = db.execute(
        text(f"INSERT INTO {SCHEMA}.agents (organization_id, name, created_by) VALUES (:o, :n, :u) RETURNING id"),
        {"o": org, "n": name, "u": user.id},
    ).scalar()
    return SimpleNamespace(id=agent_id)


@pytest.fixture
def ctx(db_session, create_org):
    org = create_org()

    def make_user(tag: str) -> User:
        user = User(
            email=f"{tag}-{uuid4().hex[:6]}@example.com",
            organization_id=org.id,
            first_name=tag,
            last_name="T",
        )
        db_session.add(user)
        db_session.flush()
        return user

    return db_session, org.id, make_user("a"), make_user("b")


def _connector(db, org, user, **kw):
    payload = ConnectorCreate(
        name=kw.pop("name", "Clinic DB"), host="db.example.com", database_name="clinic",
        username="reader", credential_ref="vault:clinic", **kw,
    )
    return ConnectorService.create(db, org, user.id, True, payload)


def test_connector_never_exposes_credentials_and_blocks_non_admin_tier(ctx):
    db, org, a, _ = ctx
    created = _connector(db, org, a)
    assert created.has_credential is True
    assert "credentialRef" not in created.model_dump(by_alias=True)
    with pytest.raises(AuthorizationError):
        ConnectorService.create(
            db, org, a.id, False,
            ConnectorCreate(name="Fin", host="h.example.com", database_name="d", username="u", tier="finance"),
        )
    with pytest.raises(ConflictError):
        _connector(db, org, a)


def test_mapping_set_lifecycle_draft_approve_retire_and_new_version(ctx):
    db, org, a, b = ctx
    connector = _connector(db, org, a)
    draft = MappingService.create(db, org, a.id, MappingSetCreate(connector_id=connector.id, name="Visits", definition=_DEFINITION))
    assert draft.status == "draft" and draft.version == 1

    approved = MappingService.approve(db, org, a.id, draft.id, "ok")
    assert approved.status == "approved" and approved.approved_by == a.id
    with pytest.raises(ConflictError):
        MappingService.approve(db, org, a.id, draft.id)

    # Editing an approved set opens a new draft version; approving it retires the old one.
    changed = dict(_DEFINITION)
    changed["domain"] = "visits"
    v2 = MappingService.update(db, org, a.id, approved.id, MappingSetUpdate(definition=changed))
    assert v2.version == 2 and v2.status == "draft" and v2.set_key == approved.set_key
    MappingService.approve(db, org, b.id, v2.id)
    history = {r.version: r.status for r in MappingService.list(db, org, include_history=True)}
    assert history == {1: "retired", 2: "approved"}
    assert [r.version for r in MappingService.list(db, org)] == [2]
    assert [x.action for x in MappingService.approvals(db, org, v2.id)][0] == "approve"

    retired = MappingService.retire(db, org, a.id, v2.id)
    assert retired.status == "retired"
    with pytest.raises(ConflictError):
        MappingService.retire(db, org, a.id, v2.id)
    with pytest.raises(BadRequestError):
        MappingService.create(db, org, a.id, MappingSetCreate(connector_id=connector.id, name="Bad", definition={"objects": []}))


def test_locked_tier_needs_second_approver_and_blocks_connector_delete(ctx):
    db, org, a, b = ctx
    connector = _connector(db, org, a, name="Finance", tier="finance")
    draft = MappingService.create(db, org, a.id, MappingSetCreate(connector_id=connector.id, name="Ledger", definition=_DEFINITION))
    with pytest.raises(ConflictError):
        MappingService.approve(db, org, a.id, draft.id)
    assert MappingService.approve(db, org, b.id, draft.id).status == "approved"
    with pytest.raises(ConflictError):
        ConnectorService.delete(db, org, a.id, connector.id)

    general = _connector(db, org, a, name="General")
    own = MappingService.create(db, org, a.id, MappingSetCreate(connector_id=general.id, name="Own", definition=_DEFINITION))
    MappingService.approve(db, org, a.id, own.id)
    with pytest.raises(ConflictError):  # self-approved set blocks raising the tier
        ConnectorService.update(db, org, a.id, True, general.id, ConnectorUpdate(tier="restricted"))


def test_catalog_snapshot_proposals_accept_into_mapping_set(ctx):
    db, org, a, _ = ctx
    connector = _connector(db, org, a)
    snapshot = CatalogService.create_snapshot(
        db, org, a.id,
        SnapshotCreate(
            connector_id=connector.id,
            objects=[
                {"name": "dbo.Visits", "columns": [{"name": "VisitId", "type": "int"}, {"name": "Cost", "type": "money"}]},
                {"name": "dbo.Patients", "columns": [{"name": "SSN", "type": "varchar(11)"}]},
            ],
        ),
    )
    assert snapshot.changed and snapshot.proposals_created == 2
    again = CatalogService.create_snapshot(
        db, org, a.id,
        SnapshotCreate(connector_id=connector.id, objects=[{"name": "dbo.Visits", "columns": [{"name": "VisitId", "type": "int"}, {"name": "Cost", "type": "money"}]}]),
    )
    assert again.proposals_created == 0  # still pending

    pending = {p.object_name: p for p in CatalogService.list_proposals(db, org, status="pending")}
    assert pending["dbo.Patients"].payload["columns"][0]["classification"] == "restricted"
    accepted = CatalogService.accept(db, org, a.id, pending["dbo.Visits"].id, ProposalAccept(name="Visits set"))
    assert accepted.status == "accepted" and accepted.mapping_set_key
    with pytest.raises(ConflictError):
        CatalogService.accept(db, org, a.id, pending["dbo.Visits"].id, ProposalAccept())

    merged = CatalogService.accept(db, org, a.id, pending["dbo.Patients"].id, ProposalAccept(mapping_set_key=accepted.mapping_set_key))
    sets = MappingService.list(db, org)
    assert len(sets) == 1 and sets[0].set_key == merged.mapping_set_key and sets[0].object_count == 2
    rejected = CatalogService.list_proposals(db, org, status="pending")
    assert rejected == []
    runs = BuilderRunService.list(db, org, run_kind="catalog_scan")
    assert len(runs) == 2


def test_semantic_metric_requires_approved_mapping_and_valid_columns(ctx):
    db, org, a, _ = ctx
    connector = _connector(db, org, a)
    mapping = MappingService.create(db, org, a.id, MappingSetCreate(connector_id=connector.id, name="Visits", definition=_DEFINITION))
    metric = SemanticService.create(
        db, org, a.id,
        SemanticCreate(
            def_key="total_cost", kind="metric", name="Total cost", mapping_set_key=mapping.set_key,
            definition={"object": "dbo.Visits", "aggregation": "sum", "column": "Cost"},
        ),
    )
    assert any("no approved version" in i.message for i in metric.issues)
    with pytest.raises(BadRequestError):
        SemanticService.approve(db, org, a.id, metric.id)
    with pytest.raises(ConflictError):
        SemanticService.create(db, org, a.id, SemanticCreate(def_key="total_cost", kind="term", name="x", definition={"meaning": "y"}))

    MappingService.approve(db, org, a.id, mapping.id)
    refreshed = SemanticService.update(db, org, a.id, metric.id, SemanticUpdate(definition={"object": "dbo.Visits", "aggregation": "sum", "column": "Missing"}))
    assert any("Missing" in i.message for i in refreshed.issues)
    with pytest.raises(BadRequestError):
        SemanticService.approve(db, org, a.id, refreshed.id)
    fixed = SemanticService.update(db, org, a.id, refreshed.id, SemanticUpdate(definition={"object": "dbo.Visits", "aggregation": "sum", "column": "Cost"}))
    approved = SemanticService.approve(db, org, a.id, fixed.id)
    assert approved.status == "approved"

    ratio = SemanticService.create(
        db, org, a.id,
        SemanticCreate(
            def_key="cost_ratio", kind="metric", name="Ratio", mapping_set_key=mapping.set_key,
            definition={"object": "dbo.Visits", "aggregation": "ratio", "numerator": "total_cost", "denominator": "missing_metric"},
        ),
    )
    assert any("missing_metric" in i.message for i in ratio.issues)


def test_tools_registry_blocks_private_webhooks_and_in_use_delete(ctx):
    db, org, a, _ = ctx
    with pytest.raises(BadRequestError):
        ToolService.create(db, org, a.id, ToolCreate(name="Hook", kind="webhook", url="http://127.0.0.1/hook"))
    with pytest.raises(BadRequestError):
        ToolService.create(db, org, a.id, ToolCreate(name="Hook", kind="webhook"))
    tool = ToolService.create(db, org, a.id, ToolCreate(name="Hook", kind="webhook", url="https://hooks.example.com/x", signing_secret_ref="vault:s"))
    assert tool.has_signing_secret and not tool.disabled

    agent = _agent(db, org, a, "Ops")
    config = default_capability_config("workflow")
    config.access.everyone = True
    config.capabilities.task_execution.tool_ids = [str(tool.id)]
    BotService.save_draft(db, org, a.id, agent.id, DraftSave(config=config_to_dict(config)), check_base=False)
    with pytest.raises(ConflictError):
        ToolService.delete(db, org, a.id, tool.id)


def test_bot_config_publish_rollback_policy_and_audit(ctx):
    db, org, a, _ = ctx
    agent = _agent(db, org, a, "Docs")

    config = default_capability_config("custom")
    config.access.everyone = True
    draft = BotService.save_draft(db, org, a.id, agent.id, DraftSave(config=config_to_dict(config), base_version=None), check_base=True)
    assert draft.version == 1 and draft.status == "draft"
    with pytest.raises(ConflictError):
        BotService.save_draft(db, org, a.id, agent.id, DraftSave(config=config_to_dict(config), base_version=7), check_base=True)

    validated = BotService.validate(db, org, a.id, agent.id, True)
    assert validated.issues is not None and not any(i.level == "error" for i in validated.issues)
    published = BotService.publish(db, org, a.id, agent.id, None, True, check_base=True)
    assert published.status == "published"
    summary = next(b for b in BotService.list(db, org) if b.id == agent.id)
    assert summary.published_version == 1 and summary.state == "active" and summary.bot_type == "custom"

    # Second version, then roll back to the first.
    config.capabilities.conversation_memory.recent_message_limit = 10
    BotService.save_draft(db, org, a.id, agent.id, DraftSave(config=config_to_dict(config)), check_base=False)
    BotService.publish(db, org, a.id, agent.id, 1, True, check_base=True)
    detail = BotService.detail(db, org, agent.id)
    assert detail.published_version == 2 and [v.status for v in detail.versions] == ["published", "superseded"]
    restored = BotService.rollback(db, org, a.id, agent.id, 1, True)
    assert restored.version == 3 and restored.config["capabilities"]["conversationMemory"]["recentMessageLimit"] == 40

    # Policy: a non-admin cannot publish a capability the policy holds for review.
    policy = PolicyService.save(db, org, a.id, True, PolicyUpdate(revision=0, modes={"conversationMemory": "review"}))
    assert policy.revision == 1
    with pytest.raises(ConflictError):
        PolicyService.save(db, org, a.id, True, PolicyUpdate(revision=0, modes={}))
    with pytest.raises(AuthorizationError):
        PolicyService.save(db, org, a.id, False, PolicyUpdate(revision=1, modes={}))
    BotService.save_draft(db, org, a.id, agent.id, DraftSave(config=config_to_dict(config)), check_base=False)
    with pytest.raises(BadRequestError):
        BotService.publish(db, org, a.id, agent.id, None, False, check_base=False)
    assert BotService.publish(db, org, a.id, agent.id, None, True, check_base=False).version == 4

    disabled = BotService.set_state(db, org, a.id, agent.id, "disabled", True)
    assert disabled.state == "disabled"

    actions = {e.action for e in BuilderAuditService.list(db, org, limit=500)}
    assert {"bot.draft.save", "bot.publish", "bot.rollback", "builder.policy", "bot.disable"} <= actions
    denied = BuilderAuditService.list(db, org, action="builder.policy")
    assert any(e.outcome == "denied" for e in denied)
    failed = BuilderRunService.list(db, org, status="failed")
    assert any(r.run_kind == "bot_publish" for r in failed)


def test_templates_follow_bot_type_defaults(ctx):
    db, org, a, _ = ctx
    template = TemplateService.create(db, org, a.id, TemplateCreate(name="Analytics starter", bot_type="analytics"))
    assert template.config["capabilities"]["sqlExecution"]["enabled"] is True
    with pytest.raises(BadRequestError):
        TemplateService.create(db, org, a.id, TemplateCreate(name="Bad", bot_type="custom", config={"botType": "nope"}))
    assert [t.name for t in TemplateService.list(db, org)] == ["Analytics starter"]
