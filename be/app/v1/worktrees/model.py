from sqlalchemy import Column, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text
from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK

class Worktree(Base):
    __tablename__ = "worktrees"
    __table_args__ = (UniqueConstraint("organization_id", "name", name="uq_worktrees_org_name"), {"schema": SCHEMA})
    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    branch_name = Column(String(255), nullable=False)
    status = Column(String(32), nullable=False, server_default=text("'active'"))
    notes = Column(Text, nullable=True)
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    path = Column(Text, nullable=True)
    remote_url = Column(Text, nullable=True)
    last_action = Column(String(64), nullable=True)
    last_action_at = Column(DateTime(timezone=True), nullable=True)
    last_action_result = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
