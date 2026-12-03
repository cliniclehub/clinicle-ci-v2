-- Intelligence migration slices 2–7: data protection, agents, automation,
-- insights, conversations, workflows, and remaining workspace records.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh from APP_SCHEMA / DB_SCHEMA).

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.data_protection_policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    knowledge_base_allowance VARCHAR(32) NOT NULL DEFAULT 'local-only',
    conversations_allowance VARCHAR(32) NOT NULL DEFAULT 'local-only',
    deidentify_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_data_protection_policies_org UNIQUE (organization_id),
    CONSTRAINT ck_dp_kb_allowance CHECK (
        knowledge_base_allowance IN ('any', 'local-only', 'approved')
    ),
    CONSTRAINT ck_dp_conv_allowance CHECK (
        conversations_allowance IN ('any', 'local-only', 'approved')
    )
);

CREATE INDEX IF NOT EXISTS ix_data_protection_policies_organization_id
    ON __APP_SCHEMA__.data_protection_policies (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.data_protection_audit_events (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    actor_user_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    purpose VARCHAR(64) NOT NULL,
    decision VARCHAR(32) NOT NULL,
    redaction_count INTEGER NOT NULL DEFAULT 0,
    resource_type VARCHAR(64),
    resource_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_data_protection_audit_events_organization_id
    ON __APP_SCHEMA__.data_protection_audit_events (organization_id);

CREATE INDEX IF NOT EXISTS ix_data_protection_audit_events_created_at
    ON __APP_SCHEMA__.data_protection_audit_events (organization_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Agents (slice 3)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    instructions TEXT NOT NULL DEFAULT '',
    model_choice VARCHAR(128) NOT NULL DEFAULT 'platform-default',
    approval_level VARCHAR(32) NOT NULL DEFAULT 'require_approval',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_agents_org_name UNIQUE (organization_id, name),
    CONSTRAINT ck_agents_approval_level CHECK (
        approval_level IN ('auto', 'require_approval', 'manual_only')
    )
);

CREATE INDEX IF NOT EXISTS ix_agents_organization_id
    ON __APP_SCHEMA__.agents (organization_id);

-- ---------------------------------------------------------------------------
-- Automation / schedules (slice 5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.automation_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    cron_expression VARCHAR(128) NOT NULL,
    timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
    action_type VARCHAR(64) NOT NULL DEFAULT 'record_run',
    action_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at TIMESTAMPTZ,
    next_run_at TIMESTAMPTZ,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_automation_schedules_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_automation_schedules_organization_id
    ON __APP_SCHEMA__.automation_schedules (organization_id);

CREATE INDEX IF NOT EXISTS ix_automation_schedules_due
    ON __APP_SCHEMA__.automation_schedules (is_enabled, next_run_at);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.automation_runs (
    id BIGSERIAL PRIMARY KEY,
    schedule_id UUID NOT NULL REFERENCES __APP_SCHEMA__.automation_schedules(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    status VARCHAR(32) NOT NULL DEFAULT 'completed',
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_automation_runs_organization_id
    ON __APP_SCHEMA__.automation_runs (organization_id);

CREATE INDEX IF NOT EXISTS ix_automation_runs_schedule_id
    ON __APP_SCHEMA__.automation_runs (schedule_id);

-- ---------------------------------------------------------------------------
-- Insights (slice 6)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_usage_events (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    resource_type VARCHAR(64),
    resource_id UUID,
    actor_user_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_intelligence_usage_events_organization_id
    ON __APP_SCHEMA__.intelligence_usage_events (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_alert_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    metric_key VARCHAR(64) NOT NULL,
    threshold_value INTEGER NOT NULL DEFAULT 0,
    comparison VARCHAR(16) NOT NULL DEFAULT 'gte',
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_alert_rules_org_name UNIQUE (organization_id, name),
    CONSTRAINT ck_alert_comparison CHECK (comparison IN ('gte', 'lte', 'eq'))
);

CREATE INDEX IF NOT EXISTS ix_intelligence_alert_rules_organization_id
    ON __APP_SCHEMA__.intelligence_alert_rules (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_traces (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    trace_type VARCHAR(64) NOT NULL,
    resource_type VARCHAR(64),
    resource_id UUID,
    status VARCHAR(32) NOT NULL DEFAULT 'ok',
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_intelligence_traces_organization_id
    ON __APP_SCHEMA__.intelligence_traces (organization_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Conversations / chat (slice 7)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL DEFAULT 'New conversation',
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    knowledge_base_id UUID REFERENCES __APP_SCHEMA__.knowledge_bases(id) ON DELETE SET NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_conversations_organization_id
    ON __APP_SCHEMA__.conversations (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.conversation_messages (
    id BIGSERIAL PRIMARY KEY,
    conversation_id UUID NOT NULL REFERENCES __APP_SCHEMA__.conversations(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    role VARCHAR(32) NOT NULL,
    content TEXT NOT NULL,
    citations JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_conversation_message_role CHECK (role IN ('user', 'assistant', 'system'))
);

CREATE INDEX IF NOT EXISTS ix_conversation_messages_conversation_id
    ON __APP_SCHEMA__.conversation_messages (conversation_id, id);

CREATE INDEX IF NOT EXISTS ix_conversation_messages_organization_id
    ON __APP_SCHEMA__.conversation_messages (organization_id);

-- ---------------------------------------------------------------------------
-- Workflows
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.workflows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    definition JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(32) NOT NULL DEFAULT 'draft',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_workflows_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_workflows_organization_id
    ON __APP_SCHEMA__.workflows (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.workflow_runs (
    id BIGSERIAL PRIMARY KEY,
    workflow_id UUID NOT NULL REFERENCES __APP_SCHEMA__.workflows(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    status VARCHAR(32) NOT NULL DEFAULT 'queued',
    result JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_workflow_runs_organization_id
    ON __APP_SCHEMA__.workflow_runs (organization_id);

-- ---------------------------------------------------------------------------
-- Memory
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.memory_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_memory_entries_organization_id
    ON __APP_SCHEMA__.memory_entries (organization_id);

-- ---------------------------------------------------------------------------
-- Intelligence teams
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_teams (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_teams_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_intelligence_teams_organization_id
    ON __APP_SCHEMA__.intelligence_teams (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_team_members (
    id BIGSERIAL PRIMARY KEY,
    team_id UUID NOT NULL REFERENCES __APP_SCHEMA__.intelligence_teams(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES __APP_SCHEMA__.users(id) ON DELETE CASCADE,
    role_label VARCHAR(64) NOT NULL DEFAULT 'member',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_intelligence_team_members UNIQUE (team_id, user_id)
);

CREATE INDEX IF NOT EXISTS ix_intelligence_team_members_organization_id
    ON __APP_SCHEMA__.intelligence_team_members (organization_id);

-- ---------------------------------------------------------------------------
-- Org graph
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.org_graph_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    label VARCHAR(255) NOT NULL,
    node_type VARCHAR(64) NOT NULL DEFAULT 'entity',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_org_graph_nodes_organization_id
    ON __APP_SCHEMA__.org_graph_nodes (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.org_graph_edges (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    from_node_id UUID NOT NULL REFERENCES __APP_SCHEMA__.org_graph_nodes(id) ON DELETE CASCADE,
    to_node_id UUID NOT NULL REFERENCES __APP_SCHEMA__.org_graph_nodes(id) ON DELETE CASCADE,
    relation VARCHAR(128) NOT NULL DEFAULT 'related_to',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_org_graph_edges_organization_id
    ON __APP_SCHEMA__.org_graph_edges (organization_id);

-- ---------------------------------------------------------------------------
-- Meetings
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.meetings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    notes TEXT,
    scheduled_at TIMESTAMPTZ,
    status VARCHAR(32) NOT NULL DEFAULT 'scheduled',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_meetings_organization_id
    ON __APP_SCHEMA__.meetings (organization_id);

-- ---------------------------------------------------------------------------
-- Task board
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.task_board_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    description TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'todo',
    assignee_user_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_task_board_status CHECK (
        status IN ('todo', 'in_progress', 'blocked', 'done')
    )
);

CREATE INDEX IF NOT EXISTS ix_task_board_items_organization_id
    ON __APP_SCHEMA__.task_board_items (organization_id);

-- ---------------------------------------------------------------------------
-- Review queue / pending edits / worktrees
-- ---------------------------------------------------------------------------
-- Named intelligence_review_queue_items to avoid colliding with legacy
-- ci.review_queue_items (governance approvals: item_type/proposed_action/approvers).
CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.intelligence_review_queue_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    summary TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    agent_id UUID REFERENCES __APP_SCHEMA__.agents(id) ON DELETE SET NULL,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_intelligence_review_queue_status CHECK (
        status IN ('pending', 'approved', 'rejected')
    )
);

CREATE INDEX IF NOT EXISTS ix_intelligence_review_queue_items_organization_id
    ON __APP_SCHEMA__.intelligence_review_queue_items (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.pending_edits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    target_path VARCHAR(512),
    proposed_change TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_pending_edits_status CHECK (
        status IN ('pending', 'applied', 'dismissed')
    )
);

CREATE INDEX IF NOT EXISTS ix_pending_edits_organization_id
    ON __APP_SCHEMA__.pending_edits (organization_id);

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.worktrees (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    branch_name VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    notes TEXT,
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_worktrees_org_name UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS ix_worktrees_organization_id
    ON __APP_SCHEMA__.worktrees (organization_id);
