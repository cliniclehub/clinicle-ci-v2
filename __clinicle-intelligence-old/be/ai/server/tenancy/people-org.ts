// The organisation id in people.db (roles-and-access SPEC-P6 T §3.1, §3.2, §S6-2), run by createPeopleStore before any store
// is built. The only code that touches people.db rows with the raw handle. In one BEGIN IMMEDIATE, with the schema strings
// first (the new tables and meta rows, §2.1), so a crash leaves the file as it was and a second process finds nothing to do:
// - each tenant table without the column gains a nullable `workspace_id` (NULL = written by an older server);
// - the id is agent-platform.db's (P) when it has one, else people.db's own (Q), else a new one;
// - when P differs from Q (another install's agent-platform.db was restored; people.db is not in backups), every row of
//   every tenant table labelled Q is relabelled P, and Q is kept as `workspace_previous`;
// - every NULL row is labelled.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { PEOPLE_TABLES } from "./tables.ts";

const TENANT = Object.keys(PEOPLE_TABLES).filter((name) => PEOPLE_TABLES[name] === "tenant");
const SET_META = "INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, workspace_id = excluded.workspace_id";

/** Returns this file's organisation id. `schema`: the store's schema strings, run first; `platformWs` is P, or null when
 * agent-platform.db has none. */
export function adoptWorkspace(db: DatabaseSync, schema: readonly string[], platformWs: string | null, log: (line: string) => void): string {
  const lines: string[] = [];
  let ws: string;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const sql of schema) db.exec(sql);
      for (const table of TENANT) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!columns.some(({ name }) => name === "workspace_id")) db.exec(`ALTER TABLE ${table} ADD COLUMN workspace_id TEXT`);
      }
      const own = (db.prepare("SELECT value FROM people_meta WHERE key = 'workspace_id'").get() as { value: string } | undefined)?.value ?? null;
      ws = platformWs ?? own ?? `ws_${randomUUID()}`;
      if (own !== null && own !== ws) {
        for (const table of TENANT) db.prepare(`UPDATE ${table} SET workspace_id = ? WHERE workspace_id = ?`).run(ws, own);
        db.prepare(SET_META).run("workspace_previous", own, ws);
        lines.push(`people: people.db now belongs to workspace ${ws} (agent-platform.db); it belonged to ${own}.`);
      }
      let labelled = 0;
      for (const table of TENANT) labelled += Number(db.prepare(`UPDATE ${table} SET workspace_id = ? WHERE workspace_id IS NULL`).run(ws).changes);
      // On the first open every row is unlabelled; after it, only an older server's rows are.
      if (own !== null && labelled > 0) lines.push(`people: labelled ${labelled} rows an older server wrote.`);
      if (own !== ws) db.prepare(SET_META).run("workspace_id", ws, ws);
      db.prepare("INSERT OR IGNORE INTO people_meta (key, value, workspace_id) VALUES ('tenancy', '1', ?)").run(ws);
      db.exec("COMMIT");
    } catch (error) {
      // SQLite rolls back by itself on a full disk or an I/O error; the error to name is that one.
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    throw new Error(`people: could not add organisation ids to people.db (${error instanceof Error ? error.message : String(error)}). Nothing was changed; the server did not start.`, { cause: error });
  }
  for (const line of lines) log(line);
  return ws;
}
