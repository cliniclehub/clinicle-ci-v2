-- Wave P1: Bot Settings depth. First-class typed-JSON columns (validated in the API
-- layer) for the legacy bot-settings sections, plus per-agent change history.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS avatar JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS computer JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS cwd VARCHAR(500),
    ADD COLUMN IF NOT EXISTS mcp_servers JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS connector_grants JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS tool_scope JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS outbound_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS chief_of_staff JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS slack JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS data_room JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Backfill: lift legacy access_config.toolPolicy into the first-class tool_scope column.
UPDATE __APP_SCHEMA__.agents
   SET tool_scope = access_config -> 'toolPolicy'
 WHERE tool_scope = '{}'::jsonb
   AND jsonb_typeof(access_config -> 'toolPolicy') = 'object';

-- Append-only change history (History section: changes, undo, rollback).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.agent_revisions (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    changed_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    action VARCHAR(16) NOT NULL DEFAULT 'update',
    changed_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    before_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    after_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_agent_revisions_action CHECK (action IN ('create', 'update', 'restore'))
);

CREATE INDEX IF NOT EXISTS ix_agent_revisions_agent
    ON __APP_SCHEMA__.agent_revisions (agent_id, id DESC);
CREATE INDEX IF NOT EXISTS ix_agent_revisions_org
    ON __APP_SCHEMA__.agent_revisions (organization_id);
