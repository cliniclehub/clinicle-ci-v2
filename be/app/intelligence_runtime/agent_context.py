"""Hosted equivalents of SOUL.md / MEMORY.md / skills folders for the turn engine.

Everything is read from Postgres (agent soul, org + agent memory, approved skills);
nothing touches the local disk.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger

class_logger = get_logger(__name__)

MAX_MEMORY_ENTRIES = 6
MAX_MEMORY_CHARS = 600
MAX_SKILLS_LISTED = 20


@dataclass
class AgentContext:
    soul: str = ""
    memory_block: str = ""
    skills_block: str = ""
    memory_entry_ids: List[str] = field(default_factory=list)
    skill_slugs: List[str] = field(default_factory=list)

    def render(self) -> str:
        parts: List[str] = []
        if self.memory_block:
            parts.append(f"Memory (most relevant first):\n{self.memory_block}")
        if self.skills_block:
            parts.append(
                "Skills available (call skill_read with the slug to load the full procedure):\n"
                f"{self.skills_block}"
            )
        return "\n\n".join(parts)


def build_agent_context(
    db: Optional[Session],
    organization_id: UUID,
    agent: Any,
    user_text: str,
) -> AgentContext:
    """Assemble soul + memory + skills for one turn. Never raises (degrades to empty)."""
    ctx = AgentContext(soul=(getattr(agent, "soul", None) or "") if agent is not None else "")
    if db is None:
        return ctx
    agent_id = getattr(agent, "id", None) if agent is not None else None

    memory_enabled = bool(getattr(agent, "memory_enabled", True)) if agent is not None else True
    if memory_enabled:
        try:
            from app.v1.memory.services import MemoryService

            rows = MemoryService.search_for_runtime(
                db, organization_id, agent_id, user_text, limit=MAX_MEMORY_ENTRIES
            )
            lines = []
            for row in rows:
                scope = "agent" if row.agent_id else "org"
                topic = f" [{row.topic}]" if row.topic else ""
                lines.append(f"- ({scope}{topic}) {row.title}: {row.content[:MAX_MEMORY_CHARS]}")
                ctx.memory_entry_ids.append(str(row.id))
            ctx.memory_block = "\n".join(lines)
        except Exception:  # noqa: BLE001 - context is best-effort
            class_logger.get_method_logger("build_agent_context").warning(
                "Memory context unavailable", exc_info=True
            )
            _safe_rollback(db)

    if agent_id is not None:
        try:
            from app.v1.skills.services import SkillService

            skills = SkillService.live_skills_for_agent(db, organization_id, agent_id)[:MAX_SKILLS_LISTED]
            ctx.skills_block = "\n".join(
                f"- {skill.slug}: {skill.name}" + (f" — {skill.description}" if skill.description else "")
                for skill in skills
            )
            ctx.skill_slugs = [skill.slug for skill in skills]
        except Exception:  # noqa: BLE001
            class_logger.get_method_logger("build_agent_context").warning(
                "Skills context unavailable", exc_info=True
            )
            _safe_rollback(db)
    return ctx


def _safe_rollback(db: Session) -> None:
    try:
        db.rollback()
    except Exception:  # noqa: BLE001
        pass
