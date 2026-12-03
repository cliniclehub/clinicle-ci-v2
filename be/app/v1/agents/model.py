from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, String, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class Agent(Base):
    __tablename__ = "agents"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", name="uq_agents_org_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    name = Column(String(255), nullable=False)
    title = Column(String(255), nullable=True)
    description = Column(Text, nullable=True)
    instructions = Column(Text, nullable=False, server_default=text("''"))
    soul = Column(Text, nullable=False, server_default=text("''"))
    reply_style = Column(String(32), nullable=False, server_default=text("'default'"))
    model_choice = Column(String(128), nullable=False, server_default=text("'platform-default'"))
    model_fallback = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    approval_level = Column(String(32), nullable=False, server_default=text("'ask'"))
    visibility = Column(String(32), nullable=False, server_default=text("'everyone'"))
    browser_enabled = Column(Boolean, nullable=False, server_default=text("FALSE"))
    memory_enabled = Column(Boolean, nullable=False, server_default=text("TRUE"))
    voice_enabled = Column(Boolean, nullable=False, server_default=text("FALSE"))
    knowledge_base_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.knowledge_bases.id", ondelete="SET NULL"),
        nullable=True,
    )
    access_config = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    avatar = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    computer = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    cwd = Column(String(500), nullable=True)
    mcp_servers = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    connector_grants = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    tool_scope = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    outbound_policy = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    chief_of_staff = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    slack = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    data_room = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    is_active = Column(Boolean, nullable=False, server_default=text("TRUE"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class AgentRevision(Base):
    __tablename__ = "agent_revisions"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), nullable=False)
    changed_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    action = Column(String(16), nullable=False, server_default=text("'update'"))
    changed_fields = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    before_state = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    after_state = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
