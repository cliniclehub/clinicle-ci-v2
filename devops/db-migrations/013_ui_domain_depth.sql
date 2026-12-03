-- P9: deepen remaining ui-matrix domains toward runtime-honest depth.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

-- Data protection: speech allowance, refuse-on-identifiers, approved instances
ALTER TABLE __APP_SCHEMA__.data_protection_policies
    ADD COLUMN IF NOT EXISTS speech_allowance VARCHAR(32) NOT NULL DEFAULT 'local-only',
    ADD COLUMN IF NOT EXISTS refuse_unmasked BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS approved_instances JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ck_dp_speech_allowance'
    ) THEN
        ALTER TABLE __APP_SCHEMA__.data_protection_policies
            ADD CONSTRAINT ck_dp_speech_allowance CHECK (
                speech_allowance IN ('any', 'local-only', 'approved')
            );
    END IF;
END $$;

-- Alert evaluation state + firings ledger
ALTER TABLE __APP_SCHEMA__.intelligence_alert_rules
    ADD COLUMN IF NOT EXISTS last_fired_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_metric_value INTEGER,
    ADD COLUMN IF NOT EXISTS fire_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_alert_firings (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    alert_rule_id UUID NOT NULL REFERENCES __APP_SCHEMA__.intelligence_alert_rules(id) ON DELETE CASCADE,
    metric_key VARCHAR(64) NOT NULL,
    metric_value INTEGER NOT NULL,
    threshold_value INTEGER NOT NULL,
    comparison VARCHAR(16) NOT NULL,
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_intelligence_alert_firings_org
    ON __APP_SCHEMA__.intelligence_alert_firings (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_intelligence_alert_firings_rule
    ON __APP_SCHEMA__.intelligence_alert_firings (alert_rule_id, created_at DESC);

-- Meetings: platform + URL + structured notes + agent binding
ALTER TABLE __APP_SCHEMA__.meetings
    ADD COLUMN IF NOT EXISTS platform VARCHAR(32),
    ADD COLUMN IF NOT EXISTS meeting_url TEXT,
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS structured_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Pending edits: typed apply targets
ALTER TABLE __APP_SCHEMA__.pending_edits
    ADD COLUMN IF NOT EXISTS target_type VARCHAR(64) NOT NULL DEFAULT 'note',
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS apply_result JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Review queue: bridge fields for tool-approval inbox items
ALTER TABLE __APP_SCHEMA__.intelligence_review_queue_items
    ADD COLUMN IF NOT EXISTS source_type VARCHAR(64) NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS source_id UUID,
    ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Memory revisions for journal/entry revert
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.memory_revisions (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    entry_id UUID NOT NULL REFERENCES __APP_SCHEMA__.memory_entries(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    topic VARCHAR(128),
    kind VARCHAR(16) NOT NULL DEFAULT 'note',
    revised_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_memory_revisions_entry
    ON __APP_SCHEMA__.memory_revisions (entry_id, id DESC);
