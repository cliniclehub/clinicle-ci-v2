-- Agents parity: expand toward legacy WireBot / Bot Settings field surface (Python-only).

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS title VARCHAR(255);

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS soul TEXT NOT NULL DEFAULT '';

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS reply_style VARCHAR(32) NOT NULL DEFAULT 'default';

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS model_fallback JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS visibility VARCHAR(32) NOT NULL DEFAULT 'everyone';

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS browser_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS memory_enabled BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS voice_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS knowledge_base_id UUID REFERENCES __APP_SCHEMA__.knowledge_bases(id) ON DELETE SET NULL;

ALTER TABLE __APP_SCHEMA__.agents
    ADD COLUMN IF NOT EXISTS access_config JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS ix_agents_knowledge_base_id
    ON __APP_SCHEMA__.agents (knowledge_base_id);
