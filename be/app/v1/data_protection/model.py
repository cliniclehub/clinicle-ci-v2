from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, Integer, String
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class DataProtectionPolicy(Base):
    __tablename__ = "data_protection_policies"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False, unique=True)
    knowledge_base_allowance = Column(String(32), nullable=False, server_default=text("'local-only'"))
    conversations_allowance = Column(String(32), nullable=False, server_default=text("'local-only'"))
    speech_allowance = Column(String(32), nullable=False, server_default=text("'local-only'"))
    deidentify_enabled = Column(Boolean, nullable=False, server_default=text("TRUE"))
    refuse_unmasked = Column(Boolean, nullable=False, server_default=text("FALSE"))
    approved_instances = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    phi_matrix = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    admin_overlay = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class DataProtectionAuditEvent(Base):
    __tablename__ = "data_protection_audit_events"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    purpose = Column(String(64), nullable=False)
    decision = Column(String(32), nullable=False)
    redaction_count = Column(Integer, nullable=False, server_default=text("0"))
    resource_type = Column(String(64), nullable=True)
    resource_id = Column(UUID(as_uuid=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
