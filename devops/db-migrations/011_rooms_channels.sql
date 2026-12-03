-- Wave P5: multi-agent rooms, message pins, Slack/channel outbound hooks.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

-- ---------------------------------------------------------------------------
-- Conversations: room mode + participant routing
-- ---------------------------------------------------------------------------
ALTER TABLE __APP_SCHEMA__.conversations
    ADD COLUMN IF NOT EXISTS mode VARCHAR(16) NOT NULL DEFAULT 'direct',
    ADD COLUMN IF NOT EXISTS participant_agent_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS routing_mode VARCHAR(32) NOT NULL DEFAULT 'mention',
    ADD COLUMN IF NOT EXISTS turn_cursor INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS channel_hook_id UUID,
    ADD COLUMN IF NOT EXISTS room_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'ck_conversations_mode'
          AND conrelid = '__APP_SCHEMA__.conversations'::regclass
    ) THEN
        ALTER TABLE __APP_SCHEMA__.conversations
            ADD CONSTRAINT ck_conversations_mode CHECK (mode IN ('direct', 'room'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'ck_conversations_routing_mode'
          AND conrelid = '__APP_SCHEMA__.conversations'::regclass
    ) THEN
        ALTER TABLE __APP_SCHEMA__.conversations
            ADD CONSTRAINT ck_conversations_routing_mode CHECK (
                routing_mode IN ('mention', 'round_robin', 'all', 'primary')
            );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_conversations_org_mode
    ON __APP_SCHEMA__.conversations (organization_id, mode);

-- ---------------------------------------------------------------------------
-- Messages: speaker agent, pins, metadata
-- ---------------------------------------------------------------------------
ALTER TABLE __APP_SCHEMA__.conversation_messages
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS ix_conversation_messages_pinned
    ON __APP_SCHEMA__.conversation_messages (conversation_id, pinned)
    WHERE pinned = TRUE;

CREATE INDEX IF NOT EXISTS ix_conversation_messages_agent
    ON __APP_SCHEMA__.conversation_messages (conversation_id, agent_id);

-- ---------------------------------------------------------------------------
-- Org channel hooks (Slack / webhook outbound; secret refs only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_channel_hooks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    kind VARCHAR(32) NOT NULL DEFAULT 'slack',
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    conversation_id UUID REFERENCES __APP_SCHEMA__.conversations(id) ON DELETE SET NULL,
    -- Secret refs only (e.g. bot_token_ref, signing_secret_ref, webhook_secret_ref). Never store raw tokens.
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_delivery_at TIMESTAMPTZ,
    last_delivery_status VARCHAR(32),
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_channel_hooks_kind CHECK (kind IN ('slack', 'webhook')),
    CONSTRAINT uq_channel_hooks_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_channel_hooks_org
    ON __APP_SCHEMA__.intelligence_channel_hooks (organization_id, enabled, created_at DESC);

-- Back-reference from conversations once the hooks table exists.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'fk_conversations_channel_hook'
          AND conrelid = '__APP_SCHEMA__.conversations'::regclass
    ) THEN
        ALTER TABLE __APP_SCHEMA__.conversations
            ADD CONSTRAINT fk_conversations_channel_hook
            FOREIGN KEY (channel_hook_id)
            REFERENCES __APP_SCHEMA__.intelligence_channel_hooks(id)
            ON DELETE SET NULL;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_channel_deliveries (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    channel_hook_id UUID REFERENCES __APP_SCHEMA__.intelligence_channel_hooks(id) ON DELETE SET NULL,
    conversation_id UUID REFERENCES __APP_SCHEMA__.conversations(id) ON DELETE SET NULL,
    message_id BIGINT REFERENCES __APP_SCHEMA__.conversation_messages(id) ON DELETE SET NULL,
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    kind VARCHAR(32) NOT NULL DEFAULT 'slack',
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    target_ref VARCHAR(128),
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_channel_deliveries_status CHECK (
        status IN ('pending', 'sent', 'skipped', 'failed')
    )
);

CREATE INDEX IF NOT EXISTS ix_channel_deliveries_org
    ON __APP_SCHEMA__.intelligence_channel_deliveries (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_channel_deliveries_hook
    ON __APP_SCHEMA__.intelligence_channel_deliveries (channel_hook_id, created_at DESC);
