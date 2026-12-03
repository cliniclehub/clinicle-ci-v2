-- P10: hosted TeamMap — agent membership + shared team instructions (no Electron computers).
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

ALTER TABLE __APP_SCHEMA__.intelligence_teams
    ADD COLUMN IF NOT EXISTS instructions TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_team_agents (
    id BIGSERIAL PRIMARY KEY,
    team_id UUID NOT NULL REFERENCES __APP_SCHEMA__.intelligence_teams(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    agent_id UUID NOT NULL REFERENCES __APP_SCHEMA__.agents(id) ON DELETE CASCADE,
    chief BOOLEAN NOT NULL DEFAULT FALSE,
    layout JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_team_agents_team_agent UNIQUE (team_id, agent_id),
    CONSTRAINT uq_intelligence_team_agents_org_agent UNIQUE (organization_id, agent_id)
);

CREATE INDEX IF NOT EXISTS ix_intelligence_team_agents_organization_id
    ON __APP_SCHEMA__.intelligence_team_agents (organization_id);

CREATE INDEX IF NOT EXISTS ix_intelligence_team_agents_team_id
    ON __APP_SCHEMA__.intelligence_team_agents (team_id);
