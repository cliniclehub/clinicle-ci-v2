"""Bot Builder engines: policy, tools, semantic meaning, templates, bot configs, teams, overview."""

from __future__ import annotations

import copy
import ipaddress
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse
from uuid import UUID

from pydantic import ValidationError as PydanticValidationError
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import (
    AuthorizationError,
    BadRequestError,
    ConflictError,
    NotFoundError,
)
from app.v1.agents.model import Agent
from app.v1.bot_builder.audit_service import BuilderAuditService, BuilderRunService
from app.v1.bot_builder.capabilities import (
    BOT_TYPES,
    CAPABILITY_TYPES,
    POLICY_MODES,
    BotCapabilityConfig,
    ValidationSources,
    apply_policy_defaults,
    config_hash,
    config_to_dict,
    default_capability_config,
    has_errors,
    policy_issues,
    validate_capability_config,
)
from app.intelligence_runtime.providers import _settings_sections, resolve_secret
from app.v1.bot_builder.engine_schema import (
    BotDetail,
    BotSummary,
    BotTypeInfo,
    BotTypesResponse,
    ConfigVersionResponse,
    DraftSave,
    OverviewResponse,
    PolicyResponse,
    PolicyUpdate,
    SemanticCreate,
    SemanticResponse,
    SemanticUpdate,
    TeamSummary,
    TemplateCreate,
    TemplateResponse,
    TemplateUpdate,
    ToolCreate,
    ToolExecuteRequest,
    ToolExecuteResponse,
    ToolResponse,
    ToolUpdate,
)
from app.v1.bot_builder.model import (
    BotBuilderBotConfig,
    BotBuilderCatalogProposal,
    BotBuilderPolicy,
    BotBuilderPublication,
    BotBuilderSemanticDefinition,
    BotBuilderSqlConnector,
    BotBuilderSqlMappingSet,
    BotBuilderTemplate,
    BotBuilderTool,
)
from app.v1.bot_builder.sql_definitions import SEMANTIC_KINDS, mapping_object_names, parse_semantic_definition
from app.v1.bot_builder.sql_services import format_pydantic_error
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamMember
from app.v1.knowledge_base.model import KnowledgeBase


#********************************************************************************
# Policy
#********************************************************************************
class PolicyService:
    @staticmethod
    def _row(db: Session, organization_id: UUID) -> Optional[BotBuilderPolicy]:
        return db.query(BotBuilderPolicy).filter(BotBuilderPolicy.organization_id == organization_id).first()

    @staticmethod
    def modes(db: Session, organization_id: UUID) -> Dict[str, str]:
        row = PolicyService._row(db, organization_id)
        return dict(row.modes or {}) if row else {}

    @staticmethod
    def view(db: Session, organization_id: UUID, is_admin: bool) -> PolicyResponse:
        row = PolicyService._row(db, organization_id)
        return PolicyResponse(
            revision=row.revision if row else 0,
            modes=dict(row.modes or {}) if row else {},
            sql_agent_template=bool(row.sql_agent_template) if row else False,
            can_manage=is_admin,
            can_manage_templates=is_admin,
        )

    @staticmethod
    def save(db: Session, organization_id: UUID, actor_id: UUID, is_admin: bool, payload: PolicyUpdate) -> PolicyResponse:
        if not is_admin:
            BuilderAuditService.record(
                db, organization_id, actor_id, "builder.policy", "settings", "builder_policy",
                outcome="denied", commit=True,
            )
            raise AuthorizationError("Only an organization admin can change Bot Builder policy")
        row = PolicyService._row(db, organization_id)
        current_revision = row.revision if row else 0
        if payload.revision != current_revision:
            raise ConflictError("Bot Builder policy changed. Reload it before saving.")
        modes = {k: v for k, v in payload.modes.items() if v in POLICY_MODES}
        if row is None:
            row = BotBuilderPolicy(organization_id=organization_id, revision=0, modes={}, sql_agent_template=False)
            db.add(row)
        row.modes = modes
        if payload.sql_agent_template is not None:
            row.sql_agent_template = payload.sql_agent_template
        row.revision = current_revision + 1
        row.updated_by = actor_id
        BuilderAuditService.record(
            db, organization_id, actor_id, "builder.policy", "settings", "builder_policy",
            detail={"revision": row.revision, "modes": modes, "sqlAgentTemplate": row.sql_agent_template},
        )
        db.commit()
        return PolicyService.view(db, organization_id, is_admin)


#********************************************************************************
# Tools
#********************************************************************************
_BLOCKED_HOSTS = {"localhost", "metadata.google.internal"}


def assert_public_webhook_url(url: Optional[str]) -> None:
    """Webhook tools may not target loopback, private or link-local addresses (SSRF guard)."""
    if not url:
        return
    host = (urlparse(url).hostname or "").lower()
    if not host or host in _BLOCKED_HOSTS or host.endswith(".internal") or host.endswith(".local"):
        raise BadRequestError("The webhook URL must point to a public host")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return
    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
        raise BadRequestError("The webhook URL must point to a public host")


class ToolService:
    @staticmethod
    def _to_response(row: BotBuilderTool) -> ToolResponse:
        return ToolResponse(
            id=row.id,
            name=row.name,
            description=row.description or "",
            kind=row.kind,
            url=row.url,
            has_signing_secret=bool(row.signing_secret_ref),
            status=row.status,
            disabled=row.status == "disabled",
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _get(db: Session, organization_id: UUID, tool_id: UUID) -> BotBuilderTool:
        row = (
            db.query(BotBuilderTool)
            .filter(BotBuilderTool.id == tool_id, BotBuilderTool.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Task tool not found")
        return row

    @staticmethod
    def create(db: Session, organization_id: UUID, actor_id: UUID, payload: ToolCreate) -> ToolResponse:
        if payload.kind == "webhook" and not payload.url:
            raise BadRequestError("A webhook needs a URL")
        if payload.kind == "follow_up" and payload.url:
            raise BadRequestError("A follow-up tool takes no URL")
        assert_public_webhook_url(payload.url)
        row = BotBuilderTool(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            kind=payload.kind,
            url=payload.url,
            signing_secret_ref=payload.signing_secret_ref or None,
            created_by=actor_id,
        )
        try:
            db.add(row)
            db.flush()
            BuilderAuditService.record(
                db, organization_id, actor_id, "tool.create", "task_tool", row.id,
                detail={"kind": row.kind, "signed": bool(row.signing_secret_ref)},
            )
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A task tool named '{payload.name}' already exists") from exc
        db.refresh(row)
        return ToolService._to_response(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ToolResponse]:
        rows = db.query(BotBuilderTool).filter(BotBuilderTool.organization_id == organization_id).order_by(BotBuilderTool.name.asc()).all()
        return [ToolService._to_response(r) for r in rows]

    @staticmethod
    def update(db: Session, organization_id: UUID, actor_id: UUID, tool_id: UUID, payload: ToolUpdate) -> ToolResponse:
        row = ToolService._get(db, organization_id, tool_id)
        data = payload.model_dump(exclude_unset=True)
        if "url" in data:
            if row.kind != "webhook":
                raise BadRequestError("Only a webhook tool has a URL")
            if not data["url"]:
                raise BadRequestError("A webhook needs a URL")
            assert_public_webhook_url(data["url"])
            row.url = data["url"]
        for field in ("name", "description", "status"):
            if field in data and data[field] is not None:
                setattr(row, field, data[field])
        if "signing_secret_ref" in data:
            row.signing_secret_ref = data["signing_secret_ref"] or None
        try:
            BuilderAuditService.record(
                db, organization_id, actor_id, "tool.update", "task_tool", row.id,
                detail={"fields": sorted(k for k in data if k != "signing_secret_ref"), "status": row.status},
            )
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A task tool with that name already exists") from exc
        db.refresh(row)
        return ToolService._to_response(row)

    @staticmethod
    def execute(
        db: Session,
        organization_id: UUID,
        actor_id: UUID,
        tool_id: UUID,
        payload: ToolExecuteRequest,
        *,
        client=None,
    ) -> ToolExecuteResponse:
        """Execute a registered webhook tool (or dry-run). Follow-up tools are not HTTP-callable here."""
        import httpx

        started = time.monotonic()
        row = ToolService._get(db, organization_id, tool_id)
        if row.status == "disabled":
            raise BadRequestError("This task tool is turned off")
        if row.kind != "webhook":
            raise BadRequestError("Only a webhook tool can be executed over HTTP")
        if not row.url:
            raise BadRequestError("This webhook tool has no URL")
        assert_public_webhook_url(row.url)

        secret = None
        if row.signing_secret_ref:
            sections = _settings_sections(db, organization_id)
            secret = resolve_secret(sections.get("vault") or {}, row.signing_secret_ref)
            if not secret:
                raise BadRequestError(
                    f"Signing secret '{row.signing_secret_ref}' could not be resolved from the vault"
                )

        body = {
            "title": payload.title,
            "detail": payload.detail,
            "payload": payload.payload or {},
            "toolId": str(row.id),
            "toolName": row.name,
        }
        if payload.dry_run:
            BuilderAuditService.record(
                db, organization_id, actor_id, "tool.execute", "task_tool", row.id,
                detail={"dryRun": True, "title": payload.title},
            )
            BuilderRunService.record(
                db, organization_id, actor_id, "tool_execute", "task_tool", row.id,
                summary={"dryRun": True, "title": payload.title},
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            db.commit()
            return ToolExecuteResponse(status="dry_run", detail={"url": row.url, "bodyKeys": sorted(body.keys())})

        headers = {"Content-Type": "application/json", "User-Agent": "Clinicle-Intelligence-BotBuilder/1.0"}
        if secret:
            headers["X-Webhook-Secret"] = secret
            headers["X-Signing-Secret"] = secret

        owns = client is None
        http = client or httpx.Client(timeout=20.0)
        try:
            response = http.post(row.url, headers=headers, json=body)
            status = "sent" if response.status_code < 400 else "failed"
            result = ToolExecuteResponse(
                status=status,
                http_status=response.status_code,
                detail={"urlHost": urlparse(row.url).hostname},
            )
            BuilderAuditService.record(
                db, organization_id, actor_id, "tool.execute", "task_tool", row.id,
                outcome="allowed" if status == "sent" else "error",
                detail={"httpStatus": response.status_code, "title": payload.title},
            )
            BuilderRunService.record(
                db, organization_id, actor_id, "tool_execute", "task_tool", row.id,
                summary={"httpStatus": response.status_code, "title": payload.title, "status": status},
                duration_ms=int((time.monotonic() - started) * 1000),
                status="succeeded" if status == "sent" else "failed",
            )
            db.commit()
            return result
        except httpx.HTTPError as exc:
            BuilderAuditService.record(
                db, organization_id, actor_id, "tool.execute", "task_tool", row.id,
                outcome="error", detail={"error": type(exc).__name__, "title": payload.title}, commit=True,
            )
            return ToolExecuteResponse(status="failed", detail={"error": type(exc).__name__})
        finally:
            if owns:
                http.close()

    @staticmethod
    def delete(db: Session, organization_id: UUID, actor_id: UUID, tool_id: UUID) -> None:
        row = ToolService._get(db, organization_id, tool_id)
        tool_key = str(row.id)
        for cfg in (
            db.query(BotBuilderBotConfig)
            .filter(BotBuilderBotConfig.organization_id == organization_id, BotBuilderBotConfig.status.in_(("draft", "published")))
            .all()
        ):
            ids = ((cfg.config or {}).get("capabilities", {}).get("taskExecution", {}) or {}).get("toolIds", [])
            if tool_key in ids:
                raise ConflictError("A bot configuration still uses this tool. Turn it off instead of deleting it.")
        BuilderAuditService.record(db, organization_id, actor_id, "tool.delete", "task_tool", row.id)
        db.delete(row)
        db.commit()


#********************************************************************************
# Semantic / meaning
#********************************************************************************
class SemanticService:
    @staticmethod
    def _approved_mapping(db: Session, organization_id: UUID, set_key: UUID) -> Optional[BotBuilderSqlMappingSet]:
        return (
            db.query(BotBuilderSqlMappingSet)
            .filter(
                BotBuilderSqlMappingSet.organization_id == organization_id,
                BotBuilderSqlMappingSet.set_key == set_key,
                BotBuilderSqlMappingSet.status == "approved",
            )
            .order_by(BotBuilderSqlMappingSet.version.desc())
            .first()
        )

    @staticmethod
    def _issues(db: Session, organization_id: UUID, row: BotBuilderSemanticDefinition) -> List[Dict[str, str]]:
        """Checks a definition against the approved mapping set it is bound to (and other metrics for ratios)."""
        issues: List[Dict[str, str]] = []
        definition = row.definition or {}
        mapping: Optional[BotBuilderSqlMappingSet] = None
        if row.mapping_set_key:
            mapping = SemanticService._approved_mapping(db, organization_id, row.mapping_set_key)
            if mapping is None:
                issues.append({"level": "error", "path": "mappingSetKey", "message": "The mapping set has no approved version."})
        elif row.kind in ("metric", "entity", "value"):
            issues.append({"level": "warning", "path": "mappingSetKey", "message": "Not bound to a mapping set yet."})

        if mapping is not None and row.kind in ("metric", "entity", "value"):
            objects = {o["name"].lower(): o for o in (mapping.definition or {}).get("objects", [])}
            target = objects.get(str(definition.get("object", "")).lower())
            if target is None:
                issues.append({"level": "error", "path": "definition.object", "message": f"{definition.get('object')} is not in the approved mapping set."})
            else:
                columns = {c["name"].lower() for c in target.get("columns", [])}
                refs: List[str] = []
                if definition.get("column"):
                    refs.append(definition["column"])
                if definition.get("key"):
                    refs.append(definition["key"])
                refs.extend(f["column"] for f in definition.get("filters", []) or [])
                for column in refs:
                    if column.lower() not in columns:
                        issues.append({"level": "error", "path": "definition", "message": f"Column {column} is not in {target['name']}."})

        if row.kind == "metric" and definition.get("aggregation") == "ratio":
            for ref in (definition.get("numerator"), definition.get("denominator")):
                exists = (
                    db.query(BotBuilderSemanticDefinition.id)
                    .filter(
                        BotBuilderSemanticDefinition.organization_id == organization_id,
                        BotBuilderSemanticDefinition.def_key == ref,
                        BotBuilderSemanticDefinition.kind == "metric",
                        BotBuilderSemanticDefinition.status == "approved",
                    )
                    .first()
                )
                if ref == row.def_key:
                    issues.append({"level": "error", "path": "definition", "message": "A ratio cannot reference itself."})
                elif not exists:
                    issues.append({"level": "error", "path": "definition", "message": f"Metric {ref} has no approved version."})
        return issues

    @staticmethod
    def _to_response(db: Session, organization_id: UUID, row: BotBuilderSemanticDefinition) -> SemanticResponse:
        issues = SemanticService._issues(db, organization_id, row) if row.status == "draft" else []
        return SemanticResponse(
            id=row.id,
            def_key=row.def_key,
            version=row.version,
            kind=row.kind,
            name=row.name,
            description=row.description or "",
            mapping_set_key=row.mapping_set_key,
            definition=row.definition or {},
            status=row.status,
            issues=issues,
            created_by=row.created_by,
            created_at=row.created_at,
            approved_by=row.approved_by,
            approved_at=row.approved_at,
        )

    @staticmethod
    def _get(db: Session, organization_id: UUID, definition_id: UUID) -> BotBuilderSemanticDefinition:
        row = (
            db.query(BotBuilderSemanticDefinition)
            .filter(BotBuilderSemanticDefinition.id == definition_id, BotBuilderSemanticDefinition.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Meaning definition not found")
        return row

    @staticmethod
    def _latest(db: Session, organization_id: UUID, def_key: str) -> Optional[BotBuilderSemanticDefinition]:
        return (
            db.query(BotBuilderSemanticDefinition)
            .filter(BotBuilderSemanticDefinition.organization_id == organization_id, BotBuilderSemanticDefinition.def_key == def_key)
            .order_by(BotBuilderSemanticDefinition.version.desc())
            .first()
        )

    @staticmethod
    def _validated(kind: str, raw: Dict[str, Any]) -> Dict[str, Any]:
        try:
            return parse_semantic_definition(kind, raw)
        except PydanticValidationError as exc:
            raise BadRequestError(f"The definition is invalid: {format_pydantic_error(exc)}") from exc

    @staticmethod
    def _check_mapping_exists(db: Session, organization_id: UUID, set_key: Optional[UUID]) -> None:
        if set_key is None:
            return
        found = (
            db.query(BotBuilderSqlMappingSet.id)
            .filter(BotBuilderSqlMappingSet.organization_id == organization_id, BotBuilderSqlMappingSet.set_key == set_key)
            .first()
        )
        if not found:
            raise NotFoundError("Mapping set not found")

    @staticmethod
    def create(db: Session, organization_id: UUID, actor_id: UUID, payload: SemanticCreate) -> SemanticResponse:
        if SemanticService._latest(db, organization_id, payload.def_key):
            raise ConflictError(f"A definition with key '{payload.def_key}' already exists")
        SemanticService._check_mapping_exists(db, organization_id, payload.mapping_set_key)
        row = BotBuilderSemanticDefinition(
            organization_id=organization_id,
            def_key=payload.def_key,
            version=1,
            kind=payload.kind,
            name=payload.name,
            description=payload.description,
            mapping_set_key=payload.mapping_set_key,
            definition=SemanticService._validated(payload.kind, payload.definition),
            status="draft",
            created_by=actor_id,
        )
        db.add(row)
        BuilderAuditService.record(
            db, organization_id, actor_id, "semantic.save", "semantic_definition", payload.def_key,
            detail={"kind": payload.kind, "version": 1},
        )
        db.commit()
        db.refresh(row)
        return SemanticService._to_response(db, organization_id, row)

    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        kind: Optional[str] = None,
        status: Optional[str] = None,
        include_history: bool = False,
    ) -> List[SemanticResponse]:
        if kind is not None and kind not in SEMANTIC_KINDS:
            raise BadRequestError("Invalid kind")
        query = db.query(BotBuilderSemanticDefinition).filter(BotBuilderSemanticDefinition.organization_id == organization_id)
        if kind:
            query = query.filter(BotBuilderSemanticDefinition.kind == kind)
        rows = query.order_by(BotBuilderSemanticDefinition.def_key.asc(), BotBuilderSemanticDefinition.version.desc()).limit(1000).all()
        if not include_history:
            seen: set = set()
            latest = []
            for r in rows:
                if r.def_key in seen:
                    continue
                seen.add(r.def_key)
                latest.append(r)
            rows = latest
        if status:
            rows = [r for r in rows if r.status == status]
        return [SemanticService._to_response(db, organization_id, r) for r in rows]

    @staticmethod
    def update(
        db: Session, organization_id: UUID, actor_id: UUID, definition_id: UUID, payload: SemanticUpdate
    ) -> SemanticResponse:
        row = SemanticService._get(db, organization_id, definition_id)
        latest = SemanticService._latest(db, organization_id, row.def_key)
        if latest is None or latest.id != row.id:
            raise ConflictError("Only the newest version of a definition can be changed")
        data = payload.model_dump(exclude_unset=True)
        if "mapping_set_key" in data:
            SemanticService._check_mapping_exists(db, organization_id, data["mapping_set_key"])
        if row.status != "draft":
            row = BotBuilderSemanticDefinition(
                organization_id=organization_id,
                def_key=row.def_key,
                version=row.version + 1,
                kind=row.kind,
                name=row.name,
                description=row.description,
                mapping_set_key=row.mapping_set_key,
                definition=copy.deepcopy(row.definition),
                status="draft",
            )
            db.add(row)
        if data.get("name") is not None:
            row.name = data["name"]
        if data.get("description") is not None:
            row.description = data["description"]
        if "mapping_set_key" in data:
            row.mapping_set_key = data["mapping_set_key"]
        if data.get("definition") is not None:
            row.definition = SemanticService._validated(row.kind, data["definition"])
        row.created_by = actor_id
        BuilderAuditService.record(
            db, organization_id, actor_id, "semantic.save", "semantic_definition", row.def_key,
            detail={"kind": row.kind, "version": row.version},
        )
        db.commit()
        db.refresh(row)
        return SemanticService._to_response(db, organization_id, row)

    @staticmethod
    def approve(db: Session, organization_id: UUID, actor_id: UUID, definition_id: UUID) -> SemanticResponse:
        row = SemanticService._get(db, organization_id, definition_id)
        latest = SemanticService._latest(db, organization_id, row.def_key)
        if latest is None or latest.id != row.id or row.status != "draft":
            raise ConflictError("Only a draft definition can be approved")
        issues = SemanticService._issues(db, organization_id, row)
        if has_errors(issues):
            BuilderAuditService.record(
                db, organization_id, actor_id, "semantic.approve", "semantic_definition", row.def_key,
                outcome="denied", detail={"version": row.version, "errors": sum(1 for i in issues if i["level"] == "error")}, commit=True,
            )
            raise BadRequestError("Fix the definition errors before approving: " + issues[0]["message"])
        for previous in (
            db.query(BotBuilderSemanticDefinition)
            .filter(
                BotBuilderSemanticDefinition.organization_id == organization_id,
                BotBuilderSemanticDefinition.def_key == row.def_key,
                BotBuilderSemanticDefinition.status == "approved",
            )
            .all()
        ):
            previous.status = "retired"
        row.status = "approved"
        row.approved_by = actor_id
        row.approved_at = datetime.now(timezone.utc)
        BuilderAuditService.record(
            db, organization_id, actor_id, "semantic.approve", "semantic_definition", row.def_key,
            detail={"kind": row.kind, "version": row.version},
        )
        db.commit()
        db.refresh(row)
        return SemanticService._to_response(db, organization_id, row)

    @staticmethod
    def retire(db: Session, organization_id: UUID, actor_id: UUID, definition_id: UUID) -> SemanticResponse:
        row = SemanticService._get(db, organization_id, definition_id)
        if row.status != "approved":
            raise ConflictError("Only an approved definition can be retired")
        if row.kind == "metric":
            dependants = (
                db.query(BotBuilderSemanticDefinition)
                .filter(
                    BotBuilderSemanticDefinition.organization_id == organization_id,
                    BotBuilderSemanticDefinition.kind == "metric",
                    BotBuilderSemanticDefinition.status == "approved",
                )
                .all()
            )
            names = [
                d.def_key
                for d in dependants
                if d.def_key != row.def_key and row.def_key in ((d.definition or {}).get("numerator"), (d.definition or {}).get("denominator"))
            ]
            if names:
                raise ConflictError(f"Ratio metrics still use this metric: {', '.join(sorted(names))}")
        row.status = "retired"
        BuilderAuditService.record(
            db, organization_id, actor_id, "semantic.retire", "semantic_definition", row.def_key,
            detail={"kind": row.kind, "version": row.version},
        )
        db.commit()
        db.refresh(row)
        return SemanticService._to_response(db, organization_id, row)


#********************************************************************************
# Templates
#********************************************************************************
def _parse_config(raw: Dict[str, Any]) -> BotCapabilityConfig:
    try:
        return BotCapabilityConfig.model_validate(raw)
    except PydanticValidationError as exc:
        raise BadRequestError(f"The configuration does not match the capability contract: {format_pydantic_error(exc)}") from exc


class TemplateService:
    @staticmethod
    def _to_response(row: BotBuilderTemplate) -> TemplateResponse:
        return TemplateResponse.model_validate(row)

    @staticmethod
    def _get(db: Session, organization_id: UUID, template_id: UUID) -> BotBuilderTemplate:
        row = (
            db.query(BotBuilderTemplate)
            .filter(BotBuilderTemplate.id == template_id, BotBuilderTemplate.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Template not found")
        return row

    @staticmethod
    def create(db: Session, organization_id: UUID, actor_id: UUID, payload: TemplateCreate) -> TemplateResponse:
        config = _parse_config(payload.config) if payload.config is not None else default_capability_config(payload.bot_type)
        config.bot_type = payload.bot_type  # type: ignore[assignment]
        row = BotBuilderTemplate(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            bot_type=payload.bot_type,
            config=config_to_dict(config),
            created_by=actor_id,
        )
        try:
            db.add(row)
            db.flush()
            BuilderAuditService.record(db, organization_id, actor_id, "template.create", "template", row.id, detail={"botType": row.bot_type})
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A template named '{payload.name}' already exists") from exc
        db.refresh(row)
        return TemplateService._to_response(row)

    @staticmethod
    def list(db: Session, organization_id: UUID, include_archived: bool = False) -> List[TemplateResponse]:
        query = db.query(BotBuilderTemplate).filter(BotBuilderTemplate.organization_id == organization_id)
        if not include_archived:
            query = query.filter(BotBuilderTemplate.status == "active")
        return [TemplateService._to_response(r) for r in query.order_by(BotBuilderTemplate.name.asc()).all()]

    @staticmethod
    def update(db: Session, organization_id: UUID, actor_id: UUID, template_id: UUID, payload: TemplateUpdate) -> TemplateResponse:
        row = TemplateService._get(db, organization_id, template_id)
        data = payload.model_dump(exclude_unset=True)
        for field in ("name", "description", "status"):
            if data.get(field) is not None:
                setattr(row, field, data[field])
        if data.get("config") is not None:
            config = _parse_config(data["config"])
            config.bot_type = row.bot_type  # type: ignore[assignment]
            row.config = config_to_dict(config)
        try:
            BuilderAuditService.record(db, organization_id, actor_id, "template.update", "template", row.id, detail={"status": row.status})
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A template with that name already exists") from exc
        db.refresh(row)
        return TemplateService._to_response(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, actor_id: UUID, template_id: UUID) -> None:
        row = TemplateService._get(db, organization_id, template_id)
        BuilderAuditService.record(db, organization_id, actor_id, "template.delete", "template", row.id)
        db.delete(row)
        db.commit()


#********************************************************************************
# Bots (capability configs)
#********************************************************************************
class BotService:
    @staticmethod
    def types(db: Session, organization_id: UUID, is_admin: bool) -> BotTypesResponse:
        modes = PolicyService.modes(db, organization_id)
        infos = [
            BotTypeInfo(
                key=bot_type,
                default_config=config_to_dict(apply_policy_defaults(default_capability_config(bot_type), modes, can_manage=is_admin)),
            )
            for bot_type in BOT_TYPES
        ]
        return BotTypesResponse(
            bot_types=infos,
            capabilities=CAPABILITY_TYPES,
            policy_modes=list(POLICY_MODES),
            policy=PolicyService.view(db, organization_id, is_admin),
        )

    #---------------------------------
    # Helpers
    #---------------------------------
    @staticmethod
    def _agent(db: Session, organization_id: UUID, agent_id: UUID):
        # Only the columns the builder needs, so agent settings columns can evolve independently.
        row = (
            db.query(Agent.id, Agent.name, Agent.description)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Agent not found")
        return row

    @staticmethod
    def _version_response(row: BotBuilderBotConfig) -> ConfigVersionResponse:
        return ConfigVersionResponse(
            agent_id=row.agent_id,
            version=row.version,
            status=row.status,
            bot_type=row.bot_type,
            config=row.config or {},
            config_hash=row.config_hash,
            issues=row.validation,
            validated_at=row.validated_at,
            note=row.note or "",
            created_by=row.created_by,
            created_at=row.created_at,
            published_by=row.published_by,
            published_at=row.published_at,
        )

    @staticmethod
    def _draft(db: Session, organization_id: UUID, agent_id: UUID) -> Optional[BotBuilderBotConfig]:
        return (
            db.query(BotBuilderBotConfig)
            .filter(
                BotBuilderBotConfig.organization_id == organization_id,
                BotBuilderBotConfig.agent_id == agent_id,
                BotBuilderBotConfig.status == "draft",
            )
            .order_by(BotBuilderBotConfig.version.desc())
            .first()
        )

    @staticmethod
    def _publication(db: Session, organization_id: UUID, agent_id: UUID) -> Optional[BotBuilderPublication]:
        return (
            db.query(BotBuilderPublication)
            .filter(BotBuilderPublication.organization_id == organization_id, BotBuilderPublication.agent_id == agent_id)
            .first()
        )

    @staticmethod
    def _version_row(db: Session, organization_id: UUID, agent_id: UUID, version: int) -> Optional[BotBuilderBotConfig]:
        return (
            db.query(BotBuilderBotConfig)
            .filter(
                BotBuilderBotConfig.organization_id == organization_id,
                BotBuilderBotConfig.agent_id == agent_id,
                BotBuilderBotConfig.version == version,
            )
            .first()
        )

    @staticmethod
    def _next_version(db: Session, organization_id: UUID, agent_id: UUID) -> int:
        current = (
            db.query(func.max(BotBuilderBotConfig.version))
            .filter(BotBuilderBotConfig.organization_id == organization_id, BotBuilderBotConfig.agent_id == agent_id)
            .scalar()
        )
        return (current or 0) + 1

    @staticmethod
    def _published_config(db: Session, organization_id: UUID, agent_id: UUID) -> Optional[Dict[str, Any]]:
        pub = BotService._publication(db, organization_id, agent_id)
        if pub is None or pub.state != "active":
            return None
        row = BotService._version_row(db, organization_id, agent_id, pub.version)
        return row.config if row else None

    @staticmethod
    def _sources(db: Session, organization_id: UUID) -> ValidationSources:
        agents = db.query(Agent.id, Agent.name).filter(Agent.organization_id == organization_id).all()
        publications = {
            p.agent_id: p
            for p in db.query(BotBuilderPublication).filter(
                BotBuilderPublication.organization_id == organization_id, BotBuilderPublication.state == "active"
            )
        }
        published: Dict[str, BotCapabilityConfig] = {}
        for agent_id, pub in publications.items():
            row = BotService._version_row(db, organization_id, agent_id, pub.version)
            if row:
                try:
                    published[str(agent_id)] = BotCapabilityConfig.model_validate(row.config)
                except PydanticValidationError:
                    continue
        approved: Dict[str, Dict[str, Any]] = {}
        for r in (
            db.query(BotBuilderSqlMappingSet)
            .filter(BotBuilderSqlMappingSet.organization_id == organization_id, BotBuilderSqlMappingSet.status == "approved")
            .all()
        ):
            approved[str(r.set_key)] = {
                "name": r.name,
                "connector_id": str(r.connector_id),
                "objects": mapping_object_names(r.definition or {}),
            }
        connectors = {
            str(c.id): {
                "name": c.name,
                "disabled": c.status == "disabled",
                "has_credential": bool(c.credential_ref),
                "max_rows": c.max_rows,
                "timeout_ms": c.timeout_ms,
                "tier": c.tier,
            }
            for c in db.query(BotBuilderSqlConnector).filter(BotBuilderSqlConnector.organization_id == organization_id)
        }
        tools = {
            str(t.id): {"name": t.name, "disabled": t.status == "disabled"}
            for t in db.query(BotBuilderTool).filter(BotBuilderTool.organization_id == organization_id)
        }
        return ValidationSources(
            agent_ids={str(a.id) for a in agents},
            agent_names={str(a.id): a.name for a in agents},
            published=lambda agent_id: published.get(agent_id),
            team_ids={str(t.id) for t in db.query(IntelligenceTeam.id).filter(IntelligenceTeam.organization_id == organization_id)},
            knowledge_bases={
                str(k.id): k.name for k in db.query(KnowledgeBase.id, KnowledgeBase.name).filter(KnowledgeBase.organization_id == organization_id)
            },
            approved_mapping_sets=approved,
            connectors=connectors,
            tools=tools,
        )

    @staticmethod
    def _issues_for(
        db: Session, organization_id: UUID, agent_id: UUID, config: BotCapabilityConfig, is_admin: bool
    ) -> List[Dict[str, str]]:
        sources = BotService._sources(db, organization_id)
        issues = validate_capability_config(sources, str(agent_id), config)
        issues.extend(policy_issues(config, PolicyService.modes(db, organization_id), can_manage=is_admin))
        return issues

    #---------------------------------
    # Reads
    #---------------------------------
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[BotSummary]:
        agents = (
            db.query(Agent.id, Agent.name, Agent.description)
            .filter(Agent.organization_id == organization_id)
            .order_by(Agent.name.asc())
            .all()
        )
        publications = {p.agent_id: p for p in db.query(BotBuilderPublication).filter(BotBuilderPublication.organization_id == organization_id)}
        configs = db.query(BotBuilderBotConfig).filter(BotBuilderBotConfig.organization_id == organization_id).all()
        by_key = {(c.agent_id, c.version): c for c in configs}
        drafts = {c.agent_id: c for c in configs if c.status == "draft"}
        summaries: List[BotSummary] = []
        for agent in agents:
            pub = publications.get(agent.id)
            draft = drafts.get(agent.id)
            published_row = by_key.get((agent.id, pub.version)) if pub else None
            shown = published_row or draft
            summaries.append(
                BotSummary(
                    id=agent.id,
                    name=agent.name,
                    description=agent.description,
                    bot_type=shown.bot_type if shown else None,
                    published_version=pub.version if pub else None,
                    state=pub.state if pub else None,
                    draft_version=draft.version if draft else None,
                    orchestrator_id=(shown.config or {}).get("orchestratorId") if shown else None,
                )
            )
        return summaries

    @staticmethod
    def detail(db: Session, organization_id: UUID, agent_id: UUID) -> BotDetail:
        agent = BotService._agent(db, organization_id, agent_id)
        pub = BotService._publication(db, organization_id, agent_id)
        rows = (
            db.query(BotBuilderBotConfig)
            .filter(BotBuilderBotConfig.organization_id == organization_id, BotBuilderBotConfig.agent_id == agent_id)
            .order_by(BotBuilderBotConfig.version.desc())
            .limit(100)
            .all()
        )
        draft = next((r for r in rows if r.status == "draft"), None)
        published_row = next((r for r in rows if pub and r.version == pub.version), None)
        shown = published_row or draft
        return BotDetail(
            id=agent.id,
            name=agent.name,
            description=agent.description,
            bot_type=shown.bot_type if shown else None,
            published_version=pub.version if pub else None,
            state=pub.state if pub else None,
            draft_version=draft.version if draft else None,
            orchestrator_id=(shown.config or {}).get("orchestratorId") if shown else None,
            draft=BotService._version_response(draft) if draft else None,
            published=BotService._version_response(published_row) if published_row else None,
            versions=[BotService._version_response(r) for r in rows],
        )

    #---------------------------------
    # Draft lifecycle
    #---------------------------------
    @staticmethod
    def _assert_base(db: Session, organization_id: UUID, agent_id: UUID, base_version: Optional[int], *, check: bool) -> None:
        if not check:
            return
        pub = BotService._publication(db, organization_id, agent_id)
        if (pub.version if pub else None) != base_version:
            raise ConflictError("This bot changed since you opened it. Reload it to see the current version.")

    @staticmethod
    def save_draft(
        db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID, payload: DraftSave, *, check_base: bool
    ) -> ConfigVersionResponse:
        BotService._agent(db, organization_id, agent_id)
        config = _parse_config(payload.config)
        BotService._assert_base(db, organization_id, agent_id, payload.base_version, check=check_base)
        digest = config_hash(config)
        draft = BotService._draft(db, organization_id, agent_id)
        if draft:
            draft.config = config_to_dict(config)
            draft.config_hash = digest
            draft.bot_type = config.bot_type
            draft.validation = None
            draft.validated_at = None
            draft.note = payload.note[:500]
            draft.created_by = actor_id
            draft.created_at = datetime.now(timezone.utc)
        else:
            draft = BotBuilderBotConfig(
                organization_id=organization_id,
                agent_id=agent_id,
                version=BotService._next_version(db, organization_id, agent_id),
                status="draft",
                bot_type=config.bot_type,
                config=config_to_dict(config),
                config_hash=digest,
                note=payload.note[:500],
                created_by=actor_id,
            )
            db.add(draft)
        db.flush()
        BuilderAuditService.record(
            db, organization_id, actor_id, "bot.draft.save", "bot", agent_id,
            detail={"version": draft.version, "hash": digest},
        )
        db.commit()
        db.refresh(draft)
        return BotService._version_response(draft)

    @staticmethod
    def discard_draft(db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID) -> bool:
        BotService._agent(db, organization_id, agent_id)
        draft = BotService._draft(db, organization_id, agent_id)
        if not draft:
            return False
        BuilderAuditService.record(db, organization_id, actor_id, "bot.draft.discard", "bot", agent_id, detail={"version": draft.version})
        db.delete(draft)
        db.commit()
        return True

    @staticmethod
    def validate(db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID, is_admin: bool) -> ConfigVersionResponse:
        started = time.monotonic()
        BotService._agent(db, organization_id, agent_id)
        draft = BotService._draft(db, organization_id, agent_id)
        if not draft:
            raise NotFoundError("This bot has no draft to validate")
        config = _parse_config(draft.config)
        issues = BotService._issues_for(db, organization_id, agent_id, config, is_admin)
        draft.validation = issues
        draft.validated_at = datetime.now(timezone.utc)
        errors = sum(1 for i in issues if i["level"] == "error")
        warnings = len(issues) - errors
        BuilderAuditService.record(
            db, organization_id, actor_id, "bot.validate", "bot", agent_id,
            outcome="denied" if errors else "allowed",
            detail={"version": draft.version, "errors": errors, "warnings": warnings},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "bot_validation", "bot", agent_id,
            status="failed" if errors else "succeeded",
            summary={"version": draft.version, "errors": errors, "warnings": warnings},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        db.refresh(draft)
        return BotService._version_response(draft)

    @staticmethod
    def _publish_row(
        db: Session,
        organization_id: UUID,
        actor_id: UUID,
        agent_id: UUID,
        row: BotBuilderBotConfig,
        is_admin: bool,
        action: str,
    ) -> ConfigVersionResponse:
        started = time.monotonic()
        config = _parse_config(row.config)
        issues = BotService._issues_for(db, organization_id, agent_id, config, is_admin)
        errors = [i for i in issues if i["level"] == "error"]
        if errors:
            row.validation = issues
            row.validated_at = datetime.now(timezone.utc)
            BuilderAuditService.record(
                db, organization_id, actor_id, action, "bot", agent_id,
                outcome="denied", detail={"version": row.version, "errors": len(errors)},
            )
            BuilderRunService.record(
                db, organization_id, actor_id, "bot_publish", "bot", agent_id,
                status="failed", summary={"version": row.version, "errors": len(errors)},
            )
            db.commit()
            raise BadRequestError(f"Fix {len(errors)} configuration error(s) before publishing: {errors[0]['message']}")
        now = datetime.now(timezone.utc)
        for previous in (
            db.query(BotBuilderBotConfig)
            .filter(
                BotBuilderBotConfig.organization_id == organization_id,
                BotBuilderBotConfig.agent_id == agent_id,
                BotBuilderBotConfig.status == "published",
            )
            .all()
        ):
            previous.status = "superseded"
        row.status = "published"
        row.validation = issues
        row.validated_at = now
        row.published_by = actor_id
        row.published_at = now
        pub = BotService._publication(db, organization_id, agent_id)
        if pub is None:
            db.add(
                BotBuilderPublication(
                    agent_id=agent_id, organization_id=organization_id, version=row.version, state="active", updated_by=actor_id
                )
            )
        else:
            pub.version = row.version
            pub.state = "active"
            pub.updated_by = actor_id
        BuilderAuditService.record(
            db, organization_id, actor_id, action, "bot", agent_id,
            detail={"version": row.version, "hash": row.config_hash, "warnings": len(issues)},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "bot_publish", "bot", agent_id,
            summary={"version": row.version, "warnings": len(issues)},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        db.refresh(row)
        return BotService._version_response(row)

    @staticmethod
    def publish(
        db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID, base_version: Optional[int], is_admin: bool,
        *, check_base: bool,
    ) -> ConfigVersionResponse:
        BotService._agent(db, organization_id, agent_id)
        BotService._assert_base(db, organization_id, agent_id, base_version, check=check_base)
        draft = BotService._draft(db, organization_id, agent_id)
        if not draft:
            raise NotFoundError("Save a draft before publishing")
        return BotService._publish_row(db, organization_id, actor_id, agent_id, draft, is_admin, "bot.publish")

    @staticmethod
    def rollback(
        db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID, version: int, is_admin: bool
    ) -> ConfigVersionResponse:
        """Publishes an earlier version's configuration again as a new version; history stays linear."""
        BotService._agent(db, organization_id, agent_id)
        target = BotService._version_row(db, organization_id, agent_id, version)
        if target is None or target.status not in ("published", "superseded"):
            raise NotFoundError("Only a version that was published can be restored")
        if BotService._draft(db, organization_id, agent_id):
            raise ConflictError("Publish or discard the current draft before restoring an earlier version")
        restored = BotBuilderBotConfig(
            organization_id=organization_id,
            agent_id=agent_id,
            version=BotService._next_version(db, organization_id, agent_id),
            status="draft",
            bot_type=target.bot_type,
            config=copy.deepcopy(target.config),
            config_hash=target.config_hash,
            note=f"Restored from version {version}",
            created_by=actor_id,
        )
        db.add(restored)
        db.flush()
        try:
            return BotService._publish_row(db, organization_id, actor_id, agent_id, restored, is_admin, "bot.rollback")
        except BadRequestError:
            # _publish_row committed the denial; drop the unpublished restored draft.
            db.delete(restored)
            db.commit()
            raise

    @staticmethod
    def set_state(db: Session, organization_id: UUID, actor_id: UUID, agent_id: UUID, state: str, is_admin: bool) -> BotSummary:
        BotService._agent(db, organization_id, agent_id)
        pub = BotService._publication(db, organization_id, agent_id)
        if pub is None:
            raise NotFoundError("This bot has never been published")
        if state == "active" and pub.state != "active":
            row = BotService._version_row(db, organization_id, agent_id, pub.version)
            issues = policy_issues(_parse_config(row.config), PolicyService.modes(db, organization_id), can_manage=is_admin) if row else []
            if issues:
                BuilderAuditService.record(
                    db, organization_id, actor_id, "bot.enable", "bot", agent_id,
                    outcome="denied", detail={"version": pub.version}, commit=True,
                )
                raise AuthorizationError("This bot has capabilities that require an organization admin to enable it")
        pub.state = state
        pub.updated_by = actor_id
        if state == "archived":
            draft = BotService._draft(db, organization_id, agent_id)
            if draft:
                db.delete(draft)
        action = {"active": "bot.enable", "disabled": "bot.disable", "archived": "bot.archive"}[state]
        BuilderAuditService.record(db, organization_id, actor_id, action, "bot", agent_id, detail={"version": pub.version})
        db.commit()
        return next(b for b in BotService.list(db, organization_id) if b.id == agent_id)


#********************************************************************************
# Teams + overview
#********************************************************************************
class BuilderTeamService:
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[TeamSummary]:
        teams = db.query(IntelligenceTeam).filter(IntelligenceTeam.organization_id == organization_id).order_by(IntelligenceTeam.name.asc()).all()
        counts = dict(
            db.query(IntelligenceTeamMember.team_id, func.count(IntelligenceTeamMember.id))
            .filter(IntelligenceTeamMember.organization_id == organization_id)
            .group_by(IntelligenceTeamMember.team_id)
            .all()
        )
        publications = {
            p.agent_id: p.version
            for p in db.query(BotBuilderPublication).filter(
                BotBuilderPublication.organization_id == organization_id, BotBuilderPublication.state == "active"
            )
        }
        uses: Dict[str, List[UUID]] = {}
        if publications:
            for cfg in db.query(BotBuilderBotConfig).filter(
                BotBuilderBotConfig.organization_id == organization_id, BotBuilderBotConfig.status == "published"
            ):
                if publications.get(cfg.agent_id) != cfg.version:
                    continue
                for team_id in ((cfg.config or {}).get("access", {}) or {}).get("teams", []):
                    uses.setdefault(team_id, []).append(cfg.agent_id)
        return [
            TeamSummary(
                id=t.id, name=t.name, description=t.description,
                member_count=int(counts.get(t.id, 0)), bots=uses.get(str(t.id), []),
            )
            for t in teams
        ]


class OverviewService:
    @staticmethod
    def get(db: Session, organization_id: UUID, is_admin: bool) -> OverviewResponse:
        def count(model, *filters) -> int:
            return int(db.query(func.count()).select_from(model).filter(model.organization_id == organization_id, *filters).scalar() or 0)

        counts = {
            "bots": count(Agent),
            "publishedBots": count(BotBuilderPublication, BotBuilderPublication.state == "active"),
            "connectors": count(BotBuilderSqlConnector),
            "mappingSetsApproved": count(BotBuilderSqlMappingSet, BotBuilderSqlMappingSet.status == "approved"),
            "mappingSetsDraft": count(BotBuilderSqlMappingSet, BotBuilderSqlMappingSet.status == "draft"),
            "catalogPending": count(BotBuilderCatalogProposal, BotBuilderCatalogProposal.status == "pending"),
            "meaningApproved": count(BotBuilderSemanticDefinition, BotBuilderSemanticDefinition.status == "approved"),
            "meaningDraft": count(BotBuilderSemanticDefinition, BotBuilderSemanticDefinition.status == "draft"),
            "tools": count(BotBuilderTool),
            "templates": count(BotBuilderTemplate, BotBuilderTemplate.status == "active"),
            "teams": count(IntelligenceTeam),
        }
        return OverviewResponse(counts=counts, policy=PolicyService.view(db, organization_id, is_admin))
