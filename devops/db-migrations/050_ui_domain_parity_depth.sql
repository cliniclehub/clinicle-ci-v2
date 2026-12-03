-- P10: hosted UI-domain parity depth (Agents/KB/DP/Memory/Skills/Graph/Meetings/Tasks/Worktrees).
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

-- Data protection: PHI area matrix (AccessMap-style admin overlay fields)
ALTER TABLE __APP_SCHEMA__.data_protection_policies
    ADD COLUMN IF NOT EXISTS phi_matrix JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS admin_overlay JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Knowledge documents: Data Room / upload provenance
ALTER TABLE __APP_SCHEMA__.knowledge_base_documents
    ADD COLUMN IF NOT EXISTS source VARCHAR(32) NOT NULL DEFAULT 'upload',
    ADD COLUMN IF NOT EXISTS source_ref TEXT,
    ADD COLUMN IF NOT EXISTS doc_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Knowledge chunks: token fingerprint for hybrid/semantic scoring hooks (no Milvus)
ALTER TABLE __APP_SCHEMA__.knowledge_chunks
    ADD COLUMN IF NOT EXISTS embedding_hint JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Meetings: meetbot join/transcribe/live cards (external join may be stubbed)
ALTER TABLE __APP_SCHEMA__.meetings
    ADD COLUMN IF NOT EXISTS live_cards JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS transcript_text TEXT,
    ADD COLUMN IF NOT EXISTS join_mode VARCHAR(32) NOT NULL DEFAULT 'stub',
    ADD COLUMN IF NOT EXISTS join_error TEXT;

-- Worktrees: maximum hosted metadata (no local git harness)
ALTER TABLE __APP_SCHEMA__.worktrees
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS path TEXT,
    ADD COLUMN IF NOT EXISTS remote_url TEXT,
    ADD COLUMN IF NOT EXISTS last_action VARCHAR(64),
    ADD COLUMN IF NOT EXISTS last_action_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_action_result JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Org graph: auth-apply ledger (AccessMap publish equivalent)
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.org_graph_auth_applies (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    applied_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    summary TEXT,
    snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_org_graph_auth_applies_org
    ON __APP_SCHEMA__.org_graph_auth_applies (organization_id, created_at DESC);
