from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import AuthorizationError, BadRequestError
from app.v1.data_protection.deidentify import deidentify_text
from app.v1.data_protection.model import DataProtectionAuditEvent, DataProtectionPolicy
from app.v1.data_protection.schema import (
    DataProtectionAuditEventResponse,
    DataProtectionPolicyResponse,
    DataProtectionPolicyUpdate,
    DeidentifyPreviewResponse,
)

class_logger = get_logger(__name__)


class DataProtectionService:
    @staticmethod
    def get_or_create_policy(db: Session, organization_id: UUID) -> DataProtectionPolicyResponse:
        row = (
            db.query(DataProtectionPolicy)
            .filter(DataProtectionPolicy.organization_id == organization_id)
            .first()
        )
        if not row:
            row = DataProtectionPolicy(organization_id=organization_id)
            db.add(row)
            db.commit()
            db.refresh(row)
        return DataProtectionService._to_policy(row)

    @staticmethod
    def update_policy(
        db: Session,
        organization_id: UUID,
        payload: DataProtectionPolicyUpdate,
    ) -> DataProtectionPolicyResponse:
        method_logger = class_logger.get_method_logger("update_policy")
        row = (
            db.query(DataProtectionPolicy)
            .filter(DataProtectionPolicy.organization_id == organization_id)
            .first()
        )
        if not row:
            row = DataProtectionPolicy(organization_id=organization_id)
            db.add(row)
            db.flush()

        if payload.knowledge_base_allowance is not None:
            row.knowledge_base_allowance = payload.knowledge_base_allowance
        if payload.conversations_allowance is not None:
            row.conversations_allowance = payload.conversations_allowance
        if payload.speech_allowance is not None:
            row.speech_allowance = payload.speech_allowance
        if payload.deidentify_enabled is not None:
            row.deidentify_enabled = payload.deidentify_enabled
        if payload.refuse_unmasked is not None:
            row.refuse_unmasked = payload.refuse_unmasked
        if payload.approved_instances is not None:
            row.approved_instances = payload.approved_instances
        if payload.phi_matrix is not None:
            row.phi_matrix = payload.phi_matrix
        if payload.admin_overlay is not None:
            row.admin_overlay = payload.admin_overlay

        db.commit()
        db.refresh(row)
        method_logger.info(
            "Updated data-protection policy",
            extra={"organization_id": str(organization_id)},
        )
        return DataProtectionService._to_policy(row)

    @staticmethod
    def list_audit_events(
        db: Session,
        organization_id: UUID,
        *,
        limit: int = 50,
    ) -> List[DataProtectionAuditEventResponse]:
        rows = (
            db.query(DataProtectionAuditEvent)
            .filter(DataProtectionAuditEvent.organization_id == organization_id)
            .order_by(DataProtectionAuditEvent.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [DataProtectionService._to_audit(row) for row in rows]

    @staticmethod
    def protect_text(
        db: Session,
        organization_id: UUID,
        *,
        text: str,
        purpose: str,
        actor_user_id: Optional[UUID] = None,
        resource_type: Optional[str] = None,
        resource_id: Optional[UUID] = None,
        destination: Optional[str] = None,
        commit: bool = True,
        raise_on_refuse: bool = False,
    ) -> DeidentifyPreviewResponse:
        """Apply policy + optional de-identification; write content-free audit."""
        policy = (
            db.query(DataProtectionPolicy)
            .filter(DataProtectionPolicy.organization_id == organization_id)
            .first()
        )
        if not policy:
            policy = DataProtectionPolicy(organization_id=organization_id)
            db.add(policy)
            db.flush()

        allowance = DataProtectionService._allowance_for(policy, purpose)
        if allowance == "local-only":
            decision = "allow-local"
        elif allowance == "approved":
            approved = list(policy.approved_instances or [])
            if destination and approved and destination not in approved:
                decision = "refuse-not-approved"
            else:
                decision = "allow-approved"
        else:
            decision = "allow-any"

        redaction_count = 0
        out_text = text
        if policy.deidentify_enabled:
            result = deidentify_text(text)
            out_text = result.text
            redaction_count = result.redaction_count
            if policy.refuse_unmasked and redaction_count > 0:
                # Identifiers were present in source text; refuse egress rather than send redacted.
                decision = "refuse-unmasked"

        event = DataProtectionAuditEvent(
            organization_id=organization_id,
            actor_user_id=actor_user_id,
            purpose=purpose,
            decision=decision,
            redaction_count=redaction_count,
            resource_type=resource_type,
            resource_id=resource_id,
        )
        db.add(event)
        if commit:
            db.commit()
        else:
            db.flush()

        if raise_on_refuse and decision.startswith("refuse"):
            raise AuthorizationError(
                f"Data-protection policy refused this request ({decision})"
            )

        return DeidentifyPreviewResponse(
            text=out_text,
            redaction_count=redaction_count,
            decision=decision,
        )

    @staticmethod
    def preview(
        db: Session,
        organization_id: UUID,
        *,
        text: str,
        purpose: str,
        actor_user_id: Optional[UUID] = None,
    ) -> DeidentifyPreviewResponse:
        cleaned_purpose = (purpose or "").strip()
        if cleaned_purpose not in {"knowledge-base", "conversation", "speech"}:
            raise BadRequestError("purpose must be knowledge-base, conversation, or speech")
        return DataProtectionService.protect_text(
            db,
            organization_id,
            text=text,
            purpose=cleaned_purpose,
            actor_user_id=actor_user_id,
            resource_type="preview",
            commit=True,
        )

    @staticmethod
    def assert_model_egress_allowed(
        db: Session,
        organization_id: UUID,
        purpose: str,
        *,
        destination: Optional[str] = None,
    ) -> str:
        """Raise if policy forbids hosted model egress for this purpose."""
        policy_resp = DataProtectionService.get_or_create_policy(db, organization_id)
        allowance = DataProtectionService._allowance_from_response(policy_resp, purpose)
        if allowance == "local-only":
            raise AuthorizationError(
                "Data-protection policy blocks hosted model egress for this purpose"
            )
        if allowance == "approved":
            approved = policy_resp.approved_instances or []
            if destination and approved and destination not in approved:
                raise AuthorizationError(
                    "Data-protection policy blocks unapproved model destination"
                )
        return allowance

    @staticmethod
    def _allowance_for(policy: DataProtectionPolicy, purpose: str) -> str:
        if purpose == "knowledge-base":
            return policy.knowledge_base_allowance
        if purpose == "speech":
            return getattr(policy, "speech_allowance", None) or "local-only"
        return policy.conversations_allowance

    @staticmethod
    def _allowance_from_response(policy: DataProtectionPolicyResponse, purpose: str) -> str:
        if purpose == "knowledge-base":
            return policy.knowledge_base_allowance
        if purpose == "speech":
            return policy.speech_allowance
        return policy.conversations_allowance

    @staticmethod
    def _to_policy(row: DataProtectionPolicy) -> DataProtectionPolicyResponse:
        instances = row.approved_instances if isinstance(row.approved_instances, list) else []
        phi = getattr(row, "phi_matrix", None)
        overlay = getattr(row, "admin_overlay", None)
        return DataProtectionPolicyResponse(
            id=row.id,
            organization_id=row.organization_id,
            knowledge_base_allowance=row.knowledge_base_allowance,
            conversations_allowance=row.conversations_allowance,
            speech_allowance=getattr(row, "speech_allowance", None) or "local-only",
            deidentify_enabled=row.deidentify_enabled,
            refuse_unmasked=bool(getattr(row, "refuse_unmasked", False)),
            approved_instances=[str(x) for x in instances],
            phi_matrix=phi if isinstance(phi, dict) else {},
            admin_overlay=overlay if isinstance(overlay, dict) else {},
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_audit(row: DataProtectionAuditEvent) -> DataProtectionAuditEventResponse:
        return DataProtectionAuditEventResponse(
            id=row.id,
            organization_id=row.organization_id,
            actor_user_id=row.actor_user_id,
            purpose=row.purpose,
            decision=row.decision,
            redaction_count=row.redaction_count,
            resource_type=row.resource_type,
            resource_id=row.resource_id,
            created_at=row.created_at,
        )
