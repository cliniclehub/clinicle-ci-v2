from sqlalchemy import Boolean, Column, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class Skill(Base):
    __tablename__ = "intelligence_skills"
    __table_args__ = (
        UniqueConstraint("organization_id", "slug", name="uq_intelligence_skills_org_slug"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    slug = Column(String(96), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    content = Column(Text, nullable=False, server_default=text("''"))
    source = Column(String(16), nullable=False, server_default=text("'authored'"))
    status = Column(String(16), nullable=False, server_default=text("'draft'"))
    version = Column(Integer, nullable=False, server_default=text("1"))
    tags = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    reviewed_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime(timezone=True), nullable=True)
    review_note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class AgentSkill(Base):
    __tablename__ = "agent_skills"
    __table_args__ = {"schema": SCHEMA}

    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), primary_key=True)
    skill_id = Column(
        UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.intelligence_skills.id", ondelete="CASCADE"), primary_key=True
    )
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    enabled = Column(Boolean, nullable=False, server_default=text("TRUE"))
    assigned_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
