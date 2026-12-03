import re
from datetime import datetime
from typing import List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

SKILL_STATUSES = ("draft", "in_review", "approved", "rejected", "archived")
SKILL_SOURCES = ("authored", "imported", "learned", "builtin")
_SLUG_RE = re.compile(r"[^a-z0-9]+")


def slugify(value: str) -> str:
    slug = _SLUG_RE.sub("-", (value or "").strip().lower()).strip("-")
    return slug[:96]


class SkillCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    slug: Optional[str] = Field(None, max_length=96)
    description: Optional[str] = Field(None, max_length=2000)
    content: str = Field("", max_length=100000)
    tags: List[str] = Field(default_factory=list)
    source: str = "authored"

    @field_validator("slug")
    @classmethod
    def _slug(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        cleaned = slugify(value)
        if not cleaned:
            raise ValueError("slug must contain letters or digits")
        return cleaned

    @field_validator("source")
    @classmethod
    def _source(cls, value: str) -> str:
        if value not in SKILL_SOURCES:
            raise ValueError("source must be authored, imported, learned, or builtin")
        return value


class SkillUpdate(CamelModel):
    name: Optional[str] = Field(None, min_length=1, max_length=255)
    description: Optional[str] = Field(None, max_length=2000)
    content: Optional[str] = Field(None, max_length=100000)
    tags: Optional[List[str]] = None


class SkillImport(CamelModel):
    """Import a SKILL.md document (optional YAML-ish frontmatter with name/description)."""

    markdown: str = Field(..., min_length=1, max_length=200000)
    slug: Optional[str] = Field(None, max_length=96)


class SkillImportUrl(CamelModel):
    """Fetch a raw SKILL.md from an https URL (GitHub raw / gist / public docs)."""

    url: str = Field(..., min_length=8, max_length=2000)
    slug: Optional[str] = Field(None, max_length=96)


class SkillReview(CamelModel):
    note: Optional[str] = Field(None, max_length=2000)


class SkillResponse(CamelModel):
    id: UUID
    organization_id: UUID
    slug: str
    name: str
    description: Optional[str] = None
    content: str = ""
    source: str
    status: str
    version: int
    tags: List[str] = Field(default_factory=list)
    created_by: Optional[UUID] = None
    reviewed_by: Optional[UUID] = None
    reviewed_at: Optional[datetime] = None
    review_note: Optional[str] = None
    created_at: datetime
    updated_at: datetime


class AgentSkillAssign(CamelModel):
    skill_id: UUID
    enabled: bool = True


class AgentSkillResponse(CamelModel):
    agent_id: UUID
    skill_id: UUID
    enabled: bool
    skill_name: str
    skill_slug: str
    skill_status: str
    # staged = enabled by an admin but the skill is not approved yet, so the runtime ignores it.
    staged: bool
    live: bool
