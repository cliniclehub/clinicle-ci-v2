from sqlalchemy import BigInteger, Column, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func, text

from app.common.database_pool import Base
from app.common.schema_name import ORG_ID_FK, SCHEMA, USER_ID_FK


class OrgGraphNode(Base):
    __tablename__ = "org_graph_nodes"
    __table_args__ = {"schema": SCHEMA}

    id = Column(UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    label = Column(String(255), nullable=False)
    node_type = Column(String(64), nullable=False, server_default=text("'entity'"))
    node_metadata = Column("metadata", JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class OrgGraphEdge(Base):
    __tablename__ = "org_graph_edges"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    from_node_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.org_graph_nodes.id", ondelete="CASCADE"), nullable=False)
    to_node_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.org_graph_nodes.id", ondelete="CASCADE"), nullable=False)
    relation = Column(String(128), nullable=False, server_default=text("'related_to'"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class OrgGraphAuthApply(Base):
    __tablename__ = "org_graph_auth_applies"
    __table_args__ = {"schema": SCHEMA}

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), nullable=False)
    applied_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    summary = Column(Text, nullable=True)
    snapshot = Column(JSONB, nullable=False, server_default=text("'{}'::jsonb"))
    revision = Column(String(64), nullable=True)
    changes = Column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())


class OrgGraphLayout(Base):
    __tablename__ = "org_graph_layout"
    __table_args__ = {"schema": SCHEMA}

    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), primary_key=True)
    node_key = Column(String(320), primary_key=True)
    x = Column(Float, nullable=False, server_default=text("0"))
    y = Column(Float, nullable=False, server_default=text("0"))
    updated_by = Column(UUID(as_uuid=True), ForeignKey(USER_ID_FK, ondelete="SET NULL"), nullable=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now())


class OrgGraphOrchestrator(Base):
    __tablename__ = "org_graph_orchestrators"
    __table_args__ = {"schema": SCHEMA}

    organization_id = Column(UUID(as_uuid=True), ForeignKey(ORG_ID_FK, ondelete="CASCADE"), primary_key=True)
    agent_id = Column(UUID(as_uuid=True), ForeignKey(f"{SCHEMA}.agents.id", ondelete="CASCADE"), primary_key=True)
    position = Column(Integer, nullable=False, server_default=text("0"))
