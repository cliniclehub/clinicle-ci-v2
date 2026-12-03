-- Wave P4: computer/browser session control + evidence artifacts.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

ALTER TABLE __APP_SCHEMA__.computer_sessions
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS profile_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS engine VARCHAR(32) NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS current_url TEXT,
    ADD COLUMN IF NOT EXISTS current_title VARCHAR(500),
    ADD COLUMN IF NOT EXISTS step_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_action_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE INDEX IF NOT EXISTS ix_computer_sessions_agent
    ON __APP_SCHEMA__.computer_sessions (organization_id, agent_id);

-- Evidence: screenshots, extracted text, and recorded steps. Small blobs inline (<= 2 MB,
-- enforced by the service); larger payloads must use object storage (storage_key).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.computer_artifacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    session_id UUID NOT NULL REFERENCES __APP_SCHEMA__.computer_sessions(id) ON DELETE CASCADE,
    kind VARCHAR(16) NOT NULL,
    name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    data BYTEA,
    storage_key VARCHAR(512),
    step_index INTEGER NOT NULL DEFAULT 0,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_computer_artifacts_kind CHECK (kind IN ('screenshot', 'text', 'step', 'log'))
);

CREATE INDEX IF NOT EXISTS ix_computer_artifacts_session
    ON __APP_SCHEMA__.computer_artifacts (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_computer_artifacts_org
    ON __APP_SCHEMA__.computer_artifacts (organization_id);
