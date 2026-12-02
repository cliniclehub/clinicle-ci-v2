// Frozen at roles/phase6-base (50b3e506c32fea0f01fe2df9601b399411283924): people-store.ts's SCHEMA and
// permissions/schema.ts's PERMISSIONS_SCHEMA, and four of that server's writes, copied unchanged. A people.db written by
// the code before organisation ids is built with these alone, so the migration and rollback tests (SPEC-P6 T §5 tests 5
// to 10) start from that file and write to a migrated one as that server would. It never changes.
const NAME_MAX = 120;

export const P6_BASE_PEOPLE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS people (
    id                       TEXT PRIMARY KEY,
    email                    TEXT NOT NULL UNIQUE COLLATE NOCASE
                             CHECK (length(email) BETWEEN 3 AND 254 AND instr(email, '@') > 1),
    name                     TEXT NOT NULL DEFAULT '' CHECK (length(name) <= ${NAME_MAX}),
    role                     TEXT NOT NULL CHECK (role IN ('platform','owner','admin','staff')),
    status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    password_hash            TEXT CHECK (password_hash IS NULL OR length(password_hash) BETWEEN 1 AND 512),
    must_change_password     INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0,1)),
    temp_password_expires_at INTEGER,
    sessions_valid_after     INTEGER NOT NULL DEFAULT 0,
    created_at               INTEGER NOT NULL,
    created_by               TEXT,
    updated_at               INTEGER NOT NULL,
    last_sign_in_at          INTEGER,
    demo                     INTEGER NOT NULL DEFAULT 0 CHECK (demo IN (0,1)),
    CHECK (role <> 'owner' OR status = 'active')
  );
  CREATE UNIQUE INDEX IF NOT EXISTS people_one_owner ON people(role) WHERE role = 'owner';
  CREATE TABLE IF NOT EXISTS people_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS support_notices (
    id           TEXT PRIMARY KEY,
    at           INTEGER NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('owner-assigned','password-reset')),
    actor_email  TEXT NOT NULL,
    target_id    TEXT NOT NULL,
    target_email TEXT NOT NULL,
    target_name  TEXT NOT NULL DEFAULT '',
    reason       TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500)
  );
  CREATE TABLE IF NOT EXISTS support_notice_seen (person_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('schema', '1');
  -- What Clinicle support did here (support-log.ts), additive: an older server ignores it. account_id is the people id at
  -- the time; the row may be removed later, so the address and name are kept as they were.
  CREATE TABLE IF NOT EXISTS support_log (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    at            INTEGER NOT NULL,
    account_id    TEXT NOT NULL,
    account_email TEXT NOT NULL CHECK (length(account_email) BETWEEN 3 AND 254),
    account_name  TEXT NOT NULL DEFAULT '' CHECK (length(account_name) <= ${NAME_MAX}),
    session_ref   TEXT CHECK (session_ref IS NULL OR length(session_ref) = 16),
    kind          TEXT NOT NULL CHECK (kind IN ('sign-in','sign-in-refused','request','account')),
    action        TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
    method        TEXT CHECK (method IS NULL OR method IN ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS')),
    path          TEXT CHECK (path IS NULL OR length(path) <= 300),
    target_kind   TEXT CHECK (target_kind IS NULL OR target_kind IN ('bot','person','engine')),
    target_id     TEXT CHECK (target_id IS NULL OR length(target_id) <= 128),
    status        INTEGER CHECK (status IS NULL OR status BETWEEN 100 AND 599),
    reason        TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
    changed       TEXT CHECK (changed IS NULL OR length(changed) <= 2000)
  );
  CREATE INDEX IF NOT EXISTS support_log_at ON support_log(at);
  CREATE INDEX IF NOT EXISTS support_log_account ON support_log(account_id, at);
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('support_log', '1');
`;

export const P6_BASE_PERMISSIONS_SCHEMA = `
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
`;

/** create(): a new person. */
export const P6_BASE_INSERT_PERSON = `INSERT INTO people (id, email, name, role, password_hash, must_change_password, temp_password_expires_at, created_at, created_by, updated_at, demo)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
/** removePlatform(): the removed account's address. */
export const P6_BASE_REMOVED_PLATFORM = "INSERT OR REPLACE INTO people_meta (key, value) VALUES (?, ?)";
/** markSupportSeen(). */
export const P6_BASE_MARK_SEEN = "INSERT INTO support_notice_seen (person_id, seen_at) VALUES (?, ?) ON CONFLICT(person_id) DO UPDATE SET seen_at = max(seen_at, excluded.seen_at)";
/** permissions.recordRoutineAuthor(). */
export const P6_BASE_ROUTINE_AUTHOR = "INSERT OR IGNORE INTO routine_authors (routine_id, person_id, created_at) VALUES (?, ?, ?)";
