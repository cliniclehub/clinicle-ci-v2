from sqlalchemy import BigInteger, Column, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.sql import func, text
from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK

class IntelligenceTeam(Base):
    __tablename__ = "intelligence_teams"
    __table_args__ = (UniqueConstraint("organization_id", "name", name="uq_intelligence_teams_org_name"), {"schema": SCHEMA})
    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())

class IntelligenceTeamMember(Base):
    __tablename__ = "intelligence_team_members"
    __table_args__ = (UniqueConstraint("team_id", "user_id", name="uq_intelligence_team_members"), {"schema": SCHEMA})
    id = Column(BigInteger, primary_key=True, autoincrement=True)
    team_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.intelligence_teams.id", ondelete="CASCADE"), nullable=False)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    user_id = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="CASCADE"), nullable=False)
    role_label = Column(String(64), nullable=False, server_default=text("'member'"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
