-- Wave P2: hosted skills library + memory/soul scopes (Postgres equivalents of
-- legacy file-based SOUL.md / MEMORY.md / skills folders).
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_skills (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    slug VARCHAR(96) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    content TEXT NOT NULL DEFAULT '',
    source VARCHAR(16) NOT NULL DEFAULT 'authored',
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    version INTEGER NOT NULL DEFAULT 1,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    reviewed_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_skills_org_slug UNIQUE (organization_id, slug),
    CONSTRAINT ck_intelligence_skills_source CHECK (source IN ('authored', 'imported', 'learned')),
    CONSTRAINT ck_intelligence_skills_status CHECK (
        status IN ('draft', 'in_review', 'approved', 'rejected', 'archived')
    )
);

CREATE INDEX IF NOT EXISTS ix_intelligence_skills_org_status
    ON __APP_SCHEMA__.intelligence_skills (organization_id, status);

-- Junction: composite PK. A skill is live for an agent only when enabled AND the skill is
-- approved (staged enable flow: assignments to unapproved skills stay staged).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.agent_skills (
    agent_id UUID NOT NULL REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    skill_id UUID NOT NULL REFERENCES __APP_SCHEMA__.intelligence_skills(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    assigned_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (agent_id, skill_id)
);

CREATE INDEX IF NOT EXISTS ix_agent_skills_org
    ON __APP_SCHEMA__.agent_skills (organization_id);

-- Memory scopes: org-wide vs per-agent; note | topic | journal kinds.
ALTER TABLE __APP_SCHEMA__.memory_entries
    ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'note',
    ADD COLUMN IF NOT EXISTS topic VARCHAR(128),
    ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS entry_date DATE;

ALTER TABLE __APP_SCHEMA__.memory_entries
    DROP CONSTRAINT IF EXISTS ck_memory_entries_kind;
ALTER TABLE __APP_SCHEMA__.memory_entries
    ADD CONSTRAINT ck_memory_entries_kind CHECK (kind IN ('note', 'topic', 'journal'));

CREATE INDEX IF NOT EXISTS ix_memory_entries_agent
    ON __APP_SCHEMA__.memory_entries (organization_id, agent_id);
CREATE INDEX IF NOT EXISTS ix_memory_entries_topic
    ON __APP_SCHEMA__.memory_entries (organization_id, topic);
