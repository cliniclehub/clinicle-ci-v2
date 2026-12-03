from sqlalchemy import Column, DateTime, ForeignKey, Integer, LargeBinary, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class ComputerSession(Base):
    __tablename__ = "computer_sessions"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    label = Column(String(255), nullable=False)
    session_type = Column(String(32), nullable=False, server_default=text("'browser'"))
    status = Column(String(32), nullable=False, server_default=text("'idle'"))
    # "metadata" is reserved on declarative models; map the DB column to another attribute.
    session_metadata = Column("metadata", JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    profile_id = Column(String(64), nullable=True)
    engine = Column(String(32), nullable=False, server_default=text("'none'"))
    current_url = Column(Text, nullable=True)
    current_title = Column(String(500), nullable=True)
    step_count = Column(Integer, nullable=False, server_default=text("0"))
    last_action_at = Column(DateTime(timezone=True), nullable=True)
    started_at = Column(DateTime(timezone=True), nullable=True)
    stopped_at = Column(DateTime(timezone=True), nullable=True)
    last_error = Column(Text, nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class ComputerArtifact(Base):
    __tablename__ = "computer_artifacts"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    session_id = Column(
        UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.computer_sessions.id", ondelete="CASCADE"), nullable=False
    )
    kind = Column(String(16), nullable=False)
    name = Column(String(255), nullable=False)
    mime_type = Column(String(128), nullable=False, server_default=text("'application/octet-stream'"))
    size_bytes = Column(Integer, nullable=False, server_default=text("0"))
    data = Column(LargeBinary, nullable=True)
    storage_key = Column(String(512), nullable=True)
    step_index = Column(Integer, nullable=False, server_default=text("0"))
    detail = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
