from sqlalchemy import Column, DateTime, ForeignKey
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA


class IntelligenceSettings(Base):
    __tablename__ = "intelligence_settings"
    __table_args__ = {"schema": SCHEMA}

    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), primary_key=True)
    providers = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    engines = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    bot_defaults = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    desktops = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    vault = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    usage_hooks = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
