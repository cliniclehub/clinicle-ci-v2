from sqlalchemy import Column, DateTime, ForeignKey, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text
from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK

class Meeting(Base):
    __tablename__ = "meetings"
    __table_args__ = {"schema": SCHEMA}
    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    title = Column(String(255), nullable=False)
    notes = Column(Text, nullable=True)
    scheduled_at = Column(DateTime(timezone=True), nullable=True)
    status = Column(String(32), nullable=False, server_default=text("'scheduled'"))
    platform = Column(String(32), nullable=True)
    meeting_url = Column(Text, nullable=True)
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    structured_notes = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    live_cards = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    transcript_text = Column(Text, nullable=True)
    join_mode = Column(String(32), nullable=False, server_default=text("'stub'"))
    join_error = Column(Text, nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
