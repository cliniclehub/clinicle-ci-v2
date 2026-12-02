// The permission tables in people.db (docs/features/roles-and-access/SPEC.md §B-3.2), executed by createPeopleStore
// right after its own SCHEMA. Additive only (§D-3.1 R2): no existing table, index, CHECK or meta row changes, so an older
// server opens the file and ignores these. With no rows they mean "today": the seeds are code, only the clinic's ticks
// and unticks are stored (R3). No REFERENCES: people.db runs without PRAGMA foreign_keys, so store.ts keeps the links.
// `permissions_schema` names this layout; a later change bumps it under the two-release rule.
export const PERMISSIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS permission_roles (
    id          TEXT PRIMARY KEY CHECK (id GLOB 'r_*' AND length(id) = 18),
    name        TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 200),
    created_at  INTEGER NOT NULL,
    created_by  TEXT NOT NULL,
    updated_at  INTEGER NOT NULL,
    updated_by  TEXT NOT NULL,
    deleted_at  INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS permission_roles_name ON permission_roles(lower(trim(name))) WHERE deleted_at IS NULL;

  CREATE TABLE IF NOT EXISTS permission_role_members (
    role_id   TEXT NOT NULL,
    person_id TEXT NOT NULL,
    added_at  INTEGER NOT NULL,
    added_by  TEXT NOT NULL,
    PRIMARY KEY (role_id, person_id)
  );
  CREATE INDEX IF NOT EXISTS permission_role_members_person ON permission_role_members(person_id);

  CREATE TABLE IF NOT EXISTS permission_grants (
    id           INTEGER PRIMARY KEY,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('role','person')),
    subject_id   TEXT NOT NULL CHECK (length(subject_id) BETWEEN 1 AND 64),
    permission   TEXT NOT NULL CHECK (length(permission) BETWEEN 3 AND 80),
    scope        TEXT NOT NULL DEFAULT 'all' CHECK (scope IN ('all','in','headed','own')),
    item_kind    TEXT CHECK (item_kind IN ('bot','knowledge-space','mapping-set','api-tool')),
    item_id      TEXT CHECK (item_id IS NULL OR length(item_id) BETWEEN 1 AND 128),
    effect       TEXT NOT NULL CHECK (effect IN ('allow','deny')),
    created_at   INTEGER NOT NULL,
    created_by   TEXT NOT NULL,
    CHECK ((item_kind IS NULL) = (item_id IS NULL)),
    CHECK (item_kind IS NULL OR scope = 'all'),
    CHECK (effect = 'allow' OR subject_kind = 'person' OR subject_id IN ('admin','head','staff')),
    CHECK (item_kind IS NULL OR item_kind NOT IN ('knowledge-space','mapping-set') OR (effect = 'deny' AND subject_kind = 'person'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS permission_grants_one
    ON permission_grants(subject_kind, subject_id, permission, ifnull(item_kind, ''), ifnull(item_id, ''));
  CREATE INDEX IF NOT EXISTS permission_grants_item ON permission_grants(item_kind, item_id) WHERE item_kind IS NOT NULL;

  CREATE TABLE IF NOT EXISTS department_requests (
    id           TEXT PRIMARY KEY CHECK (id GLOB 'dr_*'),
    department   TEXT NOT NULL CHECK (length(department) BETWEEN 1 AND 60),
    person_id    TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('pending','approved','denied','withdrawn')),
    decided_by   TEXT,
    decided_at   INTEGER,
    CHECK ((status = 'pending') = (decided_at IS NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS department_requests_one ON department_requests(department, person_id) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS department_requests_status ON department_requests(status, requested_at);

  CREATE TABLE IF NOT EXISTS routine_authors (
    routine_id TEXT PRIMARY KEY CHECK (length(routine_id) BETWEEN 1 AND 80),
    person_id  TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_schema', '1');
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_generation', '0');

  -- SPEC-P34 P4 §3.1: a clinic role's allow on a knowledge space or mapping set, beside the item's audience. App roles
  -- and people never have one here (a person's allow is the audience; a person's untick stays in permission_grants).
  CREATE TABLE IF NOT EXISTS permission_role_items (
    role_id    TEXT NOT NULL CHECK (role_id GLOB 'r_*' AND length(role_id) = 18),
    permission TEXT NOT NULL CHECK (permission IN ('knowledge.use','clinic-data.use')),
    item_kind  TEXT NOT NULL CHECK (item_kind IN ('knowledge-space','mapping-set')),
    item_id    TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 128),
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (role_id, permission, item_kind, item_id),
    CHECK ((permission = 'knowledge.use') = (item_kind = 'knowledge-space'))
  );
  CREATE INDEX IF NOT EXISTS permission_role_items_item ON permission_role_items(item_kind, item_id);
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_role_items', '1');

  -- SPEC-P34 P4 §3.1: the API tools checked by role (permissions/api-tools.ts): a task tool's id (tool_…), a custom MCP
  -- server's (mcp:<server>) or one of its tools' (mcp:<server>:<tool>). Only those who hold clinic-data.use on it use one.
  CREATE TABLE IF NOT EXISTS permission_api_tools (
    id         TEXT PRIMARY KEY CHECK (length(id) BETWEEN 5 AND 128 AND (id GLOB 'mcp:*' OR id GLOB 'tool_*')),
    name       TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
  );
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_api_tools', '1');

  -- SPEC-LEFTOVERS L8: the role mapping file's aliases (version 2), saved by the role import: a staff-list role name with no
  -- sheet of its own, for several clinic roles. Each import that carries them replaces them all. A deleted role's rows stay,
  -- so the staff-list check reports the alias instead of giving nothing silently.
  CREATE TABLE IF NOT EXISTS permission_role_aliases (
    name       TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    role_id    TEXT NOT NULL CHECK (role_id GLOB 'r_*' AND length(role_id) = 18),
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (name, role_id)
  );
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_role_aliases', '1');

  -- SPEC-P6 D §3.4: an approve permission handed to a colleague for [starts_at, ends_at). Born scoped (workspace_id, no default; the
  -- indexes start with it). Rows are never deleted; an older server ignores the table, so it grants nothing there (fails closed).
  CREATE TABLE IF NOT EXISTS permission_delegations (
    id           TEXT PRIMARY KEY CHECK (id GLOB 'dl_*' AND length(id) = 19),
    workspace_id TEXT NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 64),
    permission   TEXT NOT NULL CHECK (length(permission) BETWEEN 3 AND 80),
    delegator_id TEXT NOT NULL CHECK (length(delegator_id) BETWEEN 1 AND 64),
    delegate_id  TEXT NOT NULL CHECK (length(delegate_id) BETWEEN 1 AND 64),
    starts_at    INTEGER NOT NULL,
    ends_at      INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    revoked_at   INTEGER,
    revoked_by   TEXT CHECK (revoked_by IS NULL OR length(revoked_by) BETWEEN 1 AND 64),
    CHECK (delegate_id <> delegator_id),
    CHECK (ends_at > starts_at),
    CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
  );
  CREATE INDEX IF NOT EXISTS permission_delegations_delegate
    ON permission_delegations(workspace_id, delegate_id, permission, ends_at) WHERE revoked_at IS NULL;
  CREATE INDEX IF NOT EXISTS permission_delegations_delegator
    ON permission_delegations(workspace_id, delegator_id, ends_at) WHERE revoked_at IS NULL;
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_delegations', '1');
`;
