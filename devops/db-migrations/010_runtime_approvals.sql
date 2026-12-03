-- Wave P0: legacy approval modes on agents + hosted tool-approval holds.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

-- Legacy modes: ask | edits | auto | full | custom (+ manual_only hold-all).
ALTER TABLE __APP_SCHEMA__.agents
    DROP CONSTRAINT IF EXISTS ck_agents_approval_level;

UPDATE __APP_SCHEMA__.agents
   SET approval_level = 'ask'
 WHERE approval_level = 'require_approval';

ALTER TABLE __APP_SCHEMA__.agents
    ADD CONSTRAINT ck_agents_approval_level CHECK (
        approval_level IN (
            'ask', 'edits', 'auto', 'full', 'custom',
            'manual_only', 'require_approval'
        )
    );

ALTER TABLE __APP_SCHEMA__.agents
    ALTER COLUMN approval_level SET DEFAULT 'ask';

-- Held tool calls awaiting a human decision (resumable turn state in turn_state).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_tool_approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    conversation_id UUID REFERENCES __APP_SCHEMA__.conversations(id) ON DELETE CASCADE,
    requested_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    tool_name VARCHAR(128) NOT NULL,
    tool_args JSONB NOT NULL DEFAULT '{}'::jsonb,
    risk VARCHAR(16) NOT NULL DEFAULT 'write',
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    turn_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    result JSONB,
    decision_note TEXT,
    decided_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_intelligence_tool_approvals_status CHECK (
        status IN ('pending', 'approved', 'denied')
    ),
    CONSTRAINT ck_intelligence_tool_approvals_risk CHECK (
        risk IN ('read', 'write', 'external', 'destructive')
    )
);

CREATE INDEX IF NOT EXISTS ix_tool_approvals_org_status
    ON __APP_SCHEMA__.intelligence_tool_approvals (organization_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_tool_approvals_conversation
    ON __APP_SCHEMA__.intelligence_tool_approvals (conversation_id, created_at DESC);

-- Tool digests (incl. pending approval ids) persisted on assistant messages.
ALTER TABLE __APP_SCHEMA__.conversation_messages
    ADD COLUMN IF NOT EXISTS tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb;
