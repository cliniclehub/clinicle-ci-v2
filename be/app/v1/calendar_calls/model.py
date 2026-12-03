from sqlalchemy import Column, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class CalendarCall(Base):
    __tablename__ = "calendar_calls"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(120), nullable=False)
    description = Column(Text, nullable=False, server_default=text("''"))
    bot_ids = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    schedule = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    duration_minutes = Column(Integer, nullable=False, server_default=text("30"))
    attachments = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    room_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.conversations.id", ondelete="SET NULL"), nullable=True)
    next_run_at = Column(DateTime(timezone=True), nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
