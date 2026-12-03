from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK

_AUDIENCE_DEFAULT = text("""'{"everyone": true, "teams": [], "people": []}'::jsonb""")


def _org_fk():
    return Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)


def _user_fk(**kwargs):
    return Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True, **kwargs)


def _created_at():
    return Column(DateTime(timezone=True), nullable=False, server_default=func.now())


#---------------------------------
# Generic artifacts (legacy, kept for compatibility)
#---------------------------------
class BotBuilderArtifact(Base):
    __tablename__ = "bot_builder_artifacts"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    kind = Column(String(32), nullable=False)
    name = Column(String(255), nullable=False)
    description = Column(Text, nullable=True)
    payload = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status = Column(String(32), nullable=False, server_default=text("'draft'"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


#---------------------------------
# SQL connectors + mapping sets
#---------------------------------
class BotBuilderSqlConnector(Base):
    __tablename__ = "bot_builder_sql_connectors"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", name="uq_bb_sql_connectors_org_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    name = Column(String(100), nullable=False)
    host = Column(String(253), nullable=False)
    port = Column(Integer, nullable=False, server_default=text("1433"))
    database_name = Column(String(128), nullable=False)
    username = Column(String(128), nullable=False)
    credential_ref = Column(String(255), nullable=True)
    encrypt = Column(Boolean, nullable=False, server_default=text("TRUE"))
    trust_server_certificate = Column(Boolean, nullable=False, server_default=text("FALSE"))
    max_rows = Column(Integer, nullable=False, server_default=text("500"))
    timeout_ms = Column(Integer, nullable=False, server_default=text("30000"))
    tier = Column(String(16), nullable=False, server_default=text("'general'"))
    status = Column(String(16), nullable=False, server_default=text("'active'"))
    created_by = _user_fk()
    created_at = _created_at()
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class BotBuilderSqlMappingSet(Base):
    __tablename__ = "bot_builder_sql_mapping_sets"
    __table_args__ = (
        UniqueConstraint("organization_id", "set_key", "version", name="uq_bb_sql_mapping_sets_version"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    set_key = Column(UUID(as_uuid=True), nullable=False, server_default=text("gen_random_uuid()"))
    version = Column(Integer, nullable=False, server_default=text("1"))
    connector_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.bot_builder_sql_connectors.id", ondelete="RESTRICT"),
        nullable=False,
    )
    name = Column(String(100), nullable=False)
    status = Column(String(16), nullable=False, server_default=text("'draft'"))
    definition = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    schema_hash = Column(String(64), nullable=False, server_default=text("''"))
    audience = Column(JSONB, nullable=False, server_default=_AUDIENCE_DEFAULT)
    created_by = _user_fk()
    created_at = _created_at()
    approved_by = _user_fk()
    approved_at = Column(DateTime(timezone=True), nullable=True)


class BotBuilderSqlMappingApproval(Base):
    __tablename__ = "bot_builder_sql_mapping_approvals"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = _org_fk()
    mapping_set_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.bot_builder_sql_mapping_sets.id", ondelete="CASCADE"),
        nullable=False,
    )
    set_key = Column(UUID(as_uuid=True), nullable=False)
    version = Column(Integer, nullable=False)
    action = Column(String(16), nullable=False)
    actor_id = _user_fk()
    note = Column(Text, nullable=False, server_default=text("''"))
    created_at = _created_at()


#---------------------------------
# Catalog
#---------------------------------
class BotBuilderCatalogSnapshot(Base):
    __tablename__ = "bot_builder_catalog_snapshots"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    connector_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.bot_builder_sql_connectors.id", ondelete="CASCADE"),
        nullable=False,
    )
    fingerprint = Column(String(64), nullable=False)
    objects = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    object_count = Column(Integer, nullable=False, server_default=text("0"))
    taken_by = _user_fk()
    taken_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class BotBuilderCatalogProposal(Base):
    __tablename__ = "bot_builder_catalog_proposals"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    snapshot_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.bot_builder_catalog_snapshots.id", ondelete="CASCADE"),
        nullable=False,
    )
    connector_id = Column(
        UUID(as_uuid=True),
        ForeignKey(f"{SCHEMA}.bot_builder_sql_connectors.id", ondelete="CASCADE"),
        nullable=False,
    )
    object_name = Column(String(256), nullable=False)
    status = Column(String(16), nullable=False, server_default=text("'pending'"))
    payload = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    provenance = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    reviewed_by = _user_fk()
    reviewed_at = Column(DateTime(timezone=True), nullable=True)
    mapping_set_key = Column(UUID(as_uuid=True), nullable=True)
    created_at = _created_at()


#---------------------------------
# Semantic / meaning
#---------------------------------
class BotBuilderSemanticDefinition(Base):
    __tablename__ = "bot_builder_semantic_definitions"
    __table_args__ = (
        UniqueConstraint("organization_id", "def_key", "version", name="uq_bb_semantic_definitions_version"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    def_key = Column(String(64), nullable=False)
    version = Column(Integer, nullable=False, server_default=text("1"))
    kind = Column(String(16), nullable=False)
    name = Column(String(100), nullable=False)
    description = Column(Text, nullable=False, server_default=text("''"))
    mapping_set_key = Column(UUID(as_uuid=True), nullable=True)
    definition = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status = Column(String(16), nullable=False, server_default=text("'draft'"))
    created_by = _user_fk()
    created_at = _created_at()
    approved_by = _user_fk()
    approved_at = Column(DateTime(timezone=True), nullable=True)


#---------------------------------
# Tools registry
#---------------------------------
class BotBuilderTool(Base):
    __tablename__ = "bot_builder_tools"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", name="uq_bb_tools_org_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    name = Column(String(100), nullable=False)
    description = Column(Text, nullable=False, server_default=text("''"))
    kind = Column(String(16), nullable=False)
    url = Column(String(2000), nullable=True)
    signing_secret_ref = Column(String(255), nullable=True)
    status = Column(String(16), nullable=False, server_default=text("'active'"))
    created_by = _user_fk()
    created_at = _created_at()
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


#---------------------------------
# Bot configs + publications + templates
#---------------------------------
class BotBuilderBotConfig(Base):
    __tablename__ = "bot_builder_bot_configs"
    __table_args__ = (
        UniqueConstraint("organization_id", "agent_id", "version", name="uq_bb_bot_configs_version"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), nullable=False)
    version = Column(Integer, nullable=False)
    status = Column(String(16), nullable=False, server_default=text("'draft'"))
    bot_type = Column(String(16), nullable=False, server_default=text("'custom'"))
    config = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    config_hash = Column(String(64), nullable=False, server_default=text("''"))
    validation = Column(JSONB, nullable=True)
    validated_at = Column(DateTime(timezone=True), nullable=True)
    note = Column(String(500), nullable=False, server_default=text("''"))
    created_by = _user_fk()
    created_at = _created_at()
    published_by = _user_fk()
    published_at = Column(DateTime(timezone=True), nullable=True)


class BotBuilderPublication(Base):
    __tablename__ = "bot_builder_publications"
    __table_args__ = {"schema": SCHEMA}

    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), primary_key=True)
    organization_id = _org_fk()
    version = Column(Integer, nullable=False)
    state = Column(String(16), nullable=False, server_default=text("'active'"))
    updated_by = _user_fk()
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class BotBuilderTemplate(Base):
    __tablename__ = "bot_builder_templates"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", name="uq_bb_templates_org_name"),
        {"schema": SCHEMA},
    )

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = _org_fk()
    name = Column(String(100), nullable=False)
    description = Column(Text, nullable=False, server_default=text("''"))
    bot_type = Column(String(16), nullable=False, server_default=text("'custom'"))
    config = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    status = Column(String(16), nullable=False, server_default=text("'active'"))
    created_by = _user_fk()
    created_at = _created_at()
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


#---------------------------------
# Policy, runs, audit
#---------------------------------
class BotBuilderPolicy(Base):
    __tablename__ = "bot_builder_policy"
    __table_args__ = {"schema": SCHEMA}

    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), primary_key=True)
    revision = Column(Integer, nullable=False, server_default=text("0"))
    modes = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    sql_agent_template = Column(Boolean, nullable=False, server_default=text("FALSE"))
    updated_by = _user_fk()
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class BotBuilderRun(Base):
    __tablename__ = "bot_builder_runs"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = _org_fk()
    run_kind = Column(String(32), nullable=False)
    status = Column(String(16), nullable=False, server_default=text("'succeeded'"))
    target_kind = Column(String(32), nullable=False)
    target_id = Column(String(64), nullable=False)
    summary = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    duration_ms = Column(Integer, nullable=True)
    created_by = _user_fk()
    created_at = _created_at()


class BotBuilderAuditEvent(Base):
    __tablename__ = "bot_builder_audit_events"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = _org_fk()
    actor_id = _user_fk()
    action = Column(String(64), nullable=False)
    target_kind = Column(String(32), nullable=False)
    target_id = Column(String(64), nullable=False)
    outcome = Column(String(16), nullable=False, server_default=text("'allowed'"))
    detail = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_at = _created_at()
