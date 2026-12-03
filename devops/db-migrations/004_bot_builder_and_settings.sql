-- Waves 6-7: Bot Builder artifacts, Intelligence settings, Computer sessions.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.bot_builder_artifacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    kind VARCHAR(32) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(32) NOT NULL DEFAULT 'draft',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_bot_builder_artifacts_kind CHECK (
        kind IN ('bots', 'sql', 'catalog', 'meaning', 'tools', 'teams', 'templates', 'policy')
    ),
    CONSTRAINT ck_bot_builder_artifacts_status CHECK (
        status IN ('draft', 'active', 'archived')
    )
);

CREATE INDEX IF NOT EXISTS ix_bot_builder_artifacts_org_kind
    ON __APP_SCHEMA__.bot_builder_artifacts (organization_id, kind, created_at DESC);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_settings (
    organization_id UUID PRIMARY KEY REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    providers JSONB NOT NULL DEFAULT '{}'::jsonb,
    desktops JSONB NOT NULL DEFAULT '{}'::jsonb,
    vault JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.computer_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    label VARCHAR(255) NOT NULL,
    session_type VARCHAR(32) NOT NULL DEFAULT 'browser',
    status VARCHAR(32) NOT NULL DEFAULT 'idle',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_computer_sessions_type CHECK (session_type IN ('browser', 'computer')),
    CONSTRAINT ck_computer_sessions_status CHECK (
        status IN ('idle', 'running', 'stopped', 'error')
    )
);

CREATE INDEX IF NOT EXISTS ix_computer_sessions_org
    ON __APP_SCHEMA__.computer_sessions (organization_id, created_at DESC);
