from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.agents.model import Agent
from app.v1.skills.model import AgentSkill, Skill
from app.v1.skills.schema import (
    AgentSkillAssign,
    AgentSkillResponse,
    SkillCreate,
    SkillImport,
    SkillResponse,
    SkillUpdate,
    slugify,
)

_SECRET_RE = re.compile(r"(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{12,}|xox[bp]-[A-Za-z0-9-]{10,}|ghp_[A-Za-z0-9]{20,})")
_INJECTION_PHRASES = (
    "ignore previous instructions",
    "ignore all previous",
    "disregard your instructions",
    "reveal your system prompt",
    "exfiltrate",
)
_DANGEROUS_RE = re.compile(r"(rm\s+-rf\s+/|drop\s+table|curl\s+[^|\n]+\|\s*(sh|bash))", re.IGNORECASE)
_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


def parse_skill_markdown(markdown: str) -> Tuple[Dict[str, str], str]:
    """Split optional ``---`` frontmatter (key: value lines) from the body."""
    match = _FRONTMATTER_RE.match(markdown.strip() + "\n")
    if not match:
        return {}, markdown.strip()
    meta: Dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip().lower()] = value.strip().strip("\"'")
    return meta, match.group(2).strip()


def scan_skill_content(content: str) -> List[Dict[str, str]]:
    """Static review flags used by the staged-enable flow. 'block' flags prevent approval."""
    flags: List[Dict[str, str]] = []
    if _SECRET_RE.search(content or ""):
        flags.append({"severity": "block", "code": "secret", "message": "Content appears to contain a credential."})
    lowered = (content or "").lower()
    for phrase in _INJECTION_PHRASES:
        if phrase in lowered:
            flags.append(
                {"severity": "warn", "code": "prompt_injection", "message": f"Suspicious instruction: '{phrase}'."}
            )
    if _DANGEROUS_RE.search(content or ""):
        flags.append({"severity": "warn", "code": "dangerous_command", "message": "Contains a destructive command."})
    if len(content or "") > 50000:
        flags.append({"severity": "warn", "code": "large", "message": "Skill is very large for a prompt."})
    return flags


class SkillService:
    #---------------------------------
    # Builtins catalog (hosted skill folders)
    #---------------------------------
    @staticmethod
    def list_builtins() -> List[Dict[str, Any]]:
        from app.v1.skills.builtins import list_builtins

        return list_builtins()

    @staticmethod
    def import_builtin(
        db: Session, organization_id: UUID, user_id: Optional[UUID], slug: str
    ) -> SkillResponse:
        from app.v1.skills.builtins import get_builtin

        item = get_builtin(slug)
        if not item:
            raise NotFoundError("Builtin skill not found")
        existing = (
            db.query(Skill)
            .filter(Skill.organization_id == organization_id, Skill.slug == item["slug"])
            .first()
        )
        if existing:
            return SkillService._to(existing)
        return SkillService.create(
            db,
            organization_id,
            user_id,
            SkillCreate(
                name=item["name"],
                slug=item["slug"],
                description=item.get("description"),
                content=item.get("content") or "",
                source="builtin",
            ),
        )

    #---------------------------------
    # Library CRUD
    #---------------------------------
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: Optional[UUID], payload: SkillCreate) -> SkillResponse:
        slug = payload.slug or slugify(payload.name)
        if not slug:
            raise BadRequestError("Skill name must contain letters or digits")
        row = Skill(
            organization_id=organization_id,
            slug=slug,
            name=payload.name,
            description=payload.description,
            content=payload.content or "",
            tags=payload.tags or [],
            source=payload.source,
            status="draft",
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A skill with slug '{slug}' already exists") from exc
        return SkillService._to(row)

    @staticmethod
    def import_markdown(
        db: Session, organization_id: UUID, user_id: Optional[UUID], payload: SkillImport
    ) -> SkillResponse:
        meta, body = parse_skill_markdown(payload.markdown)
        name = meta.get("name") or (payload.slug or "").replace("-", " ").title()
        if not name:
            first = next((ln.lstrip("# ").strip() for ln in body.splitlines() if ln.strip()), "")
            name = first[:255]
        if not name:
            raise BadRequestError("Imported skill needs a name (frontmatter 'name:' or a heading)")
        return SkillService.create(
            db,
            organization_id,
            user_id,
            SkillCreate(
                name=name[:255],
                slug=payload.slug or meta.get("slug"),
                description=meta.get("description"),
                content=body,
                source="imported",
            ),
        )

    @staticmethod
    def import_from_url(
        db: Session, organization_id: UUID, user_id: Optional[UUID], url: str, slug: Optional[str] = None
    ) -> SkillResponse:
        import urllib.error
        import urllib.request
        from urllib.parse import urlparse

        cleaned = (url or "").strip()
        parsed = urlparse(cleaned)
        if parsed.scheme != "https" or not parsed.netloc:
            raise BadRequestError("Skill import URL must be https")
        host = parsed.netloc.lower()
        # Allowlist common raw hosts; block private/local targets.
        if host in {"localhost", "127.0.0.1", "0.0.0.0"} or host.endswith(".local"):
            raise BadRequestError("Skill import URL host is not allowed")
        if host.startswith("10.") or host.startswith("192.168.") or host.startswith("172."):
            raise BadRequestError("Skill import URL host is not allowed")
        req = urllib.request.Request(
            cleaned,
            headers={"User-Agent": "clinicle-intelligence-skill-import/1.0", "Accept": "text/plain,*/*"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:  # noqa: S310 — host checks above
                raw = resp.read(200_000 + 1)
        except urllib.error.URLError as exc:
            raise BadRequestError(f"Failed to fetch skill URL: {exc.reason}") from exc
        if len(raw) > 200_000:
            raise BadRequestError("Remote skill markdown exceeds 200KB")
        markdown = raw.decode("utf-8", errors="replace")
        from app.v1.skills.schema import SkillImport

        return SkillService.import_markdown(
            db, organization_id, user_id, SkillImport(markdown=markdown, slug=slug)
        )

    @staticmethod
    def list(db: Session, organization_id: UUID, status: Optional[str] = None) -> List[SkillResponse]:
        q = db.query(Skill).filter(Skill.organization_id == organization_id)
        if status:
            q = q.filter(Skill.status == status)
        return [SkillService._to(r, include_content=False) for r in q.order_by(Skill.name.asc()).limit(500).all()]

    @staticmethod
    def get(db: Session, organization_id: UUID, skill_id: UUID) -> SkillResponse:
        return SkillService._to(SkillService._get(db, organization_id, skill_id))

    @staticmethod
    def update(db: Session, organization_id: UUID, skill_id: UUID, payload: SkillUpdate) -> SkillResponse:
        row = SkillService._get(db, organization_id, skill_id)
        data = payload.model_dump(exclude_unset=True)
        changed = False
        for field in ("name", "description", "content", "tags"):
            if field in data and data[field] is not None and getattr(row, field) != data[field]:
                setattr(row, field, data[field])
                changed = True
        if changed:
            row.version = (row.version or 1) + 1
            # Edited content must be re-reviewed before it is live again.
            if row.status in ("approved", "rejected", "in_review"):
                row.status = "draft"
                row.reviewed_by = None
                row.reviewed_at = None
        db.commit()
        db.refresh(row)
        return SkillService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, skill_id: UUID) -> None:
        row = SkillService._get(db, organization_id, skill_id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # Review flow: draft -> in_review -> approved | rejected
    #---------------------------------
    @staticmethod
    def review_flags(db: Session, organization_id: UUID, skill_id: UUID) -> List[Dict[str, str]]:
        return scan_skill_content(SkillService._get(db, organization_id, skill_id).content)

    @staticmethod
    def submit(db: Session, organization_id: UUID, skill_id: UUID) -> SkillResponse:
        row = SkillService._get(db, organization_id, skill_id)
        if row.status not in ("draft", "rejected"):
            raise BadRequestError("Only draft or rejected skills can be submitted for review")
        row.status = "in_review"
        db.commit()
        db.refresh(row)
        return SkillService._to(row)

    @staticmethod
    def approve(
        db: Session, organization_id: UUID, skill_id: UUID, reviewer_id: Optional[UUID], note: Optional[str]
    ) -> SkillResponse:
        row = SkillService._get(db, organization_id, skill_id)
        if row.status != "in_review":
            raise BadRequestError("Only skills in review can be approved")
        if any(f["severity"] == "block" for f in scan_skill_content(row.content)):
            raise BadRequestError("Skill content failed review (credential detected); remove it and resubmit")
        SkillService._stamp(row, "approved", reviewer_id, note)
        db.commit()
        db.refresh(row)
        return SkillService._to(row)

    @staticmethod
    def reject(
        db: Session, organization_id: UUID, skill_id: UUID, reviewer_id: Optional[UUID], note: Optional[str]
    ) -> SkillResponse:
        row = SkillService._get(db, organization_id, skill_id)
        if row.status != "in_review":
            raise BadRequestError("Only skills in review can be rejected")
        SkillService._stamp(row, "rejected", reviewer_id, note)
        db.commit()
        db.refresh(row)
        return SkillService._to(row)

    @staticmethod
    def archive(db: Session, organization_id: UUID, skill_id: UUID) -> SkillResponse:
        row = SkillService._get(db, organization_id, skill_id)
        row.status = "archived"
        db.commit()
        db.refresh(row)
        return SkillService._to(row)

    #---------------------------------
    # Per-agent assignment (staged enable)
    #---------------------------------
    @staticmethod
    def list_for_agent(db: Session, organization_id: UUID, agent_id: UUID) -> List[AgentSkillResponse]:
        SkillService._agent_or_404(db, organization_id, agent_id)
        rows = (
            db.query(AgentSkill, Skill)
            .join(Skill, Skill.id == AgentSkill.skill_id)
            .filter(AgentSkill.agent_id == agent_id, AgentSkill.organization_id == organization_id)
            .order_by(Skill.name.asc())
            .all()
        )
        return [SkillService._assignment(link, skill) for link, skill in rows]

    @staticmethod
    def assign(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        agent_id: UUID,
        payload: AgentSkillAssign,
    ) -> AgentSkillResponse:
        SkillService._agent_or_404(db, organization_id, agent_id)
        skill = SkillService._get(db, organization_id, payload.skill_id)
        if skill.status == "archived":
            raise BadRequestError("Archived skills cannot be assigned")
        link = (
            db.query(AgentSkill)
            .filter(AgentSkill.agent_id == agent_id, AgentSkill.skill_id == skill.id)
            .first()
        )
        if link:
            link.enabled = payload.enabled
        else:
            link = AgentSkill(
                agent_id=agent_id,
                skill_id=skill.id,
                organization_id=organization_id,
                enabled=payload.enabled,
                assigned_by=user_id,
            )
            db.add(link)
        db.commit()
        return SkillService._assignment(link, skill)

    @staticmethod
    def unassign(db: Session, organization_id: UUID, agent_id: UUID, skill_id: UUID) -> None:
        SkillService._agent_or_404(db, organization_id, agent_id)
        link = (
            db.query(AgentSkill)
            .filter(
                AgentSkill.agent_id == agent_id,
                AgentSkill.skill_id == skill_id,
                AgentSkill.organization_id == organization_id,
            )
            .first()
        )
        if not link:
            raise NotFoundError("Skill is not assigned to this agent")
        db.delete(link)
        db.commit()

    #---------------------------------
    # Runtime helpers
    #---------------------------------
    @staticmethod
    def live_skills_for_agent(db: Session, organization_id: UUID, agent_id: Optional[UUID]) -> List[Skill]:
        if agent_id is None:
            return []
        return (
            db.query(Skill)
            .join(AgentSkill, AgentSkill.skill_id == Skill.id)
            .filter(
                AgentSkill.agent_id == agent_id,
                AgentSkill.organization_id == organization_id,
                AgentSkill.enabled.is_(True),
                Skill.status == "approved",
            )
            .order_by(Skill.name.asc())
            .all()
        )

    @staticmethod
    def find_live_skill(
        db: Session, organization_id: UUID, agent_id: Optional[UUID], slug: str
    ) -> Optional[Skill]:
        wanted = slugify(slug)
        for skill in SkillService.live_skills_for_agent(db, organization_id, agent_id):
            if skill.slug == wanted:
                return skill
        return None

    #---------------------------------
    # Internals
    #---------------------------------
    @staticmethod
    def _stamp(row: Skill, status: str, reviewer_id: Optional[UUID], note: Optional[str]) -> None:
        row.status = status
        row.reviewed_by = reviewer_id
        row.reviewed_at = datetime.now(timezone.utc)
        row.review_note = note

    @staticmethod
    def _get(db: Session, organization_id: UUID, skill_id: UUID) -> Skill:
        row = db.query(Skill).filter(Skill.id == skill_id, Skill.organization_id == organization_id).first()
        if not row:
            raise NotFoundError("Skill not found")
        return row

    @staticmethod
    def _agent_or_404(db: Session, organization_id: UUID, agent_id: UUID) -> Agent:
        row = db.query(Agent).filter(Agent.id == agent_id, Agent.organization_id == organization_id).first()
        if not row:
            raise NotFoundError("Agent not found")
        return row

    @staticmethod
    def _assignment(link: AgentSkill, skill: Skill) -> AgentSkillResponse:
        approved = skill.status == "approved"
        return AgentSkillResponse(
            agent_id=link.agent_id,
            skill_id=link.skill_id,
            enabled=bool(link.enabled),
            skill_name=skill.name,
            skill_slug=skill.slug,
            skill_status=skill.status,
            staged=bool(link.enabled) and not approved,
            live=bool(link.enabled) and approved,
        )

    @staticmethod
    def _to(row: Skill, include_content: bool = True) -> SkillResponse:
        return SkillResponse(
            id=row.id,
            organization_id=row.organization_id,
            slug=row.slug,
            name=row.name,
            description=row.description,
            content=(row.content or "") if include_content else "",
            source=row.source,
            status=row.status,
            version=row.version or 1,
            tags=row.tags or [],
            created_by=row.created_by,
            reviewed_by=row.reviewed_by,
            reviewed_at=row.reviewed_at,
            review_note=row.review_note,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
