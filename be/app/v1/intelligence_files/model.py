from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class IntelligenceFile(Base):
    __tablename__ = "intelligence_files"
    __table_args__ = (
        UniqueConstraint("organization_id", "path", "name", name="uq_intelligence_files_org_path_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    path = Column(Text, nullable=False, server_default=text("'/'"))
    media_asset_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.media_assets.id", ondelete="SET NULL"), nullable=True)
    content_type = Column(String(128), nullable=True)
    size_bytes = Column(BigInteger, nullable=True)
    folder = Column(Boolean, nullable=False, server_default=text("FALSE"))
    file_metadata = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())
