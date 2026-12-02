// Where the organisation id is read before any store exists (roles-and-access SPEC-P6 T §3.1, §3.2): agent-platform.db's
// platform_meta row (P, the anchor) and people.db's people_meta row (Q). Each file is opened read-only, never created,
// and a missing or unreadable file, table or row is null. The file names are PLATFORM_DB_FILE and PEOPLE_FILE, written
// out: importing them would make an import cycle with the two stores that call these.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

function storedWorkspaceId(file: string, table: "platform_meta" | "people_meta"): string | null {
  try {
    // A read-only connection to a WAL file still makes a missing -wal and -shm, and cannot remove them as the last to close.
    // With no -wal beside it (no process has it open), the file holds every write: it is opened immutable, writing nothing.
    const at = pathToFileURL(file);
    if (!existsSync(`${file}-wal`)) at.searchParams.set("immutable", "1");
    const db = new DatabaseSync(at, { readOnly: true });
    try {
      return (db.prepare(`SELECT value FROM ${table} WHERE key = 'workspace_id'`).get() as { value: string } | undefined)?.value || null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** P: the workspace id of `<dataDir>/agent-platform.db`. */
export const platformWorkspaceId = (dataDir: string) => storedWorkspaceId(join(dataDir, "agent-platform.db"), "platform_meta");

/** Q: the organisation id of the people.db beside the agent-platform.db at `location`; null for `:memory:`. */
export const peopleWorkspaceId = (location: string) => (location === ":memory:" ? null : storedWorkspaceId(join(dirname(location), "people.db"), "people_meta"));
