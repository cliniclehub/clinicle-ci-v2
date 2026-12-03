from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.intelligence_runtime.browser.driver import (
    BrowserEngineUnavailable,
    DriverStatus,
    LiveSession,
    registry,
)
from app.intelligence_runtime.browser.policy import (
    MAX_ARTIFACT_BYTES,
    BrowserPolicy,
    browser_feature_enabled,
    validate_url,
)
from app.intelligence_runtime.desktop.worker import (
    DesktopEngineUnavailable,
    desktop_feature_enabled,
    desktop_registry,
)
from app.v1.computer.model import ComputerArtifact, ComputerSession
from app.v1.computer.schema import (
    ArtifactResponse,
    SessionActionRequest,
    SessionCreate,
    SessionResponse,
    SessionStartRequest,
    SessionStatusResponse,
    SessionUpdate,
)

class_logger = get_logger(__name__)

_MAX_SELECTOR = 500


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ComputerSessionService:
    #---------------------------------
    # CRUD
    #---------------------------------
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: SessionCreate) -> SessionResponse:
        row = ComputerSession(
            organization_id=organization_id,
            label=payload.label,
            session_type=payload.session_type,
            status=payload.status,
            session_metadata=payload.metadata,
            agent_id=payload.agent_id,
            profile_id=payload.profile_id,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return ComputerSessionService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[SessionResponse]:
        rows = (
            db.query(ComputerSession)
            .filter(ComputerSession.organization_id == organization_id)
            .order_by(ComputerSession.created_at.desc())
            .limit(500)
            .all()
        )
        return [ComputerSessionService._to(r) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, session_id: UUID) -> SessionResponse:
        return ComputerSessionService._to(ComputerSessionService._get(db, organization_id, session_id))

    @staticmethod
    def update(db: Session, organization_id: UUID, session_id: UUID, payload: SessionUpdate) -> SessionResponse:
        row = ComputerSessionService._get(db, organization_id, session_id)
        if payload.label is not None:
            row.label = payload.label
        if payload.status is not None:
            if row.status == "running" and payload.status != "running":
                registry.stop(row.id)
                desktop_registry.stop(row.id)
            row.status = payload.status
        if payload.metadata is not None:
            row.session_metadata = payload.metadata
        db.commit()
        db.refresh(row)
        return ComputerSessionService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, session_id: UUID) -> None:
        row = ComputerSessionService._get(db, organization_id, session_id)
        registry.stop(row.id)
        desktop_registry.stop(row.id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # Lifecycle control
    #---------------------------------
    @staticmethod
    def start(
        db: Session, organization_id: UUID, session_id: UUID, payload: SessionStartRequest
    ) -> SessionResponse:
        row = ComputerSessionService._get(db, organization_id, session_id)
        if row.status == "running" and registry.get(row.id):
            raise ConflictError("Session is already running")
        profile_id = payload.profile_id or row.profile_id
        if row.session_type == "computer":
            max_actions = ComputerSessionService._desktop_max_actions(db, organization_id, profile_id)
            try:
                live = desktop_registry.start(row.id, organization_id, max_actions=max_actions)
            except DesktopEngineUnavailable as exc:
                row.status = "error"
                row.engine = "none"
                row.last_error = str(exc)[:1000]
                db.commit()
                raise BadRequestError(str(exc)) from exc
            row.profile_id = profile_id
            row.status = "running"
            row.engine = "hosted_desktop"
            row.started_at = _now()
            row.stopped_at = None
            row.last_error = None
            row.step_count = 0
            live.actions = 0
            db.commit()
            db.refresh(row)
            return ComputerSessionService._to(row)

        policy = ComputerSessionService.resolve_policy(db, organization_id, profile_id)
        start_url: Optional[str] = None
        if payload.start_url:
            start_url = validate_url(payload.start_url, policy)
        try:
            live = registry.start(row.id, policy)
        except BrowserEngineUnavailable as exc:
            row.status = "error"
            row.last_error = str(exc)[:1000]
            db.commit()
            raise
        row.profile_id = profile_id
        row.engine = live.driver.engine
        row.status = "running"
        row.started_at = _now()
        row.stopped_at = None
        row.last_error = None
        row.step_count = 0
        live.actions = 0
        db.commit()
        if start_url:
            try:
                ComputerSessionService.execute_action(
                    db, organization_id, row.id, SessionActionRequest(action="navigate", args={"url": start_url})
                )
            except BadRequestError:
                raise
        db.refresh(row)
        return ComputerSessionService._to(row)

    @staticmethod
    def stop(db: Session, organization_id: UUID, session_id: UUID) -> SessionResponse:
        row = ComputerSessionService._get(db, organization_id, session_id)
        registry.stop(row.id)
        desktop_registry.stop(row.id)
        row.status = "stopped"
        row.stopped_at = _now()
        db.commit()
        db.refresh(row)
        return ComputerSessionService._to(row)

    @staticmethod
    def status(db: Session, organization_id: UUID, session_id: UUID) -> SessionStatusResponse:
        row = ComputerSessionService._get(db, organization_id, session_id)
        browser_live = registry.get(row.id)
        desktop_live = desktop_registry.get(row.id)
        if row.status == "running" and row.session_type == "browser" and browser_live is None:
            row.status = "error"
            row.last_error = "Browser session is no longer live on this worker"
            db.commit()
        if row.status == "running" and row.session_type == "computer" and desktop_live is None:
            row.status = "error"
            row.last_error = "Desktop session is no longer live on this worker"
            db.commit()
        remaining = None
        desktop_status = None
        if browser_live:
            remaining = max(browser_live.policy.max_actions - browser_live.actions, 0)
        if desktop_live:
            remaining = max(desktop_live.max_actions - desktop_live.actions, 0)
            desktop_status = desktop_live.status_dict()
        return SessionStatusResponse(
            session_id=row.id,
            status=row.status,
            live=(browser_live is not None) or (desktop_live is not None),
            engine=row.engine or "none",
            current_url=row.current_url,
            current_title=row.current_title,
            step_count=row.step_count or 0,
            actions_remaining=remaining,
            last_action_at=row.last_action_at,
            last_error=row.last_error,
            browser_feature_enabled=browser_feature_enabled(),
            desktop_feature_enabled=desktop_feature_enabled(),
            desktop=desktop_status,
        )

    #---------------------------------
    # Actions
    #---------------------------------
    @staticmethod
    def execute_action(
        db: Session, organization_id: UUID, session_id: UUID, payload: SessionActionRequest
    ) -> Dict[str, Any]:
        row = ComputerSessionService._get(db, organization_id, session_id)
        if row.session_type == "computer":
            return ComputerSessionService._run_desktop(db, row, payload.action, payload.args or {})
        if row.session_type != "browser":
            raise BadRequestError("Unsupported session type for actions")
        live = registry.get(row.id)
        if row.status != "running" or live is None:
            raise BadRequestError("Session is not running")
        if payload.action not in ("navigate", "click", "type", "screenshot", "extract_text"):
            raise BadRequestError(f"Unsupported browser action '{payload.action}'")
        return ComputerSessionService._run_on_live(db, row, live, payload.action, payload.args or {})

    @staticmethod
    def _run_desktop(
        db: Session, row: ComputerSession, action: str, args: Dict[str, Any]
    ) -> Dict[str, Any]:
        if row.status != "running" or desktop_registry.get(row.id) is None:
            raise BadRequestError("Session is not running")
        if action == "hold":
            live = desktop_registry.hold(row.id)
            row.last_action_at = _now()
            db.commit()
            return {"ok": True, "action": "hold", "status": live.status_dict()}
        if action == "release":
            live = desktop_registry.release(row.id)
            row.last_action_at = _now()
            db.commit()
            return {"ok": True, "action": "release", "status": live.status_dict()}

        result = desktop_registry.execute(row.id, action, args)
        png = result.pop("png", None)
        mime = result.pop("mime", None)
        row.step_count = (row.step_count or 0) + 1
        row.last_action_at = _now()
        row.last_error = None
        if png is not None:
            artifact = ComputerSessionService._store_artifact(
                db, row, "screenshot", f"desktop-step-{row.step_count}.png", mime or "image/png", png, action,
                detail={"note": result.get("note"), "engine": "hosted_desktop"},
            )
            result["artifactId"] = str(artifact.id)
            result["sizeBytes"] = artifact.size_bytes
        else:
            ComputerSessionService._store_artifact(
                db,
                row,
                "step",
                f"desktop-step-{row.step_count}.json",
                "application/json",
                b"{}",
                action,
                detail={k: v for k, v in result.items() if k not in ("status",)},
            )
        db.commit()
        result["step"] = row.step_count
        return result

    @staticmethod
    def _run_on_live(
        db: Session, row: ComputerSession, live: LiveSession, action: str, args: Dict[str, Any]
    ) -> Dict[str, Any]:
        with live.lock:
            if live.actions >= live.policy.max_actions:
                raise BadRequestError("Browser action budget for this session is exhausted")
            live.actions += 1
            driver = live.driver
            result: Dict[str, Any] = {"ok": True, "action": action}
            try:
                if action == "navigate":
                    status = driver.navigate(str(args.get("url") or ""))
                elif action == "click":
                    status = driver.click(ComputerSessionService._selector(args))
                elif action == "type":
                    status = driver.type_text(
                        ComputerSessionService._selector(args),
                        str(args.get("text") or ""),
                        submit=bool(args.get("submit")),
                    )
                elif action == "screenshot":
                    png = driver.screenshot()
                    status = driver.status()
                    artifact = ComputerSessionService._store_artifact(
                        db, row, "screenshot", f"step-{row.step_count + 1}.png", "image/png", png, action
                    )
                    result["artifactId"] = str(artifact.id)
                    result["sizeBytes"] = artifact.size_bytes
                elif action == "extract_text":
                    text = driver.extract_text(args.get("selector") if args.get("selector") else None)
                    status = driver.status()
                    result["text"] = text
                    ComputerSessionService._store_artifact(
                        db, row, "text", f"step-{row.step_count + 1}.txt", "text/plain", text.encode("utf-8"), action
                    )
                else:
                    raise BadRequestError(f"Unsupported action '{action}'")
            except BadRequestError:
                live.actions -= 1
                raise
            except Exception as exc:  # noqa: BLE001
                class_logger.get_method_logger("_run_on_live").error(
                    "Browser action failed", extra={"session_id": str(row.id), "action": action}, exc_info=True
                )
                row.last_error = f"{action} failed"[:500]
                db.commit()
                raise BadRequestError(f"Browser action '{action}' failed") from exc

            ComputerSessionService._apply_status(row, status)
            row.step_count = (row.step_count or 0) + 1
            row.last_action_at = _now()
            row.last_error = None
            if live.policy.record_steps and action not in ("screenshot", "extract_text"):
                ComputerSessionService._store_artifact(
                    db,
                    row,
                    "step",
                    f"step-{row.step_count}.json",
                    "application/json",
                    b"{}",
                    action,
                    detail={"args": ComputerSessionService._safe_args(action, args), "url": status.url},
                )
            db.commit()
            result.update({"url": status.url, "title": status.title, "step": row.step_count})
            return result

    @staticmethod
    def get_or_create_agent_session(
        db: Session, organization_id: UUID, user_id: Optional[UUID], agent_id: Optional[UUID], profile_id: Optional[str] = None
    ) -> ComputerSession:
        """Browser session used by agent tools: reuse the live one for this agent, else start one."""
        q = db.query(ComputerSession).filter(
            ComputerSession.organization_id == organization_id,
            ComputerSession.session_type == "browser",
            ComputerSession.status == "running",
        )
        q = q.filter(ComputerSession.agent_id == agent_id) if agent_id else q.filter(ComputerSession.agent_id.is_(None))
        for existing in q.order_by(ComputerSession.created_at.desc()).limit(5).all():
            if registry.get(existing.id):
                return existing
        row = ComputerSession(
            organization_id=organization_id,
            label="Agent browser",
            session_type="browser",
            status="idle",
            session_metadata={"origin": "agent_tool"},
            agent_id=agent_id,
            profile_id=profile_id,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        ComputerSessionService.start(db, organization_id, row.id, SessionStartRequest(profile_id=profile_id))
        db.refresh(row)
        return row

    #---------------------------------
    # Artifacts
    #---------------------------------
    @staticmethod
    def list_artifacts(db: Session, organization_id: UUID, session_id: UUID) -> List[ArtifactResponse]:
        ComputerSessionService._get(db, organization_id, session_id)
        rows = (
            db.query(ComputerArtifact)
            .filter(ComputerArtifact.session_id == session_id, ComputerArtifact.organization_id == organization_id)
            .order_by(ComputerArtifact.created_at.desc())
            .limit(500)
            .all()
        )
        return [ComputerSessionService._artifact(r) for r in rows]

    @staticmethod
    def get_artifact_content(
        db: Session, organization_id: UUID, session_id: UUID, artifact_id: UUID
    ) -> Tuple[bytes, str, str]:
        row = (
            db.query(ComputerArtifact)
            .filter(
                ComputerArtifact.id == artifact_id,
                ComputerArtifact.session_id == session_id,
                ComputerArtifact.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Artifact not found")
        if row.data is None:
            raise NotFoundError("Artifact content is not stored inline")
        return bytes(row.data), row.mime_type, row.name

    #---------------------------------
    # Policy resolution (desktops profile from Intelligence Settings)
    #---------------------------------
    @staticmethod
    def _desktop_max_actions(db: Session, organization_id: UUID, profile_id: Optional[str]) -> int:
        from app.v1.intelligence_settings.model import IntelligenceSettings

        settings = (
            db.query(IntelligenceSettings).filter(IntelligenceSettings.organization_id == organization_id).first()
        )
        desktops: Dict[str, Any] = settings.desktops if settings and isinstance(settings.desktops, dict) else {}
        profiles = desktops.get("profiles") if isinstance(desktops.get("profiles"), list) else []
        wanted = profile_id or desktops.get("defaultProfileId") or desktops.get("default_profile_id")
        for item in profiles:
            if isinstance(item, dict) and (wanted is None or item.get("id") == wanted):
                if item.get("kind", "browser") in ("computer", "desktop"):
                    return int(item.get("maxActions") or item.get("max_actions") or 50)
        # Fall back to any profile max, then default.
        for item in profiles:
            if isinstance(item, dict):
                return int(item.get("maxActions") or item.get("max_actions") or 50)
        return 50

    @staticmethod
    def resolve_policy(db: Session, organization_id: UUID, profile_id: Optional[str]) -> BrowserPolicy:
        if not browser_feature_enabled():
            raise BadRequestError("Browser sessions are disabled (set INTELLIGENCE_BROWSER_ENABLED=true)")
        from app.v1.intelligence_settings.model import IntelligenceSettings

        settings = (
            db.query(IntelligenceSettings).filter(IntelligenceSettings.organization_id == organization_id).first()
        )
        desktops: Dict[str, Any] = settings.desktops if settings and isinstance(settings.desktops, dict) else {}
        if not desktops.get("enabled"):
            raise BadRequestError("Desktops & browser are disabled in Intelligence Settings")
        profiles = desktops.get("profiles") if isinstance(desktops.get("profiles"), list) else []
        wanted = profile_id or desktops.get("defaultProfileId") or desktops.get("default_profile_id")
        profile: Optional[Dict[str, Any]] = None
        for item in profiles:
            if isinstance(item, dict) and (wanted is None or item.get("id") == wanted):
                if item.get("kind", "browser") == "browser":
                    profile = item
                    break
        if profile is None:
            raise BadRequestError("No browser desktop profile is configured")
        return BrowserPolicy.from_profile(profile)

    #---------------------------------
    # Internals
    #---------------------------------
    @staticmethod
    def _selector(args: Dict[str, Any]) -> str:
        selector = str(args.get("selector") or "").strip()
        if not selector or len(selector) > _MAX_SELECTOR:
            raise BadRequestError("selector is required (max 500 chars)")
        return selector

    @staticmethod
    def _safe_args(action: str, args: Dict[str, Any]) -> Dict[str, Any]:
        safe = {k: v for k, v in args.items() if k in ("url", "selector", "submit")}
        if action == "type":
            # Never persist typed text: it may be a credential.
            safe["textLength"] = len(str(args.get("text") or ""))
        return safe

    @staticmethod
    def _apply_status(row: ComputerSession, status: DriverStatus) -> None:
        if status.url is not None:
            row.current_url = status.url
        if status.title is not None:
            row.current_title = status.title

    @staticmethod
    def _store_artifact(
        db: Session,
        row: ComputerSession,
        kind: str,
        name: str,
        mime: str,
        data: bytes,
        action: str,
        detail: Optional[Dict[str, Any]] = None,
    ) -> ComputerArtifact:
        if len(data) > MAX_ARTIFACT_BYTES:
            raise BadRequestError("Artifact exceeds the 2 MB inline evidence limit")
        artifact = ComputerArtifact(
            organization_id=row.organization_id,
            session_id=row.id,
            kind=kind,
            name=name,
            mime_type=mime,
            size_bytes=len(data),
            data=data,
            step_index=(row.step_count or 0) + 1,
            detail={"action": action, **(detail or {})},
        )
        db.add(artifact)
        db.flush()
        return artifact

    @staticmethod
    def _get(db: Session, organization_id: UUID, session_id: UUID) -> ComputerSession:
        row = (
            db.query(ComputerSession)
            .filter(ComputerSession.id == session_id, ComputerSession.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Session not found")
        return row

    @staticmethod
    def _artifact(row: ComputerArtifact) -> ArtifactResponse:
        return ArtifactResponse(
            id=row.id,
            session_id=row.session_id,
            kind=row.kind,
            name=row.name,
            mime_type=row.mime_type,
            size_bytes=row.size_bytes or 0,
            step_index=row.step_index or 0,
            detail=row.detail or {},
            created_at=row.created_at,
        )

    @staticmethod
    def _to(row: ComputerSession) -> SessionResponse:
        return SessionResponse(
            id=row.id,
            organization_id=row.organization_id,
            label=row.label,
            session_type=row.session_type,
            status=row.status,
            metadata=row.session_metadata or {},
            agent_id=row.agent_id,
            profile_id=row.profile_id,
            engine=row.engine or "none",
            current_url=row.current_url,
            current_title=row.current_title,
            step_count=row.step_count or 0,
            last_action_at=row.last_action_at,
            started_at=row.started_at,
            stopped_at=row.stopped_at,
            last_error=row.last_error,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
