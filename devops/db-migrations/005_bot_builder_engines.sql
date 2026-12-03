-- Wave P3: typed Bot Builder engines (SQL connectors/mappings, catalog, semantic meaning,
-- task tools, bot configs + publications, templates, policy, runs, audit).
-- Spec: __clinicle-intelligence-old/be/ai/server/agent-platform/*
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).
-- The generic bot_builder_artifacts table from 004 is kept for backwards compatibility.

------------------------------------------------------------------------------
-- SQL connectors (credentials are never stored; only a vault reference)
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_sql_connectors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    host VARCHAR(253) NOT NULL,
    port INTEGER NOT NULL DEFAULT 1433,
    database_name VARCHAR(128) NOT NULL,
    username VARCHAR(128) NOT NULL,
    credential_ref VARCHAR(255),
    encrypt BOOLEAN NOT NULL DEFAULT TRUE,
    trust_server_certificate BOOLEAN NOT NULL DEFAULT FALSE,
    max_rows INTEGER NOT NULL DEFAULT 500,
    timeout_ms INTEGER NOT NULL DEFAULT 30000,
    tier VARCHAR(16) NOT NULL DEFAULT 'general',
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_bb_sql_connectors_org_name UNIQUE (organization_id, name),
    CONSTRAINT ck_bb_sql_connectors_port CHECK (port BETWEEN 1 AND 65535),
    CONSTRAINT ck_bb_sql_connectors_max_rows CHECK (max_rows BETWEEN 1 AND 5000),
    CONSTRAINT ck_bb_sql_connectors_timeout CHECK (timeout_ms BETWEEN 1000 AND 120000),
    CONSTRAINT ck_bb_sql_connectors_tier CHECK (tier IN ('general', 'finance', 'restricted')),
    CONSTRAINT ck_bb_sql_connectors_status CHECK (status IN ('active', 'disabled'))
);

------------------------------------------------------------------------------
-- SQL mapping sets: versioned (set_key, version); draft -> approved -> retired
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_sql_mapping_sets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    set_key UUID NOT NULL DEFAULT gen_random_uuid(),
    version INTEGER NOT NULL DEFAULT 1,
    connector_id UUID NOT NULL REFERENCES __APP_SCHEMA__.bot_builder_sql_connectors(id) ON DELETE RESTRICT,
    name VARCHAR(100) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    definition JSONB NOT NULL DEFAULT '{}'::jsonb,
    schema_hash VARCHAR(64) NOT NULL DEFAULT '',
    audience JSONB NOT NULL DEFAULT '{"everyone": true, "teams": [], "people": []}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    CONSTRAINT uq_bb_sql_mapping_sets_version UNIQUE (organization_id, set_key, version),
    CONSTRAINT ck_bb_sql_mapping_sets_version CHECK (version > 0),
    CONSTRAINT ck_bb_sql_mapping_sets_status CHECK (status IN ('draft', 'approved', 'retired'))
);

CREATE INDEX IF NOT EXISTS ix_bb_sql_mapping_sets_org_key
    ON __APP_SCHEMA__.bot_builder_sql_mapping_sets (organization_id, set_key, status);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_sql_mapping_approvals (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    mapping_set_id UUID NOT NULL REFERENCES __APP_SCHEMA__.bot_builder_sql_mapping_sets(id) ON DELETE CASCADE,
    set_key UUID NOT NULL,
    version INTEGER NOT NULL,
    action VARCHAR(16) NOT NULL,
    actor_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bb_sql_mapping_approvals_action CHECK (action IN ('propose', 'approve', 'retire'))
);

CREATE INDEX IF NOT EXISTS ix_bb_sql_mapping_approvals_set
    ON __APP_SCHEMA__.bot_builder_sql_mapping_approvals (mapping_set_id, id);

------------------------------------------------------------------------------
-- Catalog: schema snapshots and reviewable proposals
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_catalog_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    connector_id UUID NOT NULL REFERENCES __APP_SCHEMA__.bot_builder_sql_connectors(id) ON DELETE CASCADE,
    fingerprint VARCHAR(64) NOT NULL,
    objects JSONB NOT NULL DEFAULT '[]'::jsonb,
    object_count INTEGER NOT NULL DEFAULT 0,
    taken_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    taken_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_bb_catalog_snapshots_connector
    ON __APP_SCHEMA__.bot_builder_catalog_snapshots (organization_id, connector_id, taken_at DESC);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_catalog_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    snapshot_id UUID NOT NULL REFERENCES __APP_SCHEMA__.bot_builder_catalog_snapshots(id) ON DELETE CASCADE,
    connector_id UUID NOT NULL REFERENCES __APP_SCHEMA__.bot_builder_sql_connectors(id) ON DELETE CASCADE,
    object_name VARCHAR(256) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    provenance JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    mapping_set_key UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bb_catalog_proposals_status CHECK (status IN ('pending', 'accepted', 'rejected'))
);

CREATE INDEX IF NOT EXISTS ix_bb_catalog_proposals_snapshot
    ON __APP_SCHEMA__.bot_builder_catalog_proposals (organization_id, snapshot_id, status);

------------------------------------------------------------------------------
-- Semantic / meaning definitions (metrics, entities, terms, value aliases)
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_semantic_definitions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    def_key VARCHAR(64) NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    kind VARCHAR(16) NOT NULL,
    name VARCHAR(100) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    mapping_set_key UUID,
    definition JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    CONSTRAINT uq_bb_semantic_definitions_version UNIQUE (organization_id, def_key, version),
    CONSTRAINT ck_bb_semantic_definitions_kind CHECK (kind IN ('metric', 'entity', 'term', 'value')),
    CONSTRAINT ck_bb_semantic_definitions_status CHECK (status IN ('draft', 'approved', 'retired'))
);

CREATE INDEX IF NOT EXISTS ix_bb_semantic_definitions_org
    ON __APP_SCHEMA__.bot_builder_semantic_definitions (organization_id, kind, status);

------------------------------------------------------------------------------
-- Task tools registry (follow_up | webhook); signing secrets only by vault ref
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_tools (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind VARCHAR(16) NOT NULL,
    url VARCHAR(2000),
    signing_secret_ref VARCHAR(255),
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_bb_tools_org_name UNIQUE (organization_id, name),
    CONSTRAINT ck_bb_tools_kind CHECK (kind IN ('follow_up', 'webhook')),
    CONSTRAINT ck_bb_tools_status CHECK (status IN ('active', 'disabled')),
    CONSTRAINT ck_bb_tools_webhook_url CHECK (kind <> 'webhook' OR url IS NOT NULL)
);

------------------------------------------------------------------------------
-- Bot capability configs (versioned) + publications
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_bot_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    bot_type VARCHAR(16) NOT NULL DEFAULT 'custom',
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    config_hash VARCHAR(64) NOT NULL DEFAULT '',
    validation JSONB,
    validated_at TIMESTAMPTZ,
    note VARCHAR(500) NOT NULL DEFAULT '',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    published_at TIMESTAMPTZ,
    CONSTRAINT uq_bb_bot_configs_version UNIQUE (organization_id, agent_id, version),
    CONSTRAINT ck_bb_bot_configs_version CHECK (version > 0),
    CONSTRAINT ck_bb_bot_configs_status CHECK (status IN ('draft', 'published', 'superseded', 'archived')),
    CONSTRAINT ck_bb_bot_configs_type CHECK (
        bot_type IN ('document', 'analytics', 'workflow', 'hybrid', 'orchestrator', 'custom')
    )
);

CREATE INDEX IF NOT EXISTS ix_bb_bot_configs_agent
    ON __APP_SCHEMA__.bot_builder_bot_configs (organization_id, agent_id, status);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_publications (
    agent_id UUID PRIMARY KEY REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'active',
    updated_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bb_publications_state CHECK (state IN ('active', 'disabled', 'archived'))
);

CREATE INDEX IF NOT EXISTS ix_bb_publications_org
    ON __APP_SCHEMA__.bot_builder_publications (organization_id, state);

------------------------------------------------------------------------------
-- Bot templates (starting points per bot type)
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    bot_type VARCHAR(16) NOT NULL DEFAULT 'custom',
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_bb_templates_org_name UNIQUE (organization_id, name),
    CONSTRAINT ck_bb_templates_type CHECK (
        bot_type IN ('document', 'analytics', 'workflow', 'hybrid', 'orchestrator', 'custom')
    ),
    CONSTRAINT ck_bb_templates_status CHECK (status IN ('active', 'archived'))
);

------------------------------------------------------------------------------
-- Builder policy (per organization, optimistic revision)
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_policy (
    organization_id UUID PRIMARY KEY REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 0,
    modes JSONB NOT NULL DEFAULT '{}'::jsonb,
    sql_agent_template BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

------------------------------------------------------------------------------
-- Runs ledger (validation / publish / catalog scans / mapping checks) and audit
------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_runs (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    run_kind VARCHAR(32) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'succeeded',
    target_kind VARCHAR(32) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    duration_ms INTEGER,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bb_runs_status CHECK (status IN ('succeeded', 'failed'))
);

CREATE INDEX IF NOT EXISTS ix_bb_runs_org
    ON __APP_SCHEMA__.bot_builder_runs (organization_id, id DESC);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_audit_events (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    actor_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    action VARCHAR(64) NOT NULL,
    target_kind VARCHAR(32) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    outcome VARCHAR(16) NOT NULL DEFAULT 'allowed',
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bb_audit_outcome CHECK (outcome IN ('allowed', 'denied', 'error'))
);

CREATE INDEX IF NOT EXISTS ix_bb_audit_org
    ON __APP_SCHEMA__.bot_builder_audit_events (organization_id, id DESC);
CREATE INDEX IF NOT EXISTS ix_bb_audit_target
    ON __APP_SCHEMA__.bot_builder_audit_events (organization_id, target_kind, target_id);
