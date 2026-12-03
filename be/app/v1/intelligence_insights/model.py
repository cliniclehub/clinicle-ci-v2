from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class IntelligenceUsageEvent(Base):
    __tablename__ = "intelligence_usage_events"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    event_type = Column(String(64), nullable=False)
    resource_type = Column(String(64), nullable=True)
    resource_id = Column(UUID(as_uuid=True), nullable=True)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    event_metadata = Column("metadata", JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class IntelligenceAlertRule(Base):
    __tablename__ = "intelligence_alert_rules"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", name="uq_intelligence_alert_rules_org_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    metric_key = Column(String(64), nullable=False)
    threshold_value = Column(Integer, nullable=False, server_default=text("0"))
    comparison = Column(String(16), nullable=False, server_default=text("'gte'"))
    is_enabled = Column(Boolean, nullable=False, server_default=text("TRUE"))
    last_fired_at = Column(DateTime(timezone=True), nullable=True)
    last_metric_value = Column(Integer, nullable=True)
    fire_count = Column(Integer, nullable=False, server_default=text("0"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class IntelligenceAlertFiring(Base):
    __tablename__ = "intelligence_alert_firings"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    alert_rule_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.intelligence_alert_rules.id", ondelete="CASCADE"),
        nullable=False,
    )
    metric_key = Column(String(64), nullable=False)
    metric_value = Column(Integer, nullable=False)
    threshold_value = Column(Integer, nullable=False)
    comparison = Column(String(16), nullable=False)
    detail = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class IntelligenceTrace(Base):
    __tablename__ = "intelligence_traces"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    trace_type = Column(String(64), nullable=False)
    resource_type = Column(String(64), nullable=True)
    resource_id = Column(UUID(as_uuid=True), nullable=True)
    status = Column(String(32), nullable=False, server_default=text("'ok'"))
    detail = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
