// Frozen at roles/phase0-base (8fa95ecf74185d8f4d3d0dab853ab200dd98a31e): server/people-store.ts's SCHEMA and the
// queries behind list(), owner() and counts(), copied unchanged (NAME_MAX written out). An older server opens a people.db
// with these alone, so the additive-schema and rollback tests (SPEC §D-4 T9, T10) read a file through them. It never
// changes.
import type { DatabaseSync } from "node:sqlite";

import type { PersonRole, PersonStatus } from "../../people-store.ts";

const NAME_MAX = 120;

export const BASE_SCHEMA = `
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
`;

/** list(): every row, in the order they were added. */
export const baseList = (db: DatabaseSync) => db.prepare("SELECT * FROM people ORDER BY created_at, rowid").all();

/** owner(): the owner's row, or undefined. */
export const baseOwner = (db: DatabaseSync) => db.prepare("SELECT * FROM people WHERE role = 'owner'").get();

/** counts(). */
export function baseCounts(db: DatabaseSync) {
  const rows = db.prepare("SELECT role, status, count(*) AS n FROM people GROUP BY role, status").all() as Array<{ role: PersonRole; status: PersonStatus; n: number }>;
  const counts = { owner: 0, admin: 0, staff: 0, platform: 0, disabled: 0 };
  for (const { role, status, n } of rows) {
    if (status === "disabled" && role !== "platform") counts.disabled += n;
    else counts[role] += n;
  }
  return counts;
}
