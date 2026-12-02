// Sites (docs/features/roles-and-access/SPEC-P6 S §4 tests 1 to 6, 9 and 11): one table born scoped, one default row, and no
// reader for access. Made-up files only, in a temp folder.
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { platformDbPath } from "./agent-platform/db.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "./people-store.ts";
import { DEFAULT_SITE_NAME } from "./sites.ts";
import { removeTempDir } from "./testing/cleanup.ts";

let dir: string;
let file: string;
const open: Array<PeopleStore | DatabaseSync> = [];
const store = () => {
  const made = createPeopleStore(file, { now: () => 1_000 });
  open.push(made);
  return made;
};
/** Opens and closes the store, as a server start and stop would. */
const start = () => createPeopleStore(file, { now: () => 1_000 }).close();
const raw = () => {
  const db = new DatabaseSync(file);
  open.push(db);
  return db;
};
const siteRows = () => raw().prepare("SELECT * FROM sites ORDER BY rowid").all() as Array<Record<string, unknown>>;
const insert = (values: string) => raw().exec(`INSERT INTO sites (workspace_id, id, name, created_at, created_by) VALUES (${values}, 1, 'cli')`);
const refused = (values: string) => { try { insert(values); return false; } catch { return true; } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-sites-"));
  file = join(dir, PEOPLE_FILE);
});
afterEach(async () => {
  for (const one of open.splice(0)) one.close();
  await removeTempDir(dir);
});

describe("the default site", () => {
  it("1: a fresh people.db has one site of this organisation, named Main branch, and the meta row", () => {
    const people = store();
    const [only, ...more] = siteRows();
    expect(more).toEqual([]);
    expect(only).toEqual({ workspace_id: people.workspaceId, id: expect.stringMatching(/^s_[\w-]{16}$/), name: "Main branch", created_at: 1_000, created_by: "migration" });
    expect(DEFAULT_SITE_NAME).toBe("Main branch");
    expect(people.meta("sites")).toBe("1");
    expect(people.sites.list()).toEqual([{ id: only!.id, name: "Main branch", createdAt: 1_000, createdBy: "migration" }]);
  });

  it("2, 3: a second open adds none and changes none, and a renamed default stays one row with its name", () => {
    start();
    const first = siteRows();
    start();
    expect(siteRows()).toEqual(first);
    raw().exec("UPDATE sites SET name = 'X'");
    start();
    expect(siteRows()).toEqual([{ ...first[0], name: "X" }]);
  });

  it("4: another organisation's row is not listed and not touched, and this one still gets its own", () => {
    start();
    insert("'ws_other', 's_aaaaaaaaaaaaaaaa', 'Elsewhere'");
    const people = store();
    expect(people.sites.list().map(({ name }) => name)).toEqual(["Main branch"]);
    expect(siteRows().map((row) => [row.workspace_id === people.workspaceId, row.name])).toEqual([[true, "Main branch"], [false, "Elsewhere"]]);
  });

  it("5: the CHECKs refuse a bad id, a blank or long name and no organisation", () => {
    store();
    expect([
      refused("'ws_x', 'x', 'A'"), refused("'ws_x', 'r_aaaaaaaaaaaaaaaa', 'A'"), refused("'ws_x', 's_aaaaaaaaaaaaaaaa', ''"), refused("'ws_x', 's_aaaaaaaaaaaaaaaa', '   '"),
      refused(`'ws_x', 's_aaaaaaaaaaaaaaaa', '${"n".repeat(61)}'`), refused("NULL, 's_aaaaaaaaaaaaaaaa', 'A'"), refused("'', 's_aaaaaaaaaaaaaaaa', 'A'"),
    ]).toEqual([true, true, true, true, true, true, true]);
    expect(refused("'ws_x', 's_aaaaaaaaaaaaaaaa', 'A'")).toBe(false);
  });

  it("6: two stores opened on a file with no site make one row", () => {
    const first = store();
    const second = store();
    expect([first.sites.list().length, second.sites.list().length, siteRows().length]).toEqual([1, 1, 1]);
  });

  it("11: a restored agent-platform.db's id relabels the default site, which keeps its id, and no second is made", () => {
    const platform = (id: string) => {
      const db = new DatabaseSync(platformDbPath(dir));
      db.exec("CREATE TABLE IF NOT EXISTS platform_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT INTO platform_meta (key, value) VALUES ('workspace_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(id);
      db.close();
    };
    platform("ws_A");
    start();
    const [before] = siteRows();
    platform("ws_B");
    start();
    expect(siteRows()).toEqual([{ ...before, workspace_id: "ws_B" }]);
  });
});

describe("the fence (decision 3)", () => {
  const ROOT = join(import.meta.dirname);
  const sources = (where: string): string[] => readdirSync(where).flatMap((name) => {
    const path = join(where, name);
    return statSync(path).isDirectory() ? (name === "node_modules" ? [] : sources(path)) : name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });

  it("9: only the people store, the sites module and the clinic-settings route read sites", () => {
    const ALLOWED = new Set(["people-store.ts", "sites.ts", "routes/access.ts"]);
    const found = sources(ROOT).filter((path) => !ALLOWED.has(relative(ROOT, path)) && /\/sites\.ts"|\b(?:people|peopleStore|store)\.sites\.\w+\(/.test(readFileSync(path, "utf8")));
    // Sites have no access rule yet. A consumer needs the site-limit design (SPEC-P6 §3.5) first.
    expect(found.map((path) => relative(ROOT, path))).toEqual([]);
  });
});
