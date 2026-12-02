// The scoped-query checker and its binding (roles-and-access SPEC-P6 T §3.3, tests 3 and 4): what it refuses with which
// message, what it accepts, and that `:ws` always carries the store's workspace id.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { checkScoped, scopedArgs, scopedDb, UnscopedQueryError } from "./scoped.ts";
import { PEOPLE_TABLES, PLATFORM_TABLES } from "./tables.ts";

const people = (sql: string) => checkScoped(sql, PEOPLE_TABLES, "named");
const platform = (sql: string) => checkScoped(sql, PLATFORM_TABLES, "named-or-positional");
const refused = (check: () => unknown, message: string) => {
  expect(check).toThrow(UnscopedQueryError);
  expect(check).toThrow(message);
};

describe("checkScoped refuses (test 3)", () => {
  it("a tenant SELECT, UPDATE or DELETE without the workspace filter", () => {
    refused(() => people("SELECT * FROM people WHERE id = ?"), "Unscoped query on people: add people.workspace_id = :ws.");
    refused(() => people("UPDATE people SET name = ? WHERE id = ?"), "Unscoped query on people: add people.workspace_id = :ws.");
    refused(() => people("DELETE FROM support_notices WHERE id = ?"), "Unscoped query on support_notices: add support_notices.workspace_id = :ws.");
  });

  it("a filter that is not `workspace_id = :ws` in WHERE or ON", () => {
    refused(() => people("SELECT * FROM people WHERE workspace_id = ?"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE workspace_id = :other"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE workspace_id = :ws || 'x'"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE NOT workspace_id = :ws"), "Unscoped query on people");
    refused(() => people("SELECT workspace_id = :ws AND id FROM people"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE CASE WHEN id = ? AND workspace_id = :ws THEN 1 END"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE id BETWEEN ? AND workspace_id = :ws"), "Unscoped query on people");
    refused(() => people("SELECT role, count(*) FROM people GROUP BY role HAVING count(*) > 0 AND workspace_id = :ws"), "Unscoped query on people");
    refused(() => people("SELECT * FROM people WHERE (workspace_id = :ws AND id = ?)"), "Unscoped query on people");
  });

  it("a two-table join with one filter, or unqualified filters", () => {
    refused(() => people("SELECT * FROM permission_role_members m JOIN people p ON p.id = m.person_id WHERE m.workspace_id = :ws"),
      "Unscoped query on people: add p.workspace_id = :ws.");
    refused(() => people("SELECT * FROM permission_role_members m JOIN people p ON p.id = m.person_id WHERE workspace_id = :ws AND workspace_id = :ws"),
      "Unscoped query on permission_role_members: add m.workspace_id = :ws.");
  });

  it("a join's ON filter for any table but the one it joins", () => {
    refused(() => people("SELECT * FROM people p LEFT JOIN permission_role_members m ON m.person_id = p.id AND p.workspace_id = :ws AND m.workspace_id = :ws"),
      "Unscoped query on people: add p.workspace_id = :ws.");
  });

  it("OR beside the filter", () => {
    refused(() => people("SELECT * FROM people WHERE workspace_id = :ws OR id = ?"), "OR beside the workspace filter on people: put the alternatives in parentheses.");
    refused(() => people("SELECT * FROM people p JOIN permission_role_members m ON m.person_id = p.id AND m.workspace_id = :ws OR 1 WHERE p.workspace_id = :ws"),
      "OR beside the workspace filter on permission_role_members: put the alternatives in parentheses.");
  });

  it("a comma join", () => {
    refused(() => people("SELECT * FROM people, permission_roles WHERE people.workspace_id = :ws AND permission_roles.workspace_id = :ws"),
      "Join tables with JOIN in scoped SQL.");
    refused(() => people("SELECT * FROM people p, permission_roles r WHERE p.workspace_id = :ws AND r.workspace_id = :ws"), "Join tables with JOIN in scoped SQL.");
  });

  it("a comma join after a join's ON or USING, or after INDEXED BY", () => {
    refused(() => people("SELECT g.* FROM people p JOIN people q ON q.workspace_id = :ws AND q.id = p.id, permission_grants g WHERE p.workspace_id = :ws"),
      "Join tables with JOIN in scoped SQL.");
    refused(() => people("SELECT g.* FROM people p JOIN people q USING (id), permission_grants g WHERE p.workspace_id = :ws AND q.workspace_id = :ws"),
      "Join tables with JOIN in scoped SQL.");
    refused(() => people("SELECT g.* FROM people p INDEXED BY people_email, permission_grants g WHERE p.workspace_id = :ws"), "Join tables with JOIN in scoped SQL.");
  });

  it("a table or join in parentheses after FROM or JOIN, whose tables would go unchecked", () => {
    const message = "Name the tables after FROM or JOIN without parentheses in scoped SQL.";
    refused(() => people("SELECT * FROM (people)"), message);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) SELECT id, name, :ws FROM (people) WHERE true"), message);
    refused(() => people("DELETE FROM permission_grants WHERE workspace_id = :ws AND subject_id IN (SELECT id FROM (people))"), message);
    refused(() => people("SELECT * FROM people p JOIN (permission_grants) g ON g.workspace_id = :ws WHERE p.workspace_id = :ws"), message);
    refused(() => people("SELECT * FROM (people p JOIN permission_grants g ON g.subject_id = p.id) WHERE p.workspace_id = :ws AND g.workspace_id = :ws"), message);
    refused(() => platform("SELECT * FROM (workflow_runs)"), message);
  });

  it("a RIGHT or FULL join's ON filter, which does not filter the table it keeps whole", () => {
    refused(() => people("SELECT p.* FROM json_each('[1]') j RIGHT JOIN people p ON p.workspace_id = :ws"), "Unscoped query on people: add p.workspace_id = :ws.");
    refused(() => people("SELECT p.* FROM json_each('[1]') j FULL JOIN people p ON p.workspace_id = :ws AND p.id = j.value"), "Unscoped query on people: add p.workspace_id = :ws.");
    refused(() => people("SELECT p.* FROM json_each('[1]') j FULL OUTER JOIN people p ON p.workspace_id = :ws AND p.id = j.value"), "Unscoped query on people: add p.workspace_id = :ws.");
    refused(() => platform("SELECT r.* FROM json_each(?) j RIGHT JOIN workflow_runs r ON r.workspace_id = ? AND r.id = j.value"),
      "Unscoped query on workflow_runs: add r.workspace_id = :ws.");
  });

  it("numbered parameters", () => {
    refused(() => people("SELECT * FROM department_requests WHERE workspace_id = :ws AND (?1 IS NULL OR status = ?1)"),
      "Numbered parameters are not allowed in scoped SQL; use names.");
  });

  it("an INSERT without workspace_id, or without :ws as its value", () => {
    refused(() => people("INSERT INTO support_notices (id, at) VALUES (?, ?)"), "Insert into support_notices without workspace_id.");
    refused(() => people("INSERT INTO support_notices VALUES (?, ?)"), "Insert into support_notices without workspace_id.");
    refused(() => people("INSERT INTO support_notices (id, workspace_id) VALUES (?, ?)"), "Insert into support_notices without workspace_id.");
    refused(() => people("INSERT INTO support_notices (id, workspace_id) VALUES (?, :ws), (?, ?)"), "Insert into support_notices without workspace_id.");
    refused(() => people("INSERT INTO permission_grants (workspace_id, subject_id) SELECT workspace_id, subject_id FROM permission_grants WHERE workspace_id = :ws"),
      "Insert into permission_grants without workspace_id.");
  });

  it("a child table without its parent", () => {
    refused(() => platform("SELECT * FROM workflow_steps WHERE run_id = ?"), "workflow_steps is reached only through workflow_runs.");
    refused(() => platform("DELETE FROM workflow_checkpoints WHERE run_id = ?"), "workflow_checkpoints is reached only through workflow_runs.");
  });

  it("a child table whose parent is elsewhere in the statement, outer-joined, beside an OR or in a compound (C8)", () => {
    const message = "workflow_steps is reached only through workflow_runs.";
    refused(() => platform("SELECT * FROM workflow_steps WHERE run_id = ? AND EXISTS (SELECT 1 FROM workflow_runs WHERE workspace_id = ?)"), message);
    refused(() => platform("SELECT s.* FROM workflow_steps s LEFT JOIN workflow_runs r ON r.id = s.run_id AND r.workspace_id = ?"), message);
    refused(() => platform("DELETE FROM workflow_steps WHERE run_id = ? OR run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ?)"), message);
    refused(() => platform("SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id OR 1 WHERE r.workspace_id = ?"), message);
    refused(() => platform("DELETE FROM workflow_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ? UNION SELECT ?)"), message);
    refused(() => platform("INSERT INTO workflow_steps (run_id, step_id) SELECT ?, id FROM workflow_runs WHERE workspace_id = ?"), message);
    refused(() => platform("INSERT INTO workflow_steps (run_id, step_id) VALUES (?, (SELECT count(*) FROM workflow_runs WHERE workspace_id = ?))"), message);
  });

  it("an OR or a comma join after the SQL function replace(), which starts no clause (C7, C5)", () => {
    const or = "OR beside the workspace filter on people: put the alternatives in parentheses.";
    refused(() => people("SELECT id, workspace_id FROM people WHERE workspace_id = :ws AND replace(email,'x','y') = 'zz' OR 1 = 1"), or);
    refused(() => people("UPDATE people SET name = 'pwned' WHERE workspace_id = :ws AND replace(email,' ','') = :e OR email = :e2"), or);
    refused(() => people("DELETE FROM people WHERE workspace_id = :ws AND replace(email,' ','') = :e OR email = :e2"), or);
    refused(() => people(`INSERT INTO people (id, name, workspace_id) VALUES (?, ?, :ws) ON CONFLICT (id) DO UPDATE SET name = excluded.name
      WHERE people.workspace_id = :ws AND replace(people.email,' ','') = 'zz' OR 1 = 1`), or);
    refused(() => people("SELECT p.id, x.id AS other, x.workspace_id FROM permission_roles r JOIN people p ON p.workspace_id = :ws AND replace(p.id,'p','r') = r.id, people x WHERE r.workspace_id = :ws"),
      "Join tables with JOIN in scoped SQL.");
  });

  it("an OR after `window` used as a name, which SQLite reads as a clause only in `WINDOW <name> AS` (C7)", () => {
    const or = "OR beside the workspace filter on people: put the alternatives in parentheses.";
    refused(() => people("SELECT id, workspace_id, name AS window FROM people WHERE workspace_id = :ws AND window = 'zz' OR 1 = 1"), or);
    refused(() => people("SELECT window.id, window.workspace_id FROM people window WHERE workspace_id = :ws AND window.name = 'zz' OR 1 = 1"), or);
    refused(() => people("UPDATE people AS window SET name = 'pwned' WHERE workspace_id = :ws AND window.email = 'zz' OR 1 = 1"), or);
    refused(() => platform("DELETE FROM workflow_steps AS window WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ?) AND window.step_id = ? OR 1 = 1"),
      "workflow_steps is reached only through workflow_runs.");
  });

  it("REPLACE on a child table, or an upsert on one whose conflict target does not name run_id (C8, C12)", () => {
    const into = "INSERT INTO workflow_checkpoints (seq, run_id, state, detail, at) SELECT ?, id, 'x', 'y', 0 FROM workflow_runs WHERE workspace_id = ? AND id = ?";
    const replaced = "REPLACE on workflow_checkpoints is not allowed in scoped SQL.";
    refused(() => platform(into.replace("INSERT", "INSERT OR REPLACE")), replaced);
    refused(() => platform(into.replace("INSERT", "REPLACE")), replaced);
    refused(() => platform("UPDATE OR REPLACE workflow_checkpoints SET seq = ? WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ? AND id = ?)"), replaced);
    const upsert = "Upsert on workflow_checkpoints must name run_id in its conflict target.";
    refused(() => platform(`${into} ON CONFLICT (seq) DO UPDATE SET detail = excluded.detail`), upsert);
    refused(() => platform(`${into} ON CONFLICT DO UPDATE SET detail = excluded.detail`), upsert);
  });

  it("an unknown table, a quoted identifier and an unknown table function", () => {
    refused(() => people("SELECT * FROM nobody_knows"), "Table nobody_knows is not classified (tenancy/tables.ts).");
    refused(() => people("SELECT * FROM main.people WHERE workspace_id = :ws"), "is not classified (tenancy/tables.ts).");
    refused(() => people(`SELECT * FROM "people"`), "Quoted identifiers are not allowed in scoped SQL.");
    refused(() => people("SELECT * FROM `people`"), "Quoted identifiers are not allowed in scoped SQL.");
    refused(() => people("SELECT * FROM [people]"), "Quoted identifiers are not allowed in scoped SQL.");
    refused(() => people("SELECT value FROM json_something(?)"), "Unknown table function json_something.");
  });

  it("a sub-select without its own filter, even with a second outer one (C6 per depth)", () => {
    refused(() => people("SELECT * FROM support_log WHERE workspace_id = :ws AND seq IN (SELECT max(seq) FROM support_log GROUP BY account_id)"),
      "Unscoped query on support_log: add support_log.workspace_id = :ws.");
    refused(() => people("SELECT * FROM support_log WHERE workspace_id = :ws AND seq IN (SELECT max(seq) FROM support_log GROUP BY account_id) AND workspace_id = :ws"),
      "Unscoped query on support_log: add support_log.workspace_id = :ws.");
    refused(() => people("SELECT (SELECT count(*) FROM people) AS n"), "Unscoped query on people");
  });

  it("REPLACE on a tenant table (C12)", () => {
    refused(() => people("INSERT OR REPLACE INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws)"), "REPLACE on people_meta is not allowed in scoped SQL.");
    refused(() => people("REPLACE INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws)"), "REPLACE on people_meta is not allowed in scoped SQL.");
    refused(() => people("UPDATE OR REPLACE people SET email = ? WHERE id = ? AND workspace_id = :ws"), "REPLACE on people is not allowed in scoped SQL.");
  });

  it("an upsert that can update another organisation's row (C12)", () => {
    const message = "Upsert on people_meta must end with WHERE people_meta.workspace_id = :ws.";
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value"), message);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE workspace_id = :ws"), message);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE excluded.workspace_id = :ws"), message);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) WHERE people_meta.workspace_id = :ws DO UPDATE SET value = excluded.value"), message);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE people_meta.workspace_id = :ws OR 1"),
      "OR beside the workspace filter on people_meta: put the alternatives in parentheses.");
  });

  it("a SET or DO UPDATE SET that moves a tenant row to another organisation, or a child row to another run (C13)", () => {
    const moved = "people.workspace_id cannot be changed in scoped SQL: it would move the row to another organisation.";
    refused(() => people("UPDATE people SET workspace_id = 'other' WHERE workspace_id = :ws"), moved);
    refused(() => people("UPDATE people AS p SET name = ?, workspace_id = ? WHERE p.workspace_id = :ws"), moved);
    refused(() => people("UPDATE OR IGNORE people SET (name, workspace_id) = (?, ?) WHERE workspace_id = :ws"), moved);
    refused(() => people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET workspace_id = 'other' WHERE people_meta.workspace_id = :ws"),
      "people_meta.workspace_id cannot be changed in scoped SQL: it would move the row to another organisation.");
    refused(() => platform("UPDATE access_teams SET workspace_id = 'other' WHERE workspace_id = ? AND id = ?"),
      "access_teams.workspace_id cannot be changed in scoped SQL: it would move the row to another organisation.");
    const run = "workflow_steps.run_id cannot be changed in scoped SQL: it would move the row to another run.";
    refused(() => platform("UPDATE workflow_steps SET run_id = ? WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ? AND id = ?)"), run);
    refused(() => platform(`INSERT INTO workflow_steps (run_id, step_id, status) SELECT id, ?, ? FROM workflow_runs WHERE workspace_id = ? AND id = ?
      ON CONFLICT (run_id, step_id) DO UPDATE SET status = excluded.status, run_id = 'other'`), run);
  });

  it("a second statement after a semicolon", () => {
    refused(() => people("SELECT * FROM people; SELECT 1 FROM people WHERE workspace_id = :ws"), "One statement at a time in scoped SQL.");
  });
});

describe("checkScoped accepts (test 3)", () => {
  it("each tenant reference with its own filter", () => {
    expect(people("SELECT * FROM people WHERE workspace_id = :ws AND id = ?")).toEqual({ named: true, positional: 0 });
    expect(people("UPDATE people SET name = ? WHERE id = ? AND workspace_id = :ws")).toEqual({ named: true, positional: 0 });
    expect(people("DELETE FROM support_notices WHERE workspace_id = :ws AND id NOT IN (SELECT id FROM support_notices WHERE workspace_id = :ws ORDER BY at DESC LIMIT ?)"))
      .toEqual({ named: true, positional: 0 });
    expect(people(`SELECT account_id AS id FROM support_log
      WHERE workspace_id = :ws AND seq IN (SELECT max(seq) FROM support_log WHERE workspace_id = :ws GROUP BY account_id) -- one row each
      ORDER BY at DESC`)).toEqual({ named: true, positional: 0 });
    expect(people("SELECT * FROM permission_role_members m JOIN people p ON p.id = m.person_id AND p.workspace_id = :ws WHERE m.workspace_id = :ws"))
      .toEqual({ named: true, positional: 0 });
    expect(people("SELECT * FROM people WHERE workspace_id = :ws AND role = 'it''s FROM nobody_knows \"x\" OR ?1'")).toEqual({ named: true, positional: 0 });
  });

  it("a derived table, a LEFT join's ON filter, a RIGHT join filtered in WHERE, and commas after the joins", () => {
    expect(people("SELECT t.id FROM (SELECT id FROM people WHERE workspace_id = :ws) t JOIN permission_grants g ON g.subject_id = t.id AND g.workspace_id = :ws"))
      .toEqual({ named: true, positional: 0 });
    expect(people("SELECT * FROM people p LEFT JOIN permission_role_members m ON m.person_id = p.id AND m.workspace_id = :ws WHERE p.workspace_id = :ws"))
      .toEqual({ named: true, positional: 0 });
    expect(people("SELECT p.* FROM json_each(?) j RIGHT JOIN people p ON p.id = j.value WHERE p.workspace_id = :ws")).toEqual({ named: true, positional: 0 });
    expect(people("SELECT p.id, m.role_id FROM people p JOIN permission_role_members m ON m.person_id = p.id AND m.workspace_id = :ws WHERE p.workspace_id = :ws ORDER BY p.id, m.role_id LIMIT ?, ?"))
      .toEqual({ named: true, positional: 0 });
  });

  it("(a OR b) AND workspace_id = :ws", () => {
    expect(people("SELECT * FROM department_requests WHERE (:status IS NULL OR status = :status) AND workspace_id = :ws")).toEqual({ named: true, positional: 0 });
  });

  it("CTEs, checking their bodies", () => {
    expect(people("WITH recent AS (SELECT id FROM people WHERE workspace_id = :ws ORDER BY created_at DESC LIMIT 5) SELECT id FROM recent"))
      .toEqual({ named: true, positional: 0 });
    refused(() => people("WITH recent AS (SELECT id FROM people ORDER BY created_at DESC LIMIT 5) SELECT id FROM recent"), "Unscoped query on people");
  });

  it("json_each(?) and the other table functions", () => {
    expect(people("SELECT value FROM json_each(?)")).toEqual({ named: false, positional: 0 });
    expect(people("SELECT p.id FROM people p JOIN json_each(?) j ON j.value = p.id WHERE p.workspace_id = :ws")).toEqual({ named: true, positional: 0 });
  });

  it("an upsert ending with WHERE <table>.workspace_id = :ws, and INSERT OR IGNORE listing workspace_id", () => {
    expect(people("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE people_meta.workspace_id = :ws"))
      .toEqual({ named: true, positional: 0 });
    expect(people("INSERT INTO support_notice_seen (person_id, seen_at, workspace_id) VALUES (?, ?, :ws) ON CONFLICT(person_id) DO NOTHING"))
      .toEqual({ named: true, positional: 0 });
    expect(people("INSERT OR IGNORE INTO routine_authors (routine_id, person_id, created_at, workspace_id) VALUES (?, ?, ?, :ws)")).toEqual({ named: true, positional: 0 });
    expect(people(`INSERT INTO permission_grants (workspace_id, subject_kind, subject_id, permission)
      SELECT :ws, 'role', ?, permission FROM permission_grants WHERE workspace_id = :ws AND subject_kind = 'role' AND subject_id = ?`)).toEqual({ named: true, positional: 0 });
  });

  it("PRAGMA, DDL and statements naming no table", () => {
    expect(people("PRAGMA data_version")).toEqual({ named: false, positional: 0 });
    expect(people("CREATE TABLE IF NOT EXISTS nobody_knows (id TEXT)")).toEqual({ named: false, positional: 0 });
    expect(people("ALTER TABLE people ADD COLUMN workspace_id TEXT")).toEqual({ named: false, positional: 0 });
    expect(people("BEGIN IMMEDIATE")).toEqual({ named: false, positional: 0 });
    expect(people("SELECT 1")).toEqual({ named: false, positional: 0 });
  });

  it("platform tables without a filter, and `workspace_id = ?` in platform mode only", () => {
    expect(platform("SELECT value FROM platform_meta WHERE key = 'workspace_id'")).toEqual({ named: false, positional: 0 });
    expect(platform("SELECT * FROM access_teams WHERE workspace_id = ? AND id = ?")).toEqual({ named: false, positional: 1 });
    expect(platform("INSERT INTO access_team_managers (workspace_id, team_id, email) VALUES (?, ?, ?)")).toEqual({ named: false, positional: 1 });
    expect(platform("SELECT * FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE r.workspace_id = ? AND s.run_id = ?"))
      .toEqual({ named: false, positional: 1 });
    expect(platform("INSERT INTO workflow_steps (run_id, step) SELECT id, ? FROM workflow_runs WHERE id = ? AND workspace_id = :ws")).toEqual({ named: true, positional: 0 });
    refused(() => people("INSERT INTO support_notices (id, workspace_id) VALUES (?, ?)"), "Insert into support_notices without workspace_id.");
  });

  it("a child table through its own run: run_id IN its runs, or an inner join on the run's id (C8)", () => {
    expect(platform("UPDATE workflow_steps SET status = ? WHERE run_id IN (SELECT id FROM workflow_runs WHERE workspace_id = ? AND id = ?) AND step_id = ?"))
      .toEqual({ named: false, positional: 1 });
    expect(platform("SELECT s.* FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id AND r.workspace_id = ?")).toEqual({ named: false, positional: 1 });
    expect(platform("SELECT s.* FROM workflow_runs r INNER JOIN workflow_steps s ON r.id = s.run_id WHERE r.workspace_id = ?")).toEqual({ named: false, positional: 1 });
  });

  it("the SQL function replace() beside the filter", () => {
    expect(people("SELECT id FROM people WHERE workspace_id = :ws AND replace(email, ' ', '') = ?")).toEqual({ named: true, positional: 0 });
  });

  it("a WINDOW clause, `window` as an alias, and a child upsert whose conflict target names run_id", () => {
    expect(people("SELECT id, row_number() OVER w AS n FROM people WHERE workspace_id = :ws WINDOW w AS (ORDER BY id)")).toEqual({ named: true, positional: 0 });
    expect(people("SELECT window.id FROM people window WHERE window.workspace_id = :ws AND (window.name = 'zz' OR 1 = 1)")).toEqual({ named: true, positional: 0 });
    expect(platform(`INSERT INTO workflow_steps (run_id, step_id, status) SELECT id, ?, ? FROM workflow_runs WHERE workspace_id = ? AND id = ?
      ON CONFLICT (run_id, step_id) DO UPDATE SET status = excluded.status`)).toEqual({ named: false, positional: 1 });
    expect(platform("INSERT INTO workflow_checkpoints (seq, run_id, state) SELECT ?, id, ? FROM workflow_runs WHERE workspace_id = ? AND id = ? ON CONFLICT (seq) DO NOTHING"))
      .toEqual({ named: false, positional: 1 });
  });

  it("a SET of run_id on a tenant table, and workspace_id read on the right of a SET (C13)", () => {
    expect(platform("UPDATE clarification_requests SET run_id = COALESCE(run_id, ?) WHERE workspace_id = ? AND id = ?")).toEqual({ named: false, positional: 1 });
    expect(people("UPDATE people SET name = workspace_id WHERE workspace_id = :ws AND id = ?")).toEqual({ named: true, positional: 0 });
  });
});

describe("binding (test 4)", () => {
  let db: DatabaseSync | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  const open = () => {
    db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE people_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, workspace_id TEXT)");
    db.exec("INSERT INTO people_meta (key, value, workspace_id) VALUES ('mine', '1', 'ws_mine'), ('theirs', '2', 'ws_other')");
    return scopedDb(db, "ws_mine", PEOPLE_TABLES);
  };

  it("binds :ws from the store, never from the caller", () => {
    const sql = open();
    expect(sql.workspaceId).toBe("ws_mine");
    expect(sql.all("SELECT key FROM people_meta WHERE workspace_id = :ws")).toEqual([{ key: "mine" }]);
    expect(sql.all("SELECT key FROM people_meta WHERE workspace_id = :ws", { ws: "ws_other" })).toEqual([{ key: "mine" }]);
    expect(sql.get("SELECT value FROM people_meta WHERE workspace_id = :ws AND key = :key", { key: "mine", ws: "ws_other" })).toEqual({ value: "1" });
    expect(sql.get("SELECT value FROM people_meta WHERE workspace_id = :ws AND key = ?", "theirs")).toBeUndefined();
    expect(sql.run("UPDATE people_meta SET value = ? WHERE workspace_id = :ws", "9").changes).toBe(1);
    expect(sql.run("INSERT INTO people_meta (key, value, workspace_id) VALUES (?, ?, :ws)", "new", "3").changes).toBe(1);
    expect(db!.prepare("SELECT key, value, workspace_id FROM people_meta ORDER BY key").all()).toEqual([
      { key: "mine", value: "9", workspace_id: "ws_mine" },
      { key: "new", value: "3", workspace_id: "ws_mine" },
      { key: "theirs", value: "2", workspace_id: "ws_other" },
    ]);
  });

  it("checks before it prepares", () => {
    const sql = open();
    expect(() => sql.run("DELETE FROM people_meta")).toThrow(UnscopedQueryError);
    expect(db!.prepare("SELECT count(*) AS n FROM people_meta").get()).toEqual({ n: 2 });
  });

  it("passes no named object to a statement without :ws", () => {
    const sql = open();
    expect(sql.get("SELECT ? AS v", 5)).toEqual({ v: 5 });
    expect(sql.get("SELECT :v AS v", { v: 6 })).toEqual({ v: 6 });
    expect(sql.get<{ user_version: number }>("PRAGMA user_version")).toEqual({ user_version: 0 });
  });

  it("refuses `workspace_id = ?` in positional mode when the workspace id is not among the params (C11)", () => {
    const sql = "SELECT * FROM access_teams WHERE workspace_id = ? AND id = ?";
    refused(() => scopedArgs(sql, "ws_mine", PLATFORM_TABLES, "named-or-positional", ["ws_other", "t_1"]),
      "Unscoped query on access_teams: the workspace id is not among the parameters.");
    refused(() => scopedArgs(sql, "ws_mine", PLATFORM_TABLES, "named-or-positional", [{ ws: "ws_mine" }, "ws_other", "t_1"]),
      "Unscoped query on access_teams: the workspace id is not among the parameters.");
    expect(scopedArgs(sql, "ws_mine", PLATFORM_TABLES, "named-or-positional", ["ws_mine", "t_1"])).toEqual({ positional: ["ws_mine", "t_1"] });
    expect(scopedArgs("SELECT * FROM access_teams WHERE workspace_id = :ws AND id = ?", "ws_mine", PLATFORM_TABLES, "named-or-positional", ["t_1"]))
      .toEqual({ named: { ws: "ws_mine" }, positional: ["t_1"] });
  });
});
