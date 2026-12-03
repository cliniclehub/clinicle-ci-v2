from __future__ import annotations

import hashlib
import re
import secrets
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from typing import Deque, Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import (
    AuthenticationError,
    ConflictError,
    NotFoundError,
    RateLimitError,
    ValidationError,
)
from app.v1.companion.model import CompanionCommand, CompanionDevice
from app.v1.companion.schema import (
    CommandCreate,
    CommandResponse,
    DeviceResponse,
    HeartbeatResponse,
    PairingCreate,
    PairingResponse,
    PairRequest,
    PairResult,
)
from app.v1.intelligence_settings.services import IntelligenceSettingsService

class_logger = get_logger(__name__)

PAIRING_TTL = timedelta(minutes=10)
MAX_PENDING_PER_ORG = 25
MAX_DEVICES_PER_ORG = 200
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O/1/I
CODE_LENGTH = 8
TOKEN_PREFIX = "ccd_"

# Per-client throttle for the unauthenticated pair endpoint (in-process; per worker).
PAIR_ATTEMPT_LIMIT = 10
PAIR_ATTEMPT_WINDOW_SECONDS = 60
_pair_attempts: Dict[str, Deque[float]] = defaultdict(deque)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalize_code(code: str) -> str:
    return re.sub(r"[^A-Za-z0-9]", "", code or "").upper()


def generate_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))


def format_code(code: str) -> str:
    return f"{code[:4]}-{code[4:]}"


def generate_device_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def check_pair_rate_limit(client_key: str, *, now: Optional[float] = None) -> None:
    current = time.monotonic() if now is None else now
    attempts = _pair_attempts[client_key]
    while attempts and current - attempts[0] > PAIR_ATTEMPT_WINDOW_SECONDS:
        attempts.popleft()
    if len(attempts) >= PAIR_ATTEMPT_LIMIT:
        raise RateLimitError("Too many pairing attempts. Please wait a minute and try again.")
    attempts.append(current)


def reset_pair_rate_limit() -> None:
    _pair_attempts.clear()


def _as_utc(value: Optional[datetime]) -> Optional[datetime]:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def effective_status(row: CompanionDevice) -> str:
    if row.status == "pending":
        expires = _as_utc(row.pairing_expires_at)
        if expires is not None and expires <= _now():
            return "expired"
    return row.status


class CompanionService:
    #---------------------------------
    # Staff (authenticated user) operations
    #---------------------------------
    @staticmethod
    def _to_response(row: CompanionDevice) -> DeviceResponse:
        return DeviceResponse(
            id=row.id,
            organization_id=row.organization_id,
            user_id=row.user_id,
            label=row.label,
            platform=row.platform,
            status=effective_status(row),
            pairing_expires_at=row.pairing_expires_at if row.status == "pending" else None,
            device_info=row.device_info or {},
            paired_at=row.paired_at,
            last_seen_at=row.last_seen_at,
            revoked_at=row.revoked_at,
            created_at=row.created_at,
        )

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, device_id: UUID) -> CompanionDevice:
        row = (
            db.query(CompanionDevice)
            .filter(CompanionDevice.organization_id == organization_id, CompanionDevice.id == device_id)
            .first()
        )
        if not row:
            raise NotFoundError("Device not found")
        return row

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[DeviceResponse]:
        rows = (
            db.query(CompanionDevice)
            .filter(CompanionDevice.organization_id == organization_id)
            .order_by(CompanionDevice.created_at.desc())
            .limit(MAX_DEVICES_PER_ORG)
            .all()
        )
        return [CompanionService._to_response(r) for r in rows]

    @staticmethod
    def _issue_code(db: Session, row: CompanionDevice) -> Tuple[str, datetime]:
        """Assign a fresh unique pairing code to ``row`` (retries on hash collision)."""
        expires = _now() + PAIRING_TTL
        for _ in range(5):
            code = generate_code()
            row.pairing_code_hash = hash_secret(code)
            row.pairing_expires_at = expires
            try:
                db.flush()
                return code, expires
            except IntegrityError:
                db.rollback()
        raise ConflictError("Could not allocate a pairing code. Please try again.")

    @staticmethod
    def create_pairing(
        db: Session, organization_id: UUID, user_id: UUID, payload: PairingCreate
    ) -> PairingResponse:
        pending = (
            db.query(CompanionDevice)
            .filter(
                CompanionDevice.organization_id == organization_id,
                CompanionDevice.status == "pending",
                CompanionDevice.pairing_expires_at > _now(),
            )
            .count()
        )
        if pending >= MAX_PENDING_PER_ORG:
            raise RateLimitError("Too many pending pairings. Wait for them to expire or remove some.")
        row = CompanionDevice(
            organization_id=organization_id,
            user_id=user_id,
            label=payload.label,
            platform=payload.platform,
            status="pending",
            device_info={},
        )
        db.add(row)
        code, expires = CompanionService._issue_code(db, row)
        db.commit()
        db.refresh(row)
        class_logger.get_method_logger("create_pairing").info(
            "Companion pairing created",
            extra={"organization_id": str(organization_id), "device_id": str(row.id)},
        )
        return PairingResponse(
            device=CompanionService._to_response(row), pairing_code=format_code(code), expires_at=expires
        )

    @staticmethod
    def regenerate_pairing(db: Session, organization_id: UUID, device_id: UUID) -> PairingResponse:
        """Re-pair: invalidate any current token and issue a new one-time code."""
        row = CompanionService._get_or_404(db, organization_id, device_id)
        row.status = "pending"
        row.device_token_hash = None
        row.paired_at = None
        row.revoked_at = None
        code, expires = CompanionService._issue_code(db, row)
        db.commit()
        db.refresh(row)
        return PairingResponse(
            device=CompanionService._to_response(row), pairing_code=format_code(code), expires_at=expires
        )

    @staticmethod
    def rename(db: Session, organization_id: UUID, device_id: UUID, label: str) -> DeviceResponse:
        row = CompanionService._get_or_404(db, organization_id, device_id)
        row.label = label
        db.commit()
        db.refresh(row)
        return CompanionService._to_response(row)

    @staticmethod
    def revoke(db: Session, organization_id: UUID, device_id: UUID) -> DeviceResponse:
        row = CompanionService._get_or_404(db, organization_id, device_id)
        row.status = "revoked"
        row.revoked_at = _now()
        row.device_token_hash = None
        row.pairing_code_hash = None
        row.pairing_expires_at = None
        db.commit()
        db.refresh(row)
        return CompanionService._to_response(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, device_id: UUID) -> None:
        row = CompanionService._get_or_404(db, organization_id, device_id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # Device-facing operations (code / bearer token)
    #---------------------------------
    @staticmethod
    def pair(db: Session, payload: PairRequest) -> PairResult:
        code = normalize_code(payload.code)
        if len(code) != CODE_LENGTH:
            raise ValidationError("Invalid or expired pairing code")
        row = (
            db.query(CompanionDevice)
            .filter(CompanionDevice.pairing_code_hash == hash_secret(code), CompanionDevice.status == "pending")
            .first()
        )
        expires = _as_utc(row.pairing_expires_at) if row else None
        if row is None or expires is None or expires <= _now():
            raise ValidationError("Invalid or expired pairing code")

        token = generate_device_token()
        row.device_token_hash = hash_secret(token)
        row.pairing_code_hash = None
        row.pairing_expires_at = None
        row.status = "paired"
        row.paired_at = _now()
        row.last_seen_at = row.paired_at
        if payload.device_name:
            row.label = payload.device_name
        if payload.platform:
            row.platform = payload.platform
        info = dict(row.device_info or {})
        if payload.app_version:
            info["app_version"] = payload.app_version
        row.device_info = info
        db.commit()
        db.refresh(row)
        class_logger.get_method_logger("pair").info(
            "Companion device paired",
            extra={"organization_id": str(row.organization_id), "device_id": str(row.id)},
        )
        return PairResult(
            device_id=row.id, organization_id=row.organization_id, label=row.label, device_token=token
        )

    @staticmethod
    def authenticate_device(db: Session, authorization: Optional[str]) -> CompanionDevice:
        token = ""
        if authorization and authorization.lower().startswith("bearer "):
            token = authorization[7:].strip()
        if not token.startswith(TOKEN_PREFIX):
            raise AuthenticationError("Invalid device token")
        row = (
            db.query(CompanionDevice)
            .filter(CompanionDevice.device_token_hash == hash_secret(token), CompanionDevice.status == "paired")
            .first()
        )
        if not row:
            raise AuthenticationError("Invalid device token")
        return row

    @staticmethod
    def heartbeat(db: Session, device: CompanionDevice) -> HeartbeatResponse:
        device.last_seen_at = _now()
        pending = (
            db.query(func.count(CompanionCommand.id))
            .filter(
                CompanionCommand.device_id == device.id,
                CompanionCommand.organization_id == device.organization_id,
                CompanionCommand.status == "pending",
            )
            .scalar()
            or 0
        )
        db.commit()
        settings = IntelligenceSettingsService.get(db, device.organization_id)
        return HeartbeatResponse(
            device_id=device.id,
            label=device.label,
            status=device.status,
            server_time=_now(),
            config={
                "approvalMode": settings.bot_defaults.approval_mode,
                "defaultEngineId": settings.bot_defaults.default_engine_id or settings.engines.default_engine_id,
                "defaultDesktopProfileId": settings.desktops.default_profile_id,
                "desktopsEnabled": settings.desktops.enabled,
                "companionCommands": True,
            },
            pending_commands=int(pending),
        )

    #---------------------------------
    # Command inbox (staff → device)
    #---------------------------------
    @staticmethod
    def _command_response(row: CompanionCommand) -> CommandResponse:
        return CommandResponse(
            id=row.id,
            device_id=row.device_id,
            kind=row.kind,
            payload=row.payload or {},
            status=row.status,
            created_at=row.created_at,
            delivered_at=row.delivered_at,
            acked_at=row.acked_at,
        )

    @staticmethod
    def enqueue_command(
        db: Session, organization_id: UUID, user_id: UUID, device_id: UUID, payload: CommandCreate
    ) -> CommandResponse:
        device = CompanionService._get_or_404(db, organization_id, device_id)
        if effective_status(device) != "paired":
            raise ValidationError("Commands can only be sent to a paired device")
        row = CompanionCommand(
            organization_id=organization_id,
            device_id=device.id,
            kind=payload.kind,
            payload=payload.payload or {},
            status="pending",
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return CompanionService._command_response(row)

    @staticmethod
    def list_commands(
        db: Session, organization_id: UUID, device_id: UUID, *, status: Optional[str] = None
    ) -> List[CommandResponse]:
        CompanionService._get_or_404(db, organization_id, device_id)
        query = db.query(CompanionCommand).filter(
            CompanionCommand.organization_id == organization_id,
            CompanionCommand.device_id == device_id,
        )
        if status:
            query = query.filter(CompanionCommand.status == status)
        rows = query.order_by(CompanionCommand.created_at.desc()).limit(100).all()
        return [CompanionService._command_response(r) for r in rows]

    @staticmethod
    def poll_commands(db: Session, device: CompanionDevice) -> List[CommandResponse]:
        """Device pulls pending commands and marks them delivered."""
        rows = (
            db.query(CompanionCommand)
            .filter(
                CompanionCommand.organization_id == device.organization_id,
                CompanionCommand.device_id == device.id,
                CompanionCommand.status == "pending",
            )
            .order_by(CompanionCommand.created_at.asc())
            .limit(20)
            .all()
        )
        now = _now()
        device.last_seen_at = now
        for row in rows:
            row.status = "delivered"
            row.delivered_at = now
        db.commit()
        return [CompanionService._command_response(r) for r in rows]

    @staticmethod
    def ack_commands(db: Session, device: CompanionDevice, command_ids: List[UUID]) -> int:
        if not command_ids:
            return 0
        now = _now()
        rows = (
            db.query(CompanionCommand)
            .filter(
                CompanionCommand.organization_id == device.organization_id,
                CompanionCommand.device_id == device.id,
                CompanionCommand.id.in_(command_ids),
                CompanionCommand.status.in_(("pending", "delivered")),
            )
            .all()
        )
        for row in rows:
            row.status = "acked"
            row.acked_at = now
            if row.delivered_at is None:
                row.delivered_at = now
        device.last_seen_at = now
        db.commit()
        return len(rows)
