from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class Conversation(Base):
    __tablename__ = "conversations"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    title = Column(String(255), nullable=False, server_default=text("'New conversation'"))
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    knowledge_base_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.knowledge_bases.id", ondelete="SET NULL"), nullable=True)
    status = Column(String(32), nullable=False, server_default=text("'active'"))
    mode = Column(String(16), nullable=False, server_default=text("'direct'"))
    participant_agent_ids = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    routing_mode = Column(String(32), nullable=False, server_default=text("'mention'"))
    turn_cursor = Column(Integer, nullable=False, server_default=text("0"))
    # DB FK added in 011 after intelligence_channel_hooks exists (avoid ORM cycle).
    channel_hook_id = Column(UUID(as_uuid=True), nullable=True)
    room_settings = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class ConversationMessage(Base):
    __tablename__ = "conversation_messages"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    conversation_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.conversations.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    role = Column(String(32), nullable=False)
    content = Column(Text, nullable=False)
    citations = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    tool_calls = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    pinned = Column(Boolean, nullable=False, server_default=text("FALSE"))
    metadata_ = Column("metadata", JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
