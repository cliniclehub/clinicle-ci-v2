// Frozen at roles/phase34 (f677232a): the role aliases table SPEC-LEFTOVERS L8 added to permissions/schema.ts's
// PERMISSIONS_SCHEMA after roles/phase6-base was cut, and that server's three statements on it, copied unchanged. A
// people.db that server opened has the table without an organisation id, so the migration and rollback tests (SPEC-P6 T §5
// tests 5 and 9) build it with these on top of people-p6-base.ts and write to a migrated one as that server would. It never
// changes.

export const P34_ALIASES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS permission_role_aliases (
    name       TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    role_id    TEXT NOT NULL CHECK (role_id GLOB 'r_*' AND length(role_id) = 18),
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (name, role_id)
  );
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('permissions_role_aliases', '1');
`;

/** roleAliases(): the saved aliases, as the store and the staff-list command line read them. */
export const P34_ALIASES_READ = "SELECT name, role_id FROM permission_role_aliases ORDER BY rowid";
/** aliases.set: every saved alias goes, then each of the new ones is inserted. */
export const P34_ALIASES_CLEAR = "DELETE FROM permission_role_aliases";
export const P34_ALIASES_INSERT = "INSERT INTO permission_role_aliases (name, role_id, created_at, created_by) VALUES (?, ?, ?, ?)";
