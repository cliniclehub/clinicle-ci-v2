// The people of a clinic server: one row per person (an email and a password), in <data dir>/people.db. The id is the
// stable person id (sessions, audit); the email, lowercased and never changed, is the key everywhere else (team-roles.json,
// bot visibility, personKey). Rows are never deleted, except a platform admin's, so an id is never reused and a server
// that became shared stays shared. Written by the server and by `openmausbot people` at once: SQLite (WAL, busy timeout,
// transactions), and a running server notices the CLI's writes through PRAGMA data_version.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { PAIRING_CODE_ALPHABET } from "../shared/pairing-code.ts";
import { PERMISSIONS_SCHEMA } from "./permissions/schema.ts";
import { createPermissionStore, type AccessLimits, type PermissionStore } from "./permissions/store.ts";
import type { Scope } from "./sessions.ts";
import { createSupportLog, type SupportLog } from "./support-log.ts";
import { teamEmailSchema } from "./team-roles.ts";
import { adoptWorkspace } from "./tenancy/people-org.ts";
import { createSiteStore, ensureDefaultSite, SITES_SCHEMA, type SiteStore } from "./sites.ts";
import { scopedDb } from "./tenancy/scoped.ts";
import { PEOPLE_TABLES } from "./tenancy/tables.ts";
import { platformWorkspaceId } from "./tenancy/workspace-id.ts";

export type PersonRole = "platform" | "owner" | "admin" | "staff";
export type PersonStatus = "active" | "disabled";
export const PERSON_ROLES: readonly PersonRole[] = ["platform", "owner", "admin", "staff"];
export const PEOPLE_FILE = "people.db";
export const PEOPLE_MAX = 5_000;
/** A person's sessions carry `userId` = this + their id. An older server ends every `password:` session it has no
 * signin-password.json account for, so a rollback signs these out instead of keeping them as anonymous sessions. */
export const PERSON_SESSION_PREFIX = "password:person:";
/** How long a temporary password (made by an admin, a reset or the CLI) signs in, to choose a new one. */
export const TEMP_PASSWORD_TTL_MS = 7 * 24 * 3_600_000;
const NAME_MAX = 120;
const POLL_MS = 2_000;
/** people_meta key prefix of a removed platform account's address (removePlatform); never deleted. */
const REMOVED_PLATFORM = "platform_removed:";

/** 16 symbols of the pairing-code alphabet (80 bits), shown as XXXX-XXXX-XXXX-XXXX; the dashes are part of it. */
export function generateTemporaryPassword(): string {
  const symbols = [...randomBytes(16)].map((byte) => PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length]).join("");
  return symbols.match(/.{4}/g)!.join("-");
}

export interface Person {
  id: string;
  email: string;
  name: string;
  role: PersonRole;
  status: PersonStatus;
  hasPassword: boolean;
  mustChangePassword: boolean;
  tempPasswordExpiresAt: number | null;
  /** A person session created before this is ended. */
  sessionsValidAfter: number;
  createdAt: number;
  createdBy: string | null;
  updatedAt: number;
  lastSignInAt: number | null;
  demo: boolean;
}

export type PeopleErrorCode = "invalid_email" | "invalid_name" | "invalid_role" | "person_exists" | "owner_exists" | "owner_protected" | "not_found" | "people_full";

export class PeopleError extends Error {
  readonly code: PeopleErrorCode;
  constructor(code: PeopleErrorCode, message: string) {
    super(message);
    this.name = "PeopleError";
    this.code = code;
  }
}

/** Owner and admins get the admin scope; staff and the platform admin client only. */
export const scopesOf = (role: PersonRole): Scope[] => (role === "owner" || role === "admin" ? ["admin", "client"] : ["client"]);

/** What Clinicle support did to the clinic's people, written with the change itself (routes/platform.ts) and shown to the
 * owner and admins until each dismisses it. The reason is the platform admin's own words; it never goes to the audit log. */
export type SupportAction = "owner-assigned" | "password-reset";
export interface SupportNotice {
  id: string;
  at: number;
  action: SupportAction;
  actorEmail: string;
  targetId: string;
  targetEmail: string;
  targetName: string;
  reason: string;
}
/** Only this many notices are kept, the newest. */
export const SUPPORT_NOTICES_KEPT = 200;

export interface PeopleStore {
  /** The organisation id of this file (SPEC-P6 T): every statement below filters or writes it. */
  readonly workspaceId: string;
  get(id: string): Person | undefined;
  byEmail(email: string): Person | undefined;
  list(): Person[];
  owner(): Person | null;
  counts(): { owner: number; admin: number; staff: number; platform: number; disabled: number };
  /** Two or more clinic people (owner, admin or staff), disabled ones included. */
  shared(): boolean;
  /** Any active person can sign in with a password. */
  anyPassword(): boolean;
  passwordHash(id: string): string | undefined;
  create(input: { email: string; name?: string; role: PersonRole; passwordHash?: string; mustChange?: boolean; tempExpiresAt?: number | null; createdBy?: string; demo?: boolean }): Person;
  update(id: string, change: { name?: string; role?: PersonRole; status?: PersonStatus }): Person;
  setPassword(id: string, hash: string, options: { mustChange: boolean; tempExpiresAt?: number | null }): void;
  /** The owner hands over to an active admin; the old owner becomes an admin. */
  transferOwner(toId: string): void;
  /** The same, to any active clinic person (the platform admin or the CLI). */
  assignOwner(toId: string): void;
  noteSignIn(id: string, at: number): void;
  /** Deletes a platform account's row and keeps its address for good (removedPlatforms). */
  removePlatform(id: string): void;
  /** The address of every platform account ever removed, so its key stays refused every tool after a restart. */
  removedPlatforms(): string[];
  /** Writes a notice (at the store's clock) and keeps the newest 200; listeners hear of it like any people write. */
  addSupportNotice(input: Omit<SupportNotice, "id" | "at">): SupportNotice;
  /** Notices with `at` after `sinceExclusive`, newest first. */
  supportNotices(sinceExclusive: number, limit: number): SupportNotice[];
  /** The newest notice time this person has dismissed; 0 if none. */
  supportSeen(personId: string): number;
  /** Dismisses every notice up to `upTo` for this person only (never moves back). */
  markSupportSeen(personId: string, upTo: number): void;
  /** Several writes in one SQLite transaction: all of them, or none. */
  transaction<T>(write: () => T): T;
  meta(key: string): string | null;
  setMeta(key: string, value: string): void;
  /** The clinic's permission edits, in this file and its transactions (permissions/store.ts). */
  permissions: PermissionStore;
  /** The clinic's branches (sites.ts): one today; nothing reads them for access. */
  sites: SiteStore;
  /** What Clinicle support did here, for the owner (support-log.ts); its writes are not people changes. */
  supportLog: SupportLog;
  onChange(listener: () => void): () => void;
  close(): void;
}

type Row = {
  id: string; email: string; name: string; role: PersonRole; status: PersonStatus; password_hash: string | null;
  must_change_password: number; temp_password_expires_at: number | null; sessions_valid_after: number; created_at: number;
  created_by: string | null; updated_at: number; last_sign_in_at: number | null; demo: number;
};

const personOf = (row: Row): Person => ({
  id: row.id, email: row.email, name: row.name, role: row.role, status: row.status, hasPassword: row.password_hash !== null,
  mustChangePassword: row.must_change_password === 1, tempPasswordExpiresAt: row.temp_password_expires_at,
  sessionsValidAfter: row.sessions_valid_after, createdAt: row.created_at, createdBy: row.created_by, updatedAt: row.updated_at,
  lastSignInAt: row.last_sign_in_at, demo: row.demo === 1,
});

const SCHEMA = `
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

// A key is file-wide: another organisation's row of the same key is never updated (SPEC-P6 §S6-3, C12).
const SET_META = "INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE people_meta.workspace_id = :ws";

const adminScoped = (role: PersonRole) => scopesOf(role).includes("admin");

export function createPeopleStore(file: string, options: { now?: () => number; pollMs?: number; accessLimits?: () => Partial<AccessLimits> | undefined } = {}): PeopleStore {
  const now = options.now ?? Date.now;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Password hashes live here: owner-only, also repairing an existing file's permissive umask.
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  let workspaceId: string;
  try {
    workspaceId = adoptWorkspace(db, [SCHEMA, PERMISSIONS_SCHEMA, SITES_SCHEMA], platformWorkspaceId(dirname(file)), (line) => console.log(line));
  } catch (error) {
    db.close();
    throw error;
  }

  const sql = scopedDb(db, workspaceId, PEOPLE_TABLES);
  const listeners = new Set<() => void>();
  let depth = 0;
  let dirty = false;
  // Listeners hear of a write once it is committed: at once outside a transaction, else at the outermost COMMIT.
  const changed = () => {
    if (depth > 0) {
      dirty = true;
      return;
    }
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        // The write is done: a listener's failure must not undo it or, from the poll, end the process.
        console.error(`people: a listener failed after a change: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  const dataVersion = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  let seenVersion = dataVersion();
  let timer: NodeJS.Timeout | null = null;

  const row = (id: string) => sql.get<Row>("SELECT * FROM people WHERE id = ? AND workspace_id = :ws", id);
  const found = (id: string): Row => {
    const current = row(id);
    if (!current) throw new PeopleError("not_found", "no such person");
    return current;
  };
  const transaction = <T>(write: () => T): T => {
    if (depth > 0) return write();
    db.exec("BEGIN IMMEDIATE");
    depth = 1;
    try {
      const result = write();
      db.exec("COMMIT");
      depth = 0;
      if (dirty) {
        dirty = false;
        changed();
      }
      return result;
    } catch (error) {
      depth = 0;
      dirty = false;
      db.exec("ROLLBACK");
      throw error;
    }
  };
  ensureDefaultSite(sql, { now, transaction });
  const handOwner = (toId: string, allowed: (target: Row) => boolean) => {
    transaction(() => {
      const target = found(toId);
      if (target.status !== "active" || !allowed(target)) throw new PeopleError("invalid_role", "the new owner must be an active person of this clinic");
      const at = now();
      sql.run("UPDATE people SET role = 'admin', updated_at = ? WHERE role = 'owner' AND workspace_id = :ws", at);
      const bump = adminScoped(target.role) ? target.sessions_valid_after : at;
      sql.run("UPDATE people SET role = 'owner', updated_at = ?, sessions_valid_after = ? WHERE id = ? AND workspace_id = :ws", at, bump, toId);
    });
    changed();
  };

  const store: PeopleStore = {
    workspaceId,
    get: (id) => {
      const current = row(id);
      return current ? personOf(current) : undefined;
    },
    byEmail: (email) => {
      const current = sql.get<Row>("SELECT * FROM people WHERE email = ? AND workspace_id = :ws", email.trim().toLowerCase());
      return current ? personOf(current) : undefined;
    },
    // Ids are random: people added in the same millisecond stay in the order they were added (rowid), not a random one.
    list: () => sql.all<Row>("SELECT * FROM people WHERE workspace_id = :ws ORDER BY created_at, rowid").map(personOf),
    owner: () => {
      const current = sql.get<Row>("SELECT * FROM people WHERE role = 'owner' AND workspace_id = :ws");
      return current ? personOf(current) : null;
    },
    counts: () => {
      const rows = sql.all<{ role: PersonRole; status: PersonStatus; n: number }>("SELECT role, status, count(*) AS n FROM people WHERE workspace_id = :ws GROUP BY role, status");
      const counts = { owner: 0, admin: 0, staff: 0, platform: 0, disabled: 0 };
      for (const { role, status, n } of rows) {
        if (status === "disabled" && role !== "platform") counts.disabled += n;
        else counts[role] += n;
      }
      return counts;
    },
    shared: () => sql.get<{ n: number }>("SELECT count(*) AS n FROM people WHERE role <> 'platform' AND workspace_id = :ws")!.n >= 2,
    anyPassword: () => sql.get("SELECT 1 FROM people WHERE status = 'active' AND password_hash IS NOT NULL AND workspace_id = :ws LIMIT 1") !== undefined,
    passwordHash: (id) => row(id)?.password_hash ?? undefined,
    create(input) {
      const email = teamEmailSchema.safeParse(input.email);
      if (!email.success) throw new PeopleError("invalid_email", "enter one whole email address");
      const name = (input.name ?? "").trim();
      if (name.length > NAME_MAX) throw new PeopleError("invalid_name", `a name is at most ${NAME_MAX} characters`);
      if (!PERSON_ROLES.includes(input.role)) throw new PeopleError("invalid_role", "no such role");
      const id = `u_${randomBytes(12).toString("base64url")}`;
      transaction(() => {
        if (sql.get<{ n: number }>("SELECT count(*) AS n FROM people WHERE workspace_id = :ws")!.n >= PEOPLE_MAX) throw new PeopleError("people_full", `this clinic has reached its limit of ${PEOPLE_MAX} accounts`);
        if (sql.get("SELECT 1 FROM people WHERE email = ? AND workspace_id = :ws", email.data)) throw new PeopleError("person_exists", "someone with this email already has an account");
        if (input.role === "owner" && sql.get("SELECT 1 FROM people WHERE role = 'owner' AND workspace_id = :ws")) throw new PeopleError("owner_exists", "this clinic already has an owner");
        const at = now();
        const mustChange = input.mustChange === true && input.passwordHash !== undefined;
        sql.run(`INSERT INTO people (id, email, name, role, password_hash, must_change_password, temp_password_expires_at, created_at, created_by, updated_at, demo, workspace_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, :ws)`, id, email.data, name, input.role, input.passwordHash ?? null, mustChange ? 1 : 0,
          mustChange ? (input.tempExpiresAt ?? null) : null, at, input.createdBy ?? null, at, input.demo ? 1 : 0);
      });
      changed();
      return personOf(found(id));
    },
    update(id, change) {
      const updated = transaction(() => {
        const current = found(id);
        const name = change.name === undefined ? current.name : change.name.trim();
        if (name.length > NAME_MAX) throw new PeopleError("invalid_name", `a name is at most ${NAME_MAX} characters`);
        const role = change.role ?? current.role;
        const status = change.status ?? current.status;
        if (role !== current.role && (role === "owner" || role === "platform" || current.role === "platform" || !PERSON_ROLES.includes(role))) {
          throw new PeopleError("invalid_role", "the owner and the platform admin are set only through an ownership change or the server's command line");
        }
        if (current.role === "owner" && (role !== current.role || status !== current.status)) throw new PeopleError("owner_protected", "the owner's account changes only through an ownership transfer");
        const at = now();
        const ends = (status === "disabled" && current.status !== "disabled") || adminScoped(role) !== adminScoped(current.role);
        sql.run("UPDATE people SET name = ?, role = ?, status = ?, updated_at = ?, sessions_valid_after = ? WHERE id = ? AND workspace_id = :ws",
          name, role, status, at, ends ? at : current.sessions_valid_after, id);
        return personOf(found(id));
      });
      changed();
      return updated;
    },
    setPassword(id, hash, { mustChange, tempExpiresAt }) {
      transaction(() => {
        found(id);
        const at = now();
        sql.run("UPDATE people SET password_hash = ?, must_change_password = ?, temp_password_expires_at = ?, sessions_valid_after = ?, updated_at = ? WHERE id = ? AND workspace_id = :ws",
          hash, mustChange ? 1 : 0, mustChange ? (tempExpiresAt ?? null) : null, at, at, id);
      });
      changed();
    },
    transferOwner: (toId) => handOwner(toId, (target) => target.role === "admin"),
    assignOwner: (toId) => handOwner(toId, (target) => target.role === "admin" || target.role === "staff"),
    noteSignIn(id, at) {
      sql.run("UPDATE people SET last_sign_in_at = ? WHERE id = ? AND workspace_id = :ws", at, id);
    },
    removePlatform(id) {
      transaction(() => {
        const row = sql.get<{ email: string }>("SELECT email FROM people WHERE id = ? AND role = 'platform' AND workspace_id = :ws", id);
        if (!row) throw new PeopleError("not_found", "no such platform admin");
        sql.run("DELETE FROM people WHERE id = ? AND workspace_id = :ws", id);
        sql.run(SET_META, `${REMOVED_PLATFORM}${row.email}`, String(now()));
      });
      changed();
    },
    removedPlatforms: () => sql.all<{ key: string }>("SELECT key FROM people_meta WHERE key >= ? AND key < ? AND workspace_id = :ws", REMOVED_PLATFORM, `${REMOVED_PLATFORM}\uffff`)
      .map(({ key }) => key.slice(REMOVED_PLATFORM.length)),
    addSupportNotice(input) {
      const notice: SupportNotice = { id: `sn_${randomBytes(12).toString("base64url")}`, at: now(), ...input };
      transaction(() => {
        sql.run("INSERT INTO support_notices (id, at, action, actor_email, target_id, target_email, target_name, reason, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, :ws)",
          notice.id, notice.at, notice.action, notice.actorEmail, notice.targetId, notice.targetEmail, notice.targetName, notice.reason);
        sql.run("DELETE FROM support_notices WHERE workspace_id = :ws AND id NOT IN (SELECT id FROM support_notices WHERE workspace_id = :ws ORDER BY at DESC, rowid DESC LIMIT ?)", SUPPORT_NOTICES_KEPT);
      });
      changed();
      return notice;
    },
    supportNotices: (sinceExclusive, limit) => sql.all<Record<string, any>>("SELECT * FROM support_notices WHERE at > ? AND workspace_id = :ws ORDER BY at DESC, rowid DESC LIMIT ?", sinceExclusive, limit)
      .map((row) => ({ id: row.id, at: row.at, action: row.action, actorEmail: row.actor_email, targetId: row.target_id, targetEmail: row.target_email, targetName: row.target_name, reason: row.reason })),
    supportSeen: (personId) => sql.get<{ seen_at: number }>("SELECT seen_at FROM support_notice_seen WHERE person_id = ? AND workspace_id = :ws", personId)?.seen_at ?? 0,
    markSupportSeen(personId, upTo) {
      sql.run("INSERT INTO support_notice_seen (person_id, seen_at, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(person_id) DO UPDATE SET seen_at = max(seen_at, excluded.seen_at) WHERE support_notice_seen.workspace_id = :ws", personId, upTo);
    },
    transaction,
    meta: (key) => sql.get<{ value: string }>("SELECT value FROM people_meta WHERE key = ? AND workspace_id = :ws", key)?.value ?? null,
    setMeta(key, value) {
      sql.run(SET_META, key, value);
    },
    permissions: createPermissionStore(sql, { now, transaction, changed, limits: options.accessLimits, membersMax: PEOPLE_MAX }),
    supportLog: createSupportLog(sql, { now }),
    sites: createSiteStore(sql, { now, transaction }),
    onChange(listener) {
      listeners.add(listener);
      timer ??= setInterval(() => {
        const version = dataVersion();
        if (version === seenVersion) return;
        seenVersion = version;
        changed();
      }, options.pollMs ?? POLL_MS);
      timer.unref();
      return () => listeners.delete(listener);
    },
    close() {
      if (timer) clearInterval(timer);
      timer = null;
      listeners.clear();
      db.close();
    },
  };
  return store;
}
