// Branches of the clinic (docs/features/roles-and-access/SPEC-P6 S, §0.R R-S1): one table in people.db, born scoped, and one
// default row. Nothing reads it for access, so it can neither widen nor narrow anyone; the only reader is the Settings row that
// names the branch (routes/access.ts). An older server ignores the table. Every statement goes through the people store's
// ScopedDb. The table lives in people.db and so stays out of backups, with the rest of that file.
import { randomBytes } from "node:crypto";

import type { ScopedDb } from "./tenancy/scoped.ts";

export const SITES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS sites (
    workspace_id TEXT NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 64),
    id           TEXT PRIMARY KEY CHECK (id GLOB 's_*' AND length(id) = 18),
    name         TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    created_at   INTEGER NOT NULL,
    created_by   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sites_workspace ON sites(workspace_id);
  INSERT OR IGNORE INTO people_meta (key, value) VALUES ('sites', '1');
`;

export const DEFAULT_SITE_NAME = "Main branch";
export const SITE_NAME_MAX = 60;

export interface Site { id: string; name: string; createdAt: number; createdBy: string }
export interface SiteStore {
  /** This organisation's sites, oldest first. Today exactly one. */
  list(): Site[];
  /** Renames the default (oldest) site, in the people store's transaction. */
  renameDefault(name: string): { before: Site; after: Site };
}
interface Deps { now: () => number; transaction: <T>(write: () => T) => T }
interface Row { id: string; name: string; created_at: number; created_by: string }

const site = (row: Row): Site => ({ id: row.id, name: row.name, createdAt: row.created_at, createdBy: row.created_by });
const LIST = "SELECT id, name, created_at, created_by FROM sites WHERE workspace_id = :ws ORDER BY created_at, rowid";

/** The name as saved (trimmed), or null when it is not 1 to 60 characters after the trim. Characters as the table CHECK's
 * length() counts them (code points), not UTF-16 units, so an emoji counts once. */
export function cleanSiteName(input: unknown): string | null {
  const name = typeof input === "string" ? input.trim() : "";
  const length = [...name].length;
  return length >= 1 && length <= SITE_NAME_MAX ? name : null;
}

export function createSiteStore(sql: ScopedDb, deps: Deps): SiteStore {
  const list = () => sql.all<Row>(LIST).map(site);
  return {
    list,
    renameDefault: (name) => deps.transaction(() => {
      const [before] = list();
      sql.run("UPDATE sites SET name = ? WHERE id = ? AND workspace_id = :ws", name, before!.id);
      return { before: before!, after: { ...before!, name } };
    }),
  };
}

/** Once per open: when this organisation has no site, inserts the default one. Keyed on "has a row", never on the name, so a
 * rename never makes a second default. In the people store's BEGIN IMMEDIATE, so two processes opening the file together make one. */
export function ensureDefaultSite(sql: ScopedDb, deps: Deps): void {
  deps.transaction(() => {
    if (sql.get("SELECT id FROM sites WHERE workspace_id = :ws LIMIT 1")) return;
    sql.run("INSERT INTO sites (workspace_id, id, name, created_at, created_by) VALUES (:ws, ?, ?, ?, 'migration')",
      `s_${randomBytes(12).toString("base64url")}`, DEFAULT_SITE_NAME, deps.now());
  });
}
