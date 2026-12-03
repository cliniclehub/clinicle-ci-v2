from sqlalchemy import Column, DateTime, ForeignKey, String
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class CompanionDevice(Base):
    """Hosted companion/phone device. Stores only hashes of pairing codes and device tokens."""

    __tablename__ = "companion_devices"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    label = Column(String(255), nullable=False)
    platform = Column(String(32), nullable=False, server_default=text("'unknown'"))
    status = Column(String(16), nullable=False, server_default=text("'pending'"))
    pairing_code_hash = Column(String(64), nullable=True)
    pairing_expires_at = Column(DateTime(timezone=True), nullable=True)
    device_token_hash = Column(String(64), nullable=True)
    device_info = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    paired_at = Column(DateTime(timezone=True), nullable=True)
    last_seen_at = Column(DateTime(timezone=True), nullable=True)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class CompanionCommand(Base):
    """Staff → device command inbox for hosted companion (poll on heartbeat / commands endpoint)."""

    __tablename__ = "companion_commands"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    device_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.companion_devices.id", ondelete="CASCADE"),
        nullable=False,
    )
    kind = Column(String(64), nullable=False)
    payload = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status = Column(String(16), nullable=False, server_default=text("'pending'"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    delivered_at = Column(DateTime(timezone=True), nullable=True)
    acked_at = Column(DateTime(timezone=True), nullable=True)
