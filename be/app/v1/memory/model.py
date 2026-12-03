from sqlalchemy import BigInteger, Boolean, Column, Date, DateTime, ForeignKey, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class MemoryEntry(Base):
    __tablename__ = "memory_entries"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), nullable=True)
    title = Column(String(255), nullable=False)
    content = Column(Text, nullable=False)
    tags = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    kind = Column(String(16), nullable=False, server_default=text("'note'"))
    topic = Column(String(128), nullable=True)
    pinned = Column(Boolean, nullable=False, server_default=text("FALSE"))
    entry_date = Column(Date, nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class MemoryRevision(Base):
    """Snapshot taken before an update so journal/entries can be reverted."""

    __tablename__ = "memory_revisions"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    entry_id = Column(
        UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.memory_entries.id", ondelete="CASCADE"), nullable=False
    )
    title = Column(String(255), nullable=False)
    content = Column(Text, nullable=False)
    topic = Column(String(128), nullable=True)
    kind = Column(String(16), nullable=False, server_default=text("'note'"))
    revised_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
