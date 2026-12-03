-- P11: deferred hostable gaps — AccessMap staged apply, published apps, files, calendar rooms.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

-- AccessMap layout + orchestrator precedence (hosted; no OS ACLs)
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.org_graph_layout (
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    node_key VARCHAR(320) NOT NULL,
    x DOUBLE PRECISION NOT NULL DEFAULT 0,
    y DOUBLE PRECISION NOT NULL DEFAULT 0,
    updated_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, node_key)
);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.org_graph_orchestrators (
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (organization_id, agent_id)
);

CREATE INDEX IF NOT EXISTS ix_org_graph_orchestrators_org_pos
    ON __APP_SCHEMA__.org_graph_orchestrators (organization_id, position, agent_id);

-- Auth-apply ledger: store staged change batch + revision used
ALTER TABLE __APP_SCHEMA__.org_graph_auth_applies
    ADD COLUMN IF NOT EXISTS revision VARCHAR(64),
    ADD COLUMN IF NOT EXISTS changes JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Published apps catalog (hosted registry; no Netlify/Electron publish pipeline)
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.published_apps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    title VARCHAR(255) NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    source VARCHAR(32) NOT NULL DEFAULT 'hosted',
    access VARCHAR(32) NOT NULL DEFAULT 'link',
    status VARCHAR(32),
    thread_id UUID,
    manage_url TEXT,
    app_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_published_apps_organization_id
    ON __APP_SCHEMA__.published_apps (organization_id, published_at DESC);

-- Shared intelligence files browser (metadata over object-store / media assets)
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    path TEXT NOT NULL DEFAULT '/',
    media_asset_id UUID REFERENCES __APP_SCHEMA__.media_assets(id) ON DELETE SET NULL,
    content_type VARCHAR(128),
    size_bytes BIGINT,
    folder BOOLEAN NOT NULL DEFAULT FALSE,
    file_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_files_org_path_name UNIQUE (organization_id, path, name)
);

CREATE INDEX IF NOT EXISTS ix_intelligence_files_organization_id
    ON __APP_SCHEMA__.intelligence_files (organization_id, path);

-- Calendar multi-bot rooms (scheduled calls that open a room conversation)
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.calendar_calls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    bot_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    schedule JSONB NOT NULL DEFAULT '{}'::jsonb,
    duration_minutes INTEGER NOT NULL DEFAULT 30,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    room_id UUID REFERENCES __APP_SCHEMA__.conversations(id) ON DELETE SET NULL,
    next_run_at TIMESTAMPTZ,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_calendar_calls_organization_id
    ON __APP_SCHEMA__.calendar_calls (organization_id, next_run_at);
