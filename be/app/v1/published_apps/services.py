from __future__ import annotations

from typing import List, Optional
from urllib.parse import urlparse
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.agents.model import Agent
from app.v1.published_apps.model import PublishedApp
from app.v1.published_apps.schema import (
    FramingResponse,
    PublishedAppCreate,
    PublishedAppResponse,
    PublishedAppsList,
)


class PublishedAppsService:
    @staticmethod
    def list(db: Session, organization_id: UUID) -> PublishedAppsList:
        rows = (
            db.query(PublishedApp)
            .filter(PublishedApp.organization_id == organization_id)
            .order_by(PublishedApp.published_at.desc())
            .all()
        )
        names = {
            a.id: a.name
            for a in db.query(Agent)
            .filter(Agent.organization_id == organization_id)
            .all()
        }
        apps = [PublishedAppsService._to(r, names.get(r.agent_id, "")) for r in rows]
        return PublishedAppsList(apps=apps)

    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: Optional[UUID], payload: PublishedAppCreate
    ) -> PublishedAppResponse:
        if payload.agent_id:
            agent = (
                db.query(Agent)
                .filter(Agent.id == payload.agent_id, Agent.organization_id == organization_id)
                .first()
            )
            if not agent:
                raise BadRequestError("Agent not found in organization")
        row = PublishedApp(
            organization_id=organization_id,
            agent_id=payload.agent_id,
            title=payload.title,
            url=(payload.url or "").strip(),
            source=payload.source,
            access=payload.access,
            status=payload.status,
            thread_id=payload.thread_id,
            manage_url=payload.manage_url,
            app_metadata=payload.metadata or {},
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        name = ""
        if row.agent_id:
            agent = db.query(Agent).filter(Agent.id == row.agent_id).first()
            name = agent.name if agent else ""
        return PublishedAppsService._to(row, name)

    @staticmethod
    def delete(db: Session, organization_id: UUID, app_id: UUID) -> None:
        row = (
            db.query(PublishedApp)
            .filter(PublishedApp.id == app_id, PublishedApp.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("No such published app.")
        db.delete(row)
        db.commit()

    @staticmethod
    def framing(
        db: Session, organization_id: UUID, url: str, origin: str
    ) -> FramingResponse:
        if not url or not origin:
            raise BadRequestError("url and origin are required.")
        listed = (
            db.query(PublishedApp)
            .filter(PublishedApp.organization_id == organization_id, PublishedApp.url == url)
            .first()
        )
        if not listed and not _is_public_host(url):
            raise NotFoundError("No such published app.")
        try:
            page = urlparse(url)
            frame_origin = urlparse(origin)
        except Exception as exc:  # noqa: BLE001
            raise BadRequestError("Invalid url or origin.") from exc
        if page.scheme not in {"http", "https"} or frame_origin.scheme not in {"http", "https"}:
            raise BadRequestError("Only http(s) URLs are supported.")
        if page.netloc == frame_origin.netloc:
            return FramingResponse(framing="same-origin")
        if listed and listed.access in {"public", "link"}:
            return FramingResponse(framing="allowed")
        if _is_public_host(url):
            return FramingResponse(framing="allowed")
        return FramingResponse(framing="blocked")

    @staticmethod
    def _to(row: PublishedApp, agent_name: str) -> PublishedAppResponse:
        return PublishedAppResponse(
            id=row.id,
            organization_id=row.organization_id,
            agent_id=row.agent_id,
            agent_name=agent_name,
            title=row.title,
            url=row.url or "",
            source=row.source,
            access=row.access,
            status=row.status,
            thread_id=row.thread_id,
            manage_url=row.manage_url,
            metadata=row.app_metadata or {},
            can_delete=True,
            published_at=row.published_at,
            created_at=row.created_at,
        )


def _is_public_host(url: str) -> bool:
    try:
        host = urlparse(url).hostname or ""
    except Exception:  # noqa: BLE001
        return False
    host = host.lower()
    return host.endswith(".netlify.app") or host.endswith(".mausbot.page")
