from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, String
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class ChannelHook(Base):
    __tablename__ = "intelligence_channel_hooks"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    kind = Column(String(32), nullable=False, server_default=text("'slack'"))
    enabled = Column(Boolean, nullable=False, server_default=text("FALSE"))
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    conversation_id = Column(
        UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.conversations.id", ondelete="SET NULL"), nullable=True
    )
    config = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    last_delivery_at = Column(DateTime(timezone=True), nullable=True)
    last_delivery_status = Column(String(32), nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class ChannelDelivery(Base):
    __tablename__ = "intelligence_channel_deliveries"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    channel_hook_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.intelligence_channel_hooks.id", ondelete="SET NULL"),
        nullable=True,
    )
    conversation_id = Column(
        UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.conversations.id", ondelete="SET NULL"), nullable=True
    )
    message_id = Column(
        BigInteger, ForeignKey(f"{SCHEMA}.conversation_messages.id", ondelete="SET NULL"), nullable=True
    )
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="SET NULL"), nullable=True)
    kind = Column(String(32), nullable=False, server_default=text("'slack'"))
    status = Column(String(32), nullable=False, server_default=text("'pending'"))
    target_ref = Column(String(128), nullable=True)
    detail = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
