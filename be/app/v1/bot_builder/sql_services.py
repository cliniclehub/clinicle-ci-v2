"""SQL engine: connectors, mapping sets (draft -> approved -> retired) and catalog proposals."""

from __future__ import annotations

import copy
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import ValidationError as PydanticValidationError
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import (
    AuthorizationError,
    BadRequestError,
    ConflictError,
    NotFoundError,
)
from app.v1.bot_builder.audit_service import BuilderAuditService, BuilderRunService
from app.intelligence_runtime.providers import _settings_sections, resolve_secret
from app.v1.bot_builder.engine_schema import (
    ConnectorCreate,
    ConnectorQueryRequest,
    ConnectorQueryResponse,
    ConnectorResponse,
    ConnectorTestResponse,
    ConnectorUpdate,
    MappingApprovalResponse,
    MappingSetCreate,
    MappingSetResponse,
    MappingSetUpdate,
    ProposalAccept,
    ProposalResponse,
    SnapshotCreate,
    SnapshotResponse,
)
from app.v1.bot_builder.mssql_driver import (
    SqlTarget,
    assert_read_only_sql,
    discovered_to_catalog_objects,
    get_driver,
)
from app.v1.bot_builder.model import (
    BotBuilderCatalogProposal,
    BotBuilderCatalogSnapshot,
    BotBuilderSqlConnector,
    BotBuilderSqlMappingApproval,
    BotBuilderSqlMappingSet,
)
from app.v1.bot_builder.sql_definitions import (
    MappedObject,
    definition_to_dict,
    mapping_issues,
    mapping_object_names,
    parse_mapping_definition,
    propose_object,
    proposal_provenance,
    schema_hash,
    snapshot_fingerprint,
)

class_logger = get_logger(__name__)


def format_pydantic_error(exc: PydanticValidationError) -> str:
    parts = []
    for err in exc.errors()[:5]:
        loc = ".".join(str(p) for p in err.get("loc", ()))
        parts.append(f"{loc}: {err.get('msg', 'invalid')}" if loc else str(err.get("msg", "invalid")))
    return "; ".join(parts) or "Invalid definition"


def _parse_definition(raw: Dict[str, Any]):
    try:
        return parse_mapping_definition(raw)
    except PydanticValidationError as exc:
        raise BadRequestError(f"The mapping definition is invalid: {format_pydantic_error(exc)}") from exc


#********************************************************************************
# Connectors
#********************************************************************************
class ConnectorService:
    @staticmethod
    def _to_response(row: BotBuilderSqlConnector) -> ConnectorResponse:
        return ConnectorResponse(
            id=row.id,
            name=row.name,
            host=row.host,
            port=row.port,
            database_name=row.database_name,
            username=row.username,
            has_credential=bool(row.credential_ref),
            encrypt=row.encrypt,
            trust_server_certificate=row.trust_server_certificate,
            max_rows=row.max_rows,
            timeout_ms=row.timeout_ms,
            tier=row.tier,
            disabled=row.status == "disabled",
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def get_row(db: Session, organization_id: UUID, connector_id: UUID) -> BotBuilderSqlConnector:
        row = (
            db.query(BotBuilderSqlConnector)
            .filter(BotBuilderSqlConnector.id == connector_id, BotBuilderSqlConnector.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("SQL connection not found")
        return row

    @staticmethod
    def create(db: Session, organization_id: UUID, actor_id: UUID, is_admin: bool, payload: ConnectorCreate) -> ConnectorResponse:
        if payload.tier != "general" and not is_admin:
            raise AuthorizationError("Only an organization admin can set a finance or restricted data tier")
        row = BotBuilderSqlConnector(
            organization_id=organization_id,
            name=payload.name,
            host=payload.host,
            port=payload.port,
            database_name=payload.database_name,
            username=payload.username,
            credential_ref=payload.credential_ref or None,
            encrypt=payload.encrypt,
            trust_server_certificate=payload.trust_server_certificate,
            max_rows=payload.max_rows,
            timeout_ms=payload.timeout_ms,
            tier=payload.tier,
            created_by=actor_id,
        )
        try:
            db.add(row)
            db.flush()
            BuilderAuditService.record(
                db, organization_id, actor_id, "sql.connector.create", "sql_connector", row.id,
                detail={"tier": row.tier, "hasCredential": bool(row.credential_ref)},
            )
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A SQL connection named '{payload.name}' already exists") from exc
        db.refresh(row)
        return ConnectorService._to_response(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ConnectorResponse]:
        rows = (
            db.query(BotBuilderSqlConnector)
            .filter(BotBuilderSqlConnector.organization_id == organization_id)
            .order_by(BotBuilderSqlConnector.name.asc())
            .all()
        )
        return [ConnectorService._to_response(r) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, connector_id: UUID) -> ConnectorResponse:
        return ConnectorService._to_response(ConnectorService.get_row(db, organization_id, connector_id))

    @staticmethod
    def update(
        db: Session, organization_id: UUID, actor_id: UUID, is_admin: bool, connector_id: UUID, payload: ConnectorUpdate
    ) -> ConnectorResponse:
        row = ConnectorService.get_row(db, organization_id, connector_id)
        data = payload.model_dump(exclude_unset=True)
        new_tier = data.get("tier")
        if new_tier is not None and new_tier != row.tier:
            if not is_admin:
                raise AuthorizationError("Only an organization admin can change the data tier")
            if row.tier == "general" and new_tier != "general":
                BotBuilderMappingGuard.assert_no_self_approved(db, organization_id, row)
        for field in (
            "name", "host", "port", "database_name", "username", "encrypt", "trust_server_certificate",
            "max_rows", "timeout_ms", "tier",
        ):
            if field in data and data[field] is not None:
                setattr(row, field, data[field])
        if "credential_ref" in data:
            row.credential_ref = data["credential_ref"] or None
        if "status" in data and data["status"] is not None:
            row.status = data["status"]
        try:
            BuilderAuditService.record(
                db, organization_id, actor_id, "sql.connector.update", "sql_connector", row.id,
                detail={"fields": sorted(k for k in data if k != "credential_ref"), "tier": row.tier, "status": row.status},
            )
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A SQL connection with that name already exists") from exc
        db.refresh(row)
        return ConnectorService._to_response(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, actor_id: UUID, connector_id: UUID) -> None:
        row = ConnectorService.get_row(db, organization_id, connector_id)
        in_use = (
            db.query(BotBuilderSqlMappingSet.id)
            .filter(BotBuilderSqlMappingSet.organization_id == organization_id, BotBuilderSqlMappingSet.connector_id == row.id)
            .first()
        )
        if in_use:
            raise ConflictError("This connection has mapping sets. Turn it off instead of deleting it.")
        BuilderAuditService.record(db, organization_id, actor_id, "sql.connector.delete", "sql_connector", row.id)
        db.delete(row)
        db.commit()

    @staticmethod
    def resolve_target(db: Session, organization_id: UUID, connector: BotBuilderSqlConnector) -> SqlTarget:
        """Build a SqlTarget from the connector + vault credential_ref (tenant-scoped)."""
        if connector.status == "disabled":
            raise BadRequestError("This SQL connection is turned off")
        if not connector.credential_ref:
            raise BadRequestError("This SQL connection has no credential reference in the vault")
        sections = _settings_sections(db, organization_id)
        password = resolve_secret(sections.get("vault") or {}, connector.credential_ref)
        if not password:
            raise BadRequestError(
                f"Vault secret '{connector.credential_ref}' could not be resolved. "
                "Add an env-sourced secret in Intelligence Settings → Vault."
            )
        return SqlTarget(
            host=connector.host,
            port=int(connector.port or 1433),
            database=connector.database_name,
            username=connector.username,
            password=password,
            encrypt=bool(connector.encrypt),
            trust_server_certificate=bool(connector.trust_server_certificate),
            max_rows=int(connector.max_rows or 500),
            timeout_ms=int(connector.timeout_ms or 30_000),
        )

    @staticmethod
    def approved_object_names(db: Session, organization_id: UUID, connector_id: UUID) -> List[str]:
        names: List[str] = []
        rows = (
            db.query(BotBuilderSqlMappingSet)
            .filter(
                BotBuilderSqlMappingSet.organization_id == organization_id,
                BotBuilderSqlMappingSet.connector_id == connector_id,
                BotBuilderSqlMappingSet.status == "approved",
            )
            .all()
        )
        for row in rows:
            names.extend(mapping_object_names(row.definition or {}))
        # Unique, stable order
        return sorted({n for n in names if n})

    @staticmethod
    def test_connection(
        db: Session, organization_id: UUID, actor_id: UUID, connector_id: UUID
    ) -> ConnectorTestResponse:
        started = time.monotonic()
        connector = ConnectorService.get_row(db, organization_id, connector_id)
        target = ConnectorService.resolve_target(db, organization_id, connector)
        driver = get_driver()
        approved = ConnectorService.approved_object_names(db, organization_id, connector.id)
        try:
            version = driver.test(target, target.timeout_ms).get("serverVersion")
            checks = [
                {"id": c.id, "status": c.status, "detail": c.detail}
                for c in driver.validate(target, target.timeout_ms, approved)
            ]
            ok = all(c["status"] in ("pass", "warn", "skip") for c in checks) and not any(
                c["status"] == "fail" for c in checks
            )
            BuilderAuditService.record(
                db, organization_id, actor_id, "sql.connector.test", "sql_connector", connector.id,
                detail={"ok": ok, "serverVersion": version},
            )
            BuilderRunService.record(
                db, organization_id, actor_id, "sql_connector_test", "sql_connector", connector.id,
                summary={"ok": ok, "serverVersion": version},
                duration_ms=int((time.monotonic() - started) * 1000),
            )
            db.commit()
            return ConnectorTestResponse(server_version=version, checks=checks, ok=ok)
        except Exception as exc:  # noqa: BLE001
            BuilderAuditService.record(
                db, organization_id, actor_id, "sql.connector.test", "sql_connector", connector.id,
                outcome="error", detail={"error": str(exc)[:300]}, commit=True,
            )
            if isinstance(exc, BadRequestError):
                raise
            raise BadRequestError(f"SQL connection test failed: {exc}") from exc

    @staticmethod
    def introspect(db: Session, organization_id: UUID, actor_id: UUID, connector_id: UUID) -> List[Dict[str, Any]]:
        started = time.monotonic()
        connector = ConnectorService.get_row(db, organization_id, connector_id)
        target = ConnectorService.resolve_target(db, organization_id, connector)
        objects = get_driver().discover(target, target.timeout_ms)
        catalog = discovered_to_catalog_objects(objects)
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.connector.introspect", "sql_connector", connector.id,
            detail={"objects": len(catalog)},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "sql_introspect", "sql_connector", connector.id,
            summary={"objects": len(catalog)},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        return catalog

    @staticmethod
    def execute_query(
        db: Session,
        organization_id: UUID,
        actor_id: UUID,
        connector_id: UUID,
        payload: ConnectorQueryRequest,
    ) -> ConnectorQueryResponse:
        started = time.monotonic()
        connector = ConnectorService.get_row(db, organization_id, connector_id)
        target = ConnectorService.resolve_target(db, organization_id, connector)
        sql = assert_read_only_sql(payload.sql)
        max_rows = payload.max_rows or target.max_rows
        result = get_driver().query(
            target, sql, payload.parameters or {}, max_rows=max_rows, timeout_ms=target.timeout_ms
        )
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.connector.query", "sql_connector", connector.id,
            detail={"rows": len(result.rows), "truncated": result.truncated},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "sql_query", "sql_connector", connector.id,
            summary={"rows": len(result.rows), "truncated": result.truncated},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        return ConnectorQueryResponse(
            columns=result.columns,
            rows=result.rows,
            truncated=result.truncated,
            row_count=len(result.rows),
        )


class BotBuilderMappingGuard:
    @staticmethod
    def assert_no_self_approved(db: Session, organization_id: UUID, connector: BotBuilderSqlConnector) -> None:
        """Finance/restricted data needs a second approver: refuse a tier raise over self-approved sets."""
        rows = (
            db.query(BotBuilderSqlMappingSet)
            .filter(
                BotBuilderSqlMappingSet.organization_id == organization_id,
                BotBuilderSqlMappingSet.connector_id == connector.id,
                BotBuilderSqlMappingSet.status == "approved",
            )
            .all()
        )
        self_approved = [r for r in rows if r.approved_by is not None and r.approved_by == r.created_by]
        if self_approved:
            names = ", ".join(sorted({r.name for r in self_approved}))
            raise ConflictError(
                f"{names} was approved by the admin who proposed it. Finance and restricted data needs a "
                "second admin's approval: have another admin approve a new version first, then change the tier."
            )


#********************************************************************************
# Mapping sets
#********************************************************************************
class MappingService:
    @staticmethod
    def _to_response(row: BotBuilderSqlMappingSet, tier: str = "general") -> MappingSetResponse:
        issues: List[Dict[str, str]] = []
        try:
            issues = mapping_issues(parse_mapping_definition(row.definition or {}), tier)
        except PydanticValidationError:
            issues = [{"level": "error", "path": "definition", "message": "The stored definition is no longer valid."}]
        return MappingSetResponse(
            id=row.id,
            set_key=row.set_key,
            version=row.version,
            connector_id=row.connector_id,
            name=row.name,
            status=row.status,
            definition=row.definition or {},
            schema_hash=row.schema_hash,
            audience=row.audience or {},
            issues=issues,
            object_count=len(mapping_object_names(row.definition or {})),
            created_by=row.created_by,
            created_at=row.created_at,
            approved_by=row.approved_by,
            approved_at=row.approved_at,
        )

    @staticmethod
    def _tiers(db: Session, organization_id: UUID) -> Dict[UUID, str]:
        return {
            c.id: c.tier
            for c in db.query(BotBuilderSqlConnector).filter(BotBuilderSqlConnector.organization_id == organization_id).all()
        }

    @staticmethod
    def get_row(db: Session, organization_id: UUID, mapping_id: UUID) -> BotBuilderSqlMappingSet:
        row = (
            db.query(BotBuilderSqlMappingSet)
            .filter(BotBuilderSqlMappingSet.id == mapping_id, BotBuilderSqlMappingSet.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Mapping set not found")
        return row

    @staticmethod
    def latest_row(db: Session, organization_id: UUID, set_key: UUID) -> Optional[BotBuilderSqlMappingSet]:
        return (
            db.query(BotBuilderSqlMappingSet)
            .filter(BotBuilderSqlMappingSet.organization_id == organization_id, BotBuilderSqlMappingSet.set_key == set_key)
            .order_by(BotBuilderSqlMappingSet.version.desc())
            .first()
        )

    @staticmethod
    def approved_row(db: Session, organization_id: UUID, set_key: UUID) -> Optional[BotBuilderSqlMappingSet]:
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
    def _log(db: Session, row: BotBuilderSqlMappingSet, actor_id: UUID, action: str, note: str = "") -> None:
        db.add(
            BotBuilderSqlMappingApproval(
                organization_id=row.organization_id,
                mapping_set_id=row.id,
                set_key=row.set_key,
                version=row.version,
                action=action,
                actor_id=actor_id,
                note=note,
            )
        )

    @staticmethod
    def create(db: Session, organization_id: UUID, actor_id: UUID, payload: MappingSetCreate) -> MappingSetResponse:
        connector = ConnectorService.get_row(db, organization_id, payload.connector_id)
        if connector.status == "disabled":
            raise BadRequestError("This SQL connection is turned off")
        definition = definition_to_dict(_parse_definition(payload.definition))
        row = BotBuilderSqlMappingSet(
            organization_id=organization_id,
            connector_id=connector.id,
            name=payload.name,
            status="draft",
            version=1,
            definition=definition,
            schema_hash=schema_hash(definition),
            audience=payload.audience.model_dump(by_alias=True),
            created_by=actor_id,
        )
        db.add(row)
        db.flush()
        MappingService._log(db, row, actor_id, "propose")
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.mapping.save", "sql_mapping_set", row.set_key,
            detail={"version": 1, "objects": len(definition["objects"]), "hash": row.schema_hash},
        )
        db.commit()
        db.refresh(row)
        return MappingService._to_response(row, connector.tier)

    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        connector_id: Optional[UUID] = None,
        status: Optional[str] = None,
        include_history: bool = False,
    ) -> List[MappingSetResponse]:
        query = db.query(BotBuilderSqlMappingSet).filter(BotBuilderSqlMappingSet.organization_id == organization_id)
        if connector_id:
            query = query.filter(BotBuilderSqlMappingSet.connector_id == connector_id)
        rows = query.order_by(BotBuilderSqlMappingSet.created_at.desc(), BotBuilderSqlMappingSet.version.desc()).limit(500).all()
        if not include_history:
            seen: set = set()
            latest: List[BotBuilderSqlMappingSet] = []
            for r in sorted(rows, key=lambda x: x.version, reverse=True):
                if r.set_key in seen:
                    continue
                seen.add(r.set_key)
                latest.append(r)
            rows = sorted(latest, key=lambda x: x.created_at, reverse=True)
        if status:
            rows = [r for r in rows if r.status == status]
        tiers = MappingService._tiers(db, organization_id)
        return [MappingService._to_response(r, tiers.get(r.connector_id, "general")) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, mapping_id: UUID) -> MappingSetResponse:
        row = MappingService.get_row(db, organization_id, mapping_id)
        tier = ConnectorService.get_row(db, organization_id, row.connector_id).tier
        return MappingService._to_response(row, tier)

    @staticmethod
    def update(
        db: Session, organization_id: UUID, actor_id: UUID, mapping_id: UUID, payload: MappingSetUpdate
    ) -> MappingSetResponse:
        row = MappingService.get_row(db, organization_id, mapping_id)
        latest = MappingService.latest_row(db, organization_id, row.set_key)
        if latest is None or latest.id != row.id:
            raise ConflictError("Only the newest version of a mapping set can be changed")
        definition = definition_to_dict(_parse_definition(payload.definition)) if payload.definition is not None else None
        # A change to an approved (or retired) set opens a new draft; approval stays a separate recorded step.
        if row.status != "draft":
            row = BotBuilderSqlMappingSet(
                organization_id=organization_id,
                set_key=row.set_key,
                version=row.version + 1,
                connector_id=row.connector_id,
                name=row.name,
                status="draft",
                definition=copy.deepcopy(row.definition),
                schema_hash=row.schema_hash,
                audience=copy.deepcopy(row.audience),
                created_by=actor_id,
            )
            db.add(row)
        if payload.name is not None:
            row.name = payload.name
        if definition is not None:
            row.definition = definition
            row.schema_hash = schema_hash(definition)
        if payload.audience is not None:
            row.audience = payload.audience.model_dump(by_alias=True)
        row.created_by = actor_id
        db.flush()
        MappingService._log(db, row, actor_id, "propose")
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.mapping.save", "sql_mapping_set", row.set_key,
            detail={"version": row.version, "hash": row.schema_hash},
        )
        db.commit()
        db.refresh(row)
        tier = ConnectorService.get_row(db, organization_id, row.connector_id).tier
        return MappingService._to_response(row, tier)

    @staticmethod
    def approve(
        db: Session, organization_id: UUID, actor_id: UUID, mapping_id: UUID, note: str = ""
    ) -> MappingSetResponse:
        started = time.monotonic()
        row = MappingService.get_row(db, organization_id, mapping_id)
        latest = MappingService.latest_row(db, organization_id, row.set_key)
        if latest is None or latest.id != row.id or row.status != "draft":
            raise ConflictError("Only a draft mapping set can be approved")
        connector = ConnectorService.get_row(db, organization_id, row.connector_id)
        if connector.status == "disabled":
            raise ConflictError("This SQL connection is turned off")
        definition = _parse_definition(row.definition or {})
        if connector.tier != "general" and row.created_by is not None and row.created_by == actor_id:
            BuilderAuditService.record(
                db, organization_id, actor_id, "sql.mapping.approve", "sql_mapping_set", row.set_key,
                outcome="denied", detail={"version": row.version, "tier": connector.tier, "reason": "proposer"}, commit=True,
            )
            raise ConflictError(
                "This mapping set reads finance or restricted data, so another admin must approve it: you proposed this version."
            )
        issues = mapping_issues(definition, connector.tier)
        now = datetime.now(timezone.utc)
        for previous in (
            db.query(BotBuilderSqlMappingSet)
            .filter(
                BotBuilderSqlMappingSet.organization_id == organization_id,
                BotBuilderSqlMappingSet.set_key == row.set_key,
                BotBuilderSqlMappingSet.status == "approved",
            )
            .all()
        ):
            previous.status = "retired"
        row.status = "approved"
        row.approved_by = actor_id
        row.approved_at = now
        MappingService._log(db, row, actor_id, "approve", note)
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.mapping.approve", "sql_mapping_set", row.set_key,
            detail={"version": row.version, "hash": row.schema_hash, "warnings": len(issues)},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "mapping_approval", "sql_mapping_set", row.set_key,
            summary={"version": row.version, "objects": len(definition.objects), "warnings": len(issues)},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        db.refresh(row)
        return MappingService._to_response(row, connector.tier)

    @staticmethod
    def retire(db: Session, organization_id: UUID, actor_id: UUID, mapping_id: UUID, note: str = "") -> MappingSetResponse:
        row = MappingService.get_row(db, organization_id, mapping_id)
        if row.status != "approved":
            raise ConflictError("Only an approved mapping set can be retired")
        row.status = "retired"
        MappingService._log(db, row, actor_id, "retire", note)
        BuilderAuditService.record(
            db, organization_id, actor_id, "sql.mapping.retire", "sql_mapping_set", row.set_key,
            detail={"version": row.version},
        )
        db.commit()
        db.refresh(row)
        tier = ConnectorService.get_row(db, organization_id, row.connector_id).tier
        return MappingService._to_response(row, tier)

    @staticmethod
    def approvals(db: Session, organization_id: UUID, mapping_id: UUID) -> List[MappingApprovalResponse]:
        row = MappingService.get_row(db, organization_id, mapping_id)
        rows = (
            db.query(BotBuilderSqlMappingApproval)
            .filter(
                BotBuilderSqlMappingApproval.organization_id == organization_id,
                BotBuilderSqlMappingApproval.set_key == row.set_key,
            )
            .order_by(BotBuilderSqlMappingApproval.id.desc())
            .limit(200)
            .all()
        )
        return [MappingApprovalResponse.model_validate(r) for r in rows]


#********************************************************************************
# Catalog
#********************************************************************************
class CatalogService:
    @staticmethod
    def _proposal(row: BotBuilderCatalogProposal) -> ProposalResponse:
        return ProposalResponse.model_validate(row)

    @staticmethod
    def create_live_snapshot(db: Session, organization_id: UUID, actor_id: UUID, connector_id: UUID) -> SnapshotResponse:
        """Introspect SQL Server over the live driver and store a catalog snapshot."""
        from app.v1.bot_builder.engine_schema import CatalogObject

        objects = ConnectorService.introspect(db, organization_id, actor_id, connector_id)
        usable = [o for o in objects if o.get("columns")]
        if not usable:
            raise BadRequestError("Live introspection returned no tables or views for this login")
        if len(usable) > 300:
            usable = usable[:300]
        payload = SnapshotCreate(
            connector_id=connector_id,
            objects=[CatalogObject.model_validate(o) for o in usable],
        )
        return CatalogService.create_snapshot(db, organization_id, actor_id, payload)

    @staticmethod
    def create_snapshot(db: Session, organization_id: UUID, actor_id: UUID, payload: SnapshotCreate) -> SnapshotResponse:
        started = time.monotonic()
        connector = ConnectorService.get_row(db, organization_id, payload.connector_id)
        objects = [o.model_dump(by_alias=True) for o in payload.objects]
        names = [o["name"].lower() for o in objects]
        if len(set(names)) != len(names):
            raise BadRequestError("An object is listed twice in the snapshot")
        fingerprint = snapshot_fingerprint(objects)
        previous = (
            db.query(BotBuilderCatalogSnapshot)
            .filter(
                BotBuilderCatalogSnapshot.organization_id == organization_id,
                BotBuilderCatalogSnapshot.connector_id == connector.id,
            )
            .order_by(BotBuilderCatalogSnapshot.taken_at.desc())
            .first()
        )
        changed = previous is None or previous.fingerprint != fingerprint
        snapshot = BotBuilderCatalogSnapshot(
            organization_id=organization_id,
            connector_id=connector.id,
            fingerprint=fingerprint,
            objects=objects,
            object_count=len(objects),
            taken_by=actor_id,
        )
        db.add(snapshot)
        db.flush()

        pending = {
            p.object_name.lower()
            for p in db.query(BotBuilderCatalogProposal).filter(
                BotBuilderCatalogProposal.organization_id == organization_id,
                BotBuilderCatalogProposal.connector_id == connector.id,
                BotBuilderCatalogProposal.status == "pending",
            )
        }
        created = 0
        for obj in objects:
            if obj["name"].lower() in pending:
                continue
            db.add(
                BotBuilderCatalogProposal(
                    organization_id=organization_id,
                    snapshot_id=snapshot.id,
                    connector_id=connector.id,
                    object_name=obj["name"],
                    payload=propose_object(obj),
                    provenance=proposal_provenance(str(connector.id), str(snapshot.id)),
                )
            )
            created += 1
        BuilderAuditService.record(
            db, organization_id, actor_id, "catalog.snapshot", "sql_connector", connector.id,
            detail={"objects": len(objects), "changed": changed, "proposals": created, "fingerprint": fingerprint},
        )
        BuilderRunService.record(
            db, organization_id, actor_id, "catalog_scan", "sql_connector", connector.id,
            summary={"objects": len(objects), "changed": changed, "proposals": created},
            duration_ms=int((time.monotonic() - started) * 1000),
        )
        db.commit()
        db.refresh(snapshot)
        return SnapshotResponse(
            id=snapshot.id,
            connector_id=snapshot.connector_id,
            fingerprint=snapshot.fingerprint,
            object_count=snapshot.object_count,
            changed=changed,
            proposals_created=created,
            taken_by=snapshot.taken_by,
            taken_at=snapshot.taken_at,
        )

    @staticmethod
    def list_snapshots(db: Session, organization_id: UUID, connector_id: Optional[UUID] = None) -> List[SnapshotResponse]:
        query = db.query(BotBuilderCatalogSnapshot).filter(BotBuilderCatalogSnapshot.organization_id == organization_id)
        if connector_id:
            query = query.filter(BotBuilderCatalogSnapshot.connector_id == connector_id)
        rows = query.order_by(BotBuilderCatalogSnapshot.taken_at.desc()).limit(100).all()
        return [
            SnapshotResponse(
                id=r.id, connector_id=r.connector_id, fingerprint=r.fingerprint,
                object_count=r.object_count, taken_by=r.taken_by, taken_at=r.taken_at,
            )
            for r in rows
        ]

    @staticmethod
    def list_proposals(
        db: Session,
        organization_id: UUID,
        *,
        status: Optional[str] = None,
        snapshot_id: Optional[UUID] = None,
        connector_id: Optional[UUID] = None,
    ) -> List[ProposalResponse]:
        if status is not None and status not in ("pending", "accepted", "rejected"):
            raise BadRequestError("Invalid status")
        query = db.query(BotBuilderCatalogProposal).filter(BotBuilderCatalogProposal.organization_id == organization_id)
        if status:
            query = query.filter(BotBuilderCatalogProposal.status == status)
        if snapshot_id:
            query = query.filter(BotBuilderCatalogProposal.snapshot_id == snapshot_id)
        if connector_id:
            query = query.filter(BotBuilderCatalogProposal.connector_id == connector_id)
        rows = query.order_by(BotBuilderCatalogProposal.created_at.desc()).limit(500).all()
        return [CatalogService._proposal(r) for r in rows]

    @staticmethod
    def _get_pending(db: Session, organization_id: UUID, proposal_id: UUID) -> BotBuilderCatalogProposal:
        row = (
            db.query(BotBuilderCatalogProposal)
            .filter(BotBuilderCatalogProposal.id == proposal_id, BotBuilderCatalogProposal.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Catalog proposal not found")
        if row.status != "pending":
            raise ConflictError("This proposal was already reviewed")
        return row

    @staticmethod
    def accept(
        db: Session, organization_id: UUID, actor_id: UUID, proposal_id: UUID, body: ProposalAccept
    ) -> ProposalResponse:
        proposal = CatalogService._get_pending(db, organization_id, proposal_id)
        raw_object = body.payload if body.payload is not None else proposal.payload
        try:
            mapped = MappedObject.model_validate(raw_object).model_dump(by_alias=True, mode="json", exclude_none=True)
        except PydanticValidationError as exc:
            raise BadRequestError(f"The proposed object is invalid: {format_pydantic_error(exc)}") from exc

        if body.mapping_set_key:
            latest = MappingService.latest_row(db, organization_id, body.mapping_set_key)
            if latest is None:
                raise NotFoundError("Mapping set not found")
            if latest.connector_id != proposal.connector_id:
                raise BadRequestError("The mapping set belongs to another SQL connection")
            if latest.status != "draft":
                draft = BotBuilderSqlMappingSet(
                    organization_id=organization_id,
                    set_key=latest.set_key,
                    version=latest.version + 1,
                    connector_id=latest.connector_id,
                    name=latest.name,
                    status="draft",
                    definition=copy.deepcopy(latest.definition),
                    schema_hash=latest.schema_hash,
                    audience=copy.deepcopy(latest.audience),
                    created_by=actor_id,
                )
                db.add(draft)
                latest = draft
            definition = copy.deepcopy(latest.definition or {"objects": []})
            others = [o for o in definition.get("objects", []) if o["name"].lower() != mapped["name"].lower()]
            definition["objects"] = others + [mapped]
            parsed = _parse_definition(definition)
            latest.definition = definition_to_dict(parsed)
            latest.schema_hash = schema_hash(latest.definition)
            latest.created_by = actor_id
            db.flush()
            MappingService._log(db, latest, actor_id, "propose", f"catalog:{proposal.object_name}")
            set_key = latest.set_key
        else:
            definition = definition_to_dict(_parse_definition({"objects": [mapped]}))
            created = BotBuilderSqlMappingSet(
                organization_id=organization_id,
                connector_id=proposal.connector_id,
                name=body.name or proposal.object_name[:100],
                status="draft",
                version=1,
                definition=definition,
                schema_hash=schema_hash(definition),
                created_by=actor_id,
            )
            db.add(created)
            db.flush()
            MappingService._log(db, created, actor_id, "propose", f"catalog:{proposal.object_name}")
            set_key = created.set_key

        proposal.status = "accepted"
        proposal.reviewed_by = actor_id
        proposal.reviewed_at = datetime.now(timezone.utc)
        proposal.mapping_set_key = set_key
        BuilderAuditService.record(
            db, organization_id, actor_id, "catalog.proposal.accept", "catalog_proposal", proposal.id,
            detail={"object": proposal.object_name, "mappingSetKey": str(set_key)},
        )
        db.commit()
        db.refresh(proposal)
        return CatalogService._proposal(proposal)

    @staticmethod
    def reject(db: Session, organization_id: UUID, actor_id: UUID, proposal_id: UUID) -> ProposalResponse:
        proposal = CatalogService._get_pending(db, organization_id, proposal_id)
        proposal.status = "rejected"
        proposal.reviewed_by = actor_id
        proposal.reviewed_at = datetime.now(timezone.utc)
        BuilderAuditService.record(
            db, organization_id, actor_id, "catalog.proposal.reject", "catalog_proposal", proposal.id,
            detail={"object": proposal.object_name},
        )
        db.commit()
        db.refresh(proposal)
        return CatalogService._proposal(proposal)
