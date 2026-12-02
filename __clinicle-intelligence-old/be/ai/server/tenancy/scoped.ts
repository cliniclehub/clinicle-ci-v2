// The scoped-query checker (roles-and-access SPEC-P6 T §3.3): a statement on a `tenant` table that does not filter, or
// write, the workspace id throws before it is prepared. A structural check of the SQL text, not a parser: it catches a
// missing filter, a filter in the wrong place and an OR-widened filter (rules C1-C13, with §S6-3), not deliberately
// obfuscated SQL, which review must catch. `:ws` is always bound from the store, never from the caller.
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

import { TABLE_FUNCTIONS } from "./tables.ts";

export type TableClass = "tenant" | "platform" | { childOf: string };
/** "named": the workspace is always `:ws` (people.db). "named-or-positional": `= ?` is also accepted when the workspace id
 * is among the params (agent-platform.db, whose statements already pass it positionally). */
export type ScopedMode = "named" | "named-or-positional";
/** Positional values, or a named object first (merged with `{ ws }`). */
export type Params = SQLInputValue[] | [named: Record<string, SQLInputValue>, ...positional: SQLInputValue[]];

/** A programming error: the server answers 500. */
export class UnscopedQueryError extends Error {
  readonly code = "unscoped_query";
  constructor(message: string) {
    super(message);
    this.name = "UnscopedQueryError";
  }
}

export interface ScopedDb {
  readonly workspaceId: string;
  get<T>(sql: string, ...params: Params): T | undefined;
  all<T>(sql: string, ...params: Params): T[];
  run(sql: string, ...params: Params): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface Token { kind: "word" | "param" | "punct" | "value"; text: string; up: string }
/** A token, or a parenthesised group of items. */
type Item = Token | Item[];
type ClauseKind = "start" | "where" | "on" | "upsert" | "conflict" | "set" | "other";
/** `runs`: C8 terms. In a WHERE, `[child.]run_id IN (SELECT id FROM <parent> WHERE …)` (`parent` is the table); in an ON,
 * `<parent>.id = <child>.run_id` (`parent` is the reference's alias). */
interface Clause { kind: ClauseKind; segment: number; or: boolean; preds: Pred[]; runs: Array<{ child: string | null; parent: string }>; join?: Ref }
interface Pred { q: string | null; clause: Clause; positional: boolean }
interface Ref { table: string; cls: TableClass; kind: "from" | "join" | "update" | "into"; q: string; segment: number; replace: boolean; cols?: number; inner?: boolean }
interface Analysis { named: boolean; positional: number; on?: string }

const fail = (message: string): never => {
  throw new UnscopedQueryError(message);
};
const unscoped = (table: string, q: string) => fail(`Unscoped query on ${table}: add ${q}.workspace_id = :ws.`);
const withoutWorkspace = (table: string) => fail(`Insert into ${table} without workspace_id.`);
const unreached = (table: string, parent: string) => fail(`${table} is reached only through ${parent}.`);

// Spaces and comments | '…' | identifier | parameter | number | quoted identifier | anything else.
const TOKEN = /(\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*'?)|([A-Za-z_][\w$]*)|(\?\d*|[:@$][A-Za-z_]\w*)|(\d[\w.]*|\.\d\w*)|(["`[])|(<>|!=|<=|>=|==|\|\||<<|>>|->>|->|[\s\S])/g;
const PASS = new Set(["CREATE", "ALTER", "DROP", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT"]);
/** REPLACE is not one: `replace(` is a function, and INTO or UPDATE starts `REPLACE INTO`, `INSERT OR REPLACE` and `UPDATE OR REPLACE`.
 * Nor is WINDOW: SQLite reads it as a keyword only in `WINDOW <name> AS`, and as a name (an alias) anywhere else. */
const CLAUSES = new Set(["SELECT", "FROM", "GROUP", "HAVING", "ORDER", "LIMIT", "SET", "VALUES", "RETURNING", "JOIN", "USING", "INSERT", "DELETE", "INTO"]);
const COMPOUND = new Set(["UNION", "EXCEPT", "INTERSECT"]);
const ALIAS_STOP = new Set(["WHERE", "ON", "USING", "JOIN", "LEFT", "RIGHT", "FULL", "INNER", "OUTER", "CROSS", "NATURAL", "ORDER", "GROUP", "HAVING",
  "LIMIT", "OFFSET", "SET", "INDEXED", "NOT", "VALUES", "SELECT", "DEFAULT", "UNION", "EXCEPT", "INTERSECT", "RETURNING", "DO", "FROM"]);
/** What may follow `workspace_id = :ws` for it to be the whole term. */
const PRED_END = new Set(["AND", "OR", "ORDER", "GROUP", "LIMIT", "JOIN", "INNER", "LEFT", "CROSS", "NATURAL", "RIGHT", "FULL", "WHERE", "RETURNING",
  "UNION", "EXCEPT", "INTERSECT", "HAVING", "WINDOW", "ON"]);
const OUTER = ["LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "NATURAL"];
const SELECT_END = new Set(["FROM", "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "WINDOW", "UNION", "EXCEPT", "INTERSECT", "ON", "RETURNING"]);

const word = (item: Item | undefined, up?: string): item is Token => !!item && !Array.isArray(item) && item.kind === "word" && (up === undefined || item.up === up);
const punct = (item: Item | undefined, text: string) => !!item && !Array.isArray(item) && item.kind === "punct" && item.text === text;
const lower = (token: Token) => token.text.toLowerCase();
/** `WINDOW <name> AS` at `at`: the WINDOW clause, the only place SQLite reads WINDOW as a keyword. */
const windowClause = (items: Item[], at: number) => word(items[at], "WINDOW") && word(items[at + 1]) && word(items[at + 2], "AS");

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  for (const match of sql.matchAll(TOKEN)) {
    if (match[1]) continue;
    if (match[6]) fail("Quoted identifiers are not allowed in scoped SQL.");
    const text = match[0];
    const kind = match[2] || match[5] ? "value" : match[3] ? "word" : match[4] ? "param" : "punct";
    if (kind === "param" && /^\?\d/.test(text)) fail("Numbered parameters are not allowed in scoped SQL; use names.");
    tokens.push({ kind, text, up: text.toUpperCase() });
  }
  return tokens;
}

function nest(tokens: Token[]): Item[] {
  const root: Item[] = [];
  const open: Item[][] = [root];
  for (const token of tokens) {
    if (token.text === "(") {
      const group: Item[] = [];
      open.at(-1)!.push(group);
      open.push(group);
    } else if (token.text === ")") {
      if (open.length === 1) fail("Unbalanced parentheses in scoped SQL.");
      open.pop();
    } else open.at(-1)!.push(token);
  }
  if (open.length !== 1) fail("Unbalanced parentheses in scoped SQL.");
  return root;
}

/** `name [(columns)] AS [NOT] [MATERIALIZED] (` anywhere: the names a WITH declares. */
function cteNames(items: Item[], names: Set<string>): Set<string> {
  items.forEach((item, i) => {
    if (Array.isArray(item)) {
      cteNames(item, names);
      return;
    }
    if (!word(item)) return;
    let j = Array.isArray(items[i + 1]) ? i + 2 : i + 1;
    if (!word(items[j], "AS")) return;
    j++;
    if (word(items[j], "NOT")) j++;
    if (word(items[j], "MATERIALIZED")) j++;
    if (Array.isArray(items[j])) names.add(lower(item));
  });
  return names;
}

/** Top-level comma-separated parts. */
function split(items: Item[]): Item[][] {
  const parts: Item[][] = [[]];
  for (const item of items) if (punct(item, ",")) parts.push([]); else parts.at(-1)!.push(item);
  return parts;
}

/** Checks one statement's groups (C3-C9, C11 counting, C12, C13). */
function check(root: Item[], tables: Readonly<Record<string, TableClass>>, mode: ScopedMode) {
  const ctes = cteNames(root, new Set());
  let positional = 0;
  let on: string | undefined;

  const classify = (name: string): TableClass | undefined => {
    if (Object.hasOwn(tables, name)) return tables[name];
    return ctes.has(name) ? undefined : fail(`Table ${name} is not classified (tenancy/tables.ts).`);
  };

  /** The workspace value in one INSERT position: `:ws`, or `?` in platform mode. */
  const value = (part: Item[] | undefined, table: string) => {
    const token = part?.length === 1 ? part[0] : undefined;
    if (token && !Array.isArray(token) && token.text === ":ws") return;
    if (!token || Array.isArray(token) || token.text !== "?" || mode !== "named-or-positional") withoutWorkspace(table);
    positional++;
    on ??= table;
  };

  const group = (items: Item[]) => {
    const refs: Ref[] = [];
    const clauses: Clause[] = [];
    /** Each DO UPDATE, with the conflict target before it. */
    const upserts: Array<{ clause?: Clause; target?: Item[] }> = [];
    /** Each column a SET or DO UPDATE SET assigns. */
    const assigned: Array<{ column: string; upsert: boolean }> = [];
    let conflictTarget: Item[] | undefined;
    const conjunctions = new Set<number>();
    let segment = 0;
    let clause: Clause = { kind: "start", segment, or: false, preds: [], runs: [] };
    let cases = 0;
    let between = 0;
    let upsert = false;
    let lastJoin: Ref | undefined;
    let skipUpdate = -1;
    /** Between FROM and the clause after its joins, where a top-level comma would join another table (C5). */
    let joining = false;
    const begin = (kind: ClauseKind, join?: Ref) => {
      clause = { kind, segment, or: false, preds: [], runs: [], join };
      clauses.push(clause);
      joining = false;
    };

    /** FROM/JOIN source at `at`: a table, a derived group or a table function, then an alias, then no comma (C3-C5). */
    const source = (at: number, kind: "from" | "join"): Ref | undefined => {
      let j = at;
      let ref: Ref | undefined;
      const first = items[j];
      if (Array.isArray(first)) {
        // A derived table is checked as its own group; a table or join in parentheses has no FROM there to be found by.
        if (!(word(first[0], "SELECT") || word(first[0], "WITH") || word(first[0], "VALUES"))) fail("Name the tables after FROM or JOIN without parentheses in scoped SQL.");
        j++;
      } else if (word(first)) {
        let name = lower(first);
        for (let next = items[j + 2]; punct(items[j + 1], ".") && word(next); next = items[j + 2]) {
          name += `.${lower(next)}`;
          j += 2;
        }
        if (Array.isArray(items[j + 1])) {
          if (!TABLE_FUNCTIONS.includes(name)) fail(`Unknown table function ${name}.`);
          j += 2;
        } else {
          const cls = classify(name);
          if (cls) ref = { table: name, cls, kind, q: name, segment, replace: false };
          j++;
        }
      } else return undefined;
      const alias = word(items[j], "AS") ? items[j + 1] : items[j];
      if (word(alias) && (alias !== items[j] || !(ALIAS_STOP.has(alias.up) || windowClause(items, j)))) {
        if (ref) ref.q = lower(alias);
        j += alias === items[j] ? 1 : 2;
      }
      if (punct(items[j], ",")) fail("Join tables with JOIN in scoped SQL.");
      if (ref) refs.push(ref);
      return ref;
    };

    /** UPDATE or INTO target at `at`. */
    const target = (at: number, kind: "update" | "into", replace: boolean) => {
      const name = items[at];
      const cls = word(name) ? classify(lower(name)) : undefined;
      if (!cls || !word(name)) return;
      const ref: Ref = { table: lower(name), cls, kind, q: lower(name), segment, replace };
      let j = at + 1;
      const alias = items[j + 1];
      if (word(items[j], "AS") && word(alias)) {
        ref.q = lower(alias);
        j += 2;
      }
      if (kind === "into" && Array.isArray(items[j])) ref.cols = j;
      refs.push(ref);
    };

    /** `[q.]workspace_id = :ws` (or `= ?` in platform mode) as a whole term after WHERE, ON or a conjunction AND. */
    const predicate = (i: number) => {
      if (clause.kind !== "where" && clause.kind !== "on" && clause.kind !== "upsert") return;
      const qualifier = punct(items[i - 1], ".") ? items[i - 2] : undefined;
      if (qualifier !== undefined && !word(qualifier)) return;
      const start = qualifier ? i - 2 : i;
      const before = items[start - 1];
      if (!word(before) || !(before.up === "WHERE" || before.up === "ON" || (before.up === "AND" && conjunctions.has(start - 1)))) return;
      const value = items[i + 2];
      if (!punct(items[i + 1], "=") || !value || Array.isArray(value) || value.kind !== "param") return;
      if (value.text !== ":ws" && !(value.text === "?" && mode === "named-or-positional")) return;
      const after = items[i + 3];
      if (after !== undefined && !punct(after, ";") && !(word(after) && PRED_END.has(after.up))) return;
      clause.preds.push({ q: qualifier ? lower(qualifier) : null, clause, positional: value.text === "?" });
    };

    /** C8 terms as a whole term after WHERE, ON or a conjunction AND: `[q.]run_id IN (SELECT id FROM <parent> WHERE …)`
     * with no compound in a WHERE, or `<p>.id = <q>.run_id` in an ON. */
    const runTerm = (i: number) => {
      const qualifier = punct(items[i - 1], ".") ? items[i - 2] : undefined;
      if (qualifier !== undefined && !word(qualifier)) return;
      let start = qualifier ? i - 2 : i;
      let end = i + 1;
      let parent: string | undefined;
      const runs = items[i + 2];
      if (clause.kind === "where" && word(items[i + 1], "IN") && Array.isArray(runs)) {
        const [select, id, from, table, where] = runs;
        if (word(select, "SELECT") && word(id, "ID") && word(from, "FROM") && word(table) && word(where, "WHERE") && !runs.some((item) => word(item) && COMPOUND.has(item.up))) {
          parent = lower(table);
        }
        end = i + 3;
      } else if (clause.kind === "on" && punct(items[start - 1], "=") && word(items[start - 2], "ID") && punct(items[start - 3], ".") && word(items[start - 4])) {
        parent = lower(items[start - 4] as Token);
        start -= 4;
      }
      const before = items[start - 1];
      if (parent === undefined || !word(before) || !(before.up === "WHERE" || before.up === "ON" || (before.up === "AND" && conjunctions.has(start - 1)))) return;
      const after = items[end];
      if (after !== undefined && !punct(after, ";") && !(word(after) && PRED_END.has(after.up))) return;
      clause.runs.push({ child: qualifier ? lower(qualifier) : null, parent });
    };

    items.forEach((item, i) => {
      // C13: an assignment starts the SET clause and follows each of its top-level commas; `(a, b) = (…)` assigns each name.
      if (clause.kind === "set" && (word(items[i - 1], "SET") || punct(items[i - 1], ","))) {
        for (const column of Array.isArray(item) ? split(item).map(([only]) => only) : [item]) if (word(column)) assigned.push({ column: lower(column), upsert });
      }
      if (Array.isArray(item)) {
        group(item);
        return;
      }
      if (joining && punct(item, ",")) fail("Join tables with JOIN in scoped SQL.");
      if (item.kind !== "word") return;
      const up = item.up;
      if (up === "CASE") cases++;
      else if (up === "END" && cases > 0) cases--;
      if (cases > 0) return;
      if (up === "BETWEEN") between++;
      else if (up === "AND") {
        if (between > 0) between--;
        else conjunctions.add(i);
      } else if (up === "OR") {
        if (clause.kind === "where" || clause.kind === "on" || clause.kind === "upsert") clause.or = true;
      } else if (COMPOUND.has(up)) {
        segment++;
        begin("other");
      } else if (up === "FROM") {
        if (word(items[i - 1], "DISTINCT") && (word(items[i - 2], "IS") || word(items[i - 2], "NOT"))) return;
        begin("other");
        joining = true;
        source(i + 1, "from");
      } else if (up === "JOIN") {
        begin("other");
        joining = true;
        // RIGHT and FULL keep every row of the joined table: their ON filters nothing there, so it needs its own in WHERE.
        const kept = (at: number) => word(items[at], "RIGHT") || word(items[at], "FULL");
        const joined = source(i + 1, "join");
        if (joined) joined.inner = !OUTER.some((kind) => word(items[i - 1], kind));
        lastJoin = kept(i - 1) || (word(items[i - 1], "OUTER") && kept(i - 2)) ? undefined : joined;
      } else if (up === "USING") {
        begin("other");
        joining = true;
      } else if (up === "ON") {
        if (!word(items[i + 1], "CONFLICT")) {
          begin("on", lastJoin);
          joining = true;
        } else {
          upsert = false;
          const target = items[i + 2];
          conflictTarget = Array.isArray(target) ? target : undefined;
          begin("conflict");
        }
      } else if (up === "WHERE") {
        if (!upsert) begin(clause.kind === "conflict" ? "conflict" : "where");
        else {
          begin("upsert");
          upserts.at(-1)!.clause = clause;
        }
      } else if (up === "DO" && word(items[i + 1], "UPDATE")) {
        upsert = true;
        upserts.push({ target: conflictTarget });
        skipUpdate = i + 1;
        begin("other");
      } else if (up === "UPDATE" && i !== skipUpdate) {
        begin("other");
        const or = word(items[i + 1], "OR");
        target(or ? i + 3 : i + 1, "update", or && word(items[i + 2], "REPLACE"));
      } else if (up === "INTO") {
        begin("other");
        target(i + 1, "into", word(items[i - 1], "REPLACE"));
      } else if (up === "RETURNING") {
        upsert = false;
        begin("other");
      } else if (up === "SET") begin("set");
      else if (CLAUSES.has(up) || windowClause(items, i)) begin("other");
      else if (lower(item) === "workspace_id") predicate(i);
      else if (lower(item) === "run_id") runTerm(i);
    });

    for (const ref of refs) if (ref.replace && ref.cls !== "platform") fail(`REPLACE on ${ref.table} is not allowed in scoped SQL.`);
    // C13: a SET never writes a tenant row's workspace_id or a child row's run_id, which would move the row out of reach.
    for (const { column, upsert: up } of assigned) {
      const ref = refs.find((r) => r.kind === (up ? "into" : "update"));
      if (!ref || column !== (ref.cls === "tenant" ? "workspace_id" : typeof ref.cls === "object" ? "run_id" : undefined)) continue;
      fail(`${ref.table}.${column} cannot be changed in scoped SQL: it would move the row to another ${column === "run_id" ? "run" : "organisation"}.`);
    }
    const tenant = refs.filter((ref) => ref.cls === "tenant");
    const into = tenant.find((ref) => ref.kind === "into");
    const owner = (c: Clause, p: Pred) => (c.kind === "on" ? c.join : c.kind === "upsert" ? into : tenant.find((r) => p.q === null || r.q === p.q))?.table ?? p.q ?? "";

    // C7: no OR beside a filter in its WHERE or ON clause.
    for (const c of clauses) if (c.or && c.preds.length > 0) fail(`OR beside the workspace filter on ${owner(c, c.preds[0])}: put the alternatives in parentheses.`);

    // C6: each tenant reference has its own filter in its own compound arm; an ON filter counts for the table it joins.
    for (const ref of tenant) {
      if (ref.kind === "into") continue;
      const peers = new Set(tenant.filter((r) => r.kind !== "into" && r.segment === ref.segment).map((r) => r.q));
      const found = clauses.some((c) => c.segment === ref.segment && (c.kind === "where" || (c.kind === "on" && c.join === ref))
        && c.preds.some((p) => p.q === ref.q || (p.q === null && peers.size === 1)));
      if (!found) unscoped(ref.table, ref.q);
    }

    /** Hands `each` the value every VALUES row and SELECT arm of the INSERT into `ref` gives `column`, with the table a SELECT
     * arm reads FROM; false when the column is not listed or there is no row. */
    const inserted = (ref: Ref, column: string, each: (part: Item[] | undefined, from: Item | undefined) => void) => {
      const cols = ref.cols === undefined ? undefined : items[ref.cols];
      const index = Array.isArray(cols) ? split(cols).findIndex(([only, more]) => more === undefined && word(only) && lower(only) === column) : -1;
      if (index < 0) return false;
      let arms = 0;
      for (let k = ref.cols! + 1; k < items.length && !(word(items[k], "ON") && word(items[k + 1], "CONFLICT")) && !word(items[k], "RETURNING"); k++) {
        if (word(items[k], "VALUES")) {
          for (let row = items[k + 1]; Array.isArray(row); row = items[k + 1]) {
            each(split(row)[index], undefined);
            arms++;
            k += punct(items[k + 2], ",") ? 2 : 1;
          }
        } else if (word(items[k], "SELECT")) {
          const list: Item[] = [];
          for (let next = items[k + 1]; next !== undefined && !(word(next) && SELECT_END.has(next.up)); next = items[k + 1]) {
            list.push(next);
            k++;
          }
          if (word(list[0], "DISTINCT") || word(list[0], "ALL")) list.shift();
          each(split(list)[index], word(items[k + 1], "FROM") ? items[k + 2] : undefined);
          arms++;
        }
      }
      return arms > 0;
    };

    // C9: an INSERT lists workspace_id and gives it `:ws` (or `?`) in every row and every SELECT arm.
    if (into) {
      if (!inserted(into, "workspace_id", (part) => value(part, into.table))) withoutWorkspace(into.table);
      // C12: each DO UPDATE ends with WHERE <table>.workspace_id = :ws.
      for (const { clause: where } of upserts) {
        if (!where?.preds.some((p) => p.q === into.q || p.q === into.table)) fail(`Upsert on ${into.table} must end with WHERE ${into.table}.workspace_id = :ws.`);
      }
    }

    for (const c of clauses) for (const p of c.preds) if (p.positional) {
      positional++;
      on ??= owner(c, p);
    }

    // C8: a child row only through its own run, with no OR beside the term, and C6 has checked the run: its WHERE holds
    // `run_id IN (SELECT id FROM <parent> WHERE …)`, it is inner-joined ON `<parent>.id = <child>.run_id`, or it is
    // inserted from `SELECT id, … FROM <parent>`.
    for (const ref of refs) {
      if (typeof ref.cls !== "object") continue;
      const parent = ref.cls.childOf;
      if (ref.kind === "into") {
        const own = (part: Item[] | undefined, from: Item | undefined) => {
          if (!(part?.length === 1 && word(part[0], "ID") && word(from) && lower(from) === parent)) unreached(ref.table, parent);
        };
        if (!inserted(ref, "run_id", own)) unreached(ref.table, parent);
        // C12 for a child: a conflict on any other key (a file-wide seq) would update another organisation's row.
        if (upserts.some(({ target }) => !target?.some((item) => word(item) && lower(item) === "run_id"))) {
          fail(`Upsert on ${ref.table} must name run_id in its conflict target.`);
        }
        continue;
      }
      const alone = refs.filter((r) => r.kind !== "into" && r.segment === ref.segment).length === 1;
      const through = clauses.some((c) => !c.or && c.segment === ref.segment && c.runs.some(({ child, parent: p }) => (c.kind === "where"
        ? p === parent && (child === ref.q || (child === null && alone))
        : child === ref.q && !!c.join?.inner && refs.some((r) => r.table === parent && r.q === p && r.segment === ref.segment && (c.join === ref || c.join === r)))));
      if (!through) unreached(ref.table, parent);
    }
  };

  group(root);
  return { positional, on };
}

function analyse(sql: string, tables: Readonly<Record<string, TableClass>>, mode: ScopedMode): Analysis {
  const tokens = tokenize(sql);
  const end = tokens.findIndex((token) => token.text === ";");
  if (end >= 0 && end < tokens.length - 1) fail("One statement at a time in scoped SQL.");
  if (word(tokens[0]) && PASS.has(tokens[0].up)) return { named: false, positional: 0 };
  const { positional, on } = check(nest(tokens), tables, mode);
  return { named: tokens.some((token) => token.kind === "param" && token.text === ":ws"), positional, on };
}

const CACHE_MAX = 4_096;
const cache = new WeakMap<object, Map<string, Analysis>>();

function analysed(sql: string, tables: Readonly<Record<string, TableClass>>, mode: ScopedMode): Analysis {
  let byText = cache.get(tables);
  if (!byText) cache.set(tables, (byText = new Map()));
  const key = `${mode}\n${sql}`;
  let found = byText.get(key);
  if (!found) {
    found = analyse(sql, tables, mode);
    if (byText.size >= CACHE_MAX) byText.clear();
    byText.set(key, found);
  }
  return found;
}

/** Pure, cached by SQL text. Throws UnscopedQueryError. `named`: the SQL holds `:ws`; `positional`: how many `?` stand for
 * the workspace id. */
export function checkScoped(sql: string, tables: Readonly<Record<string, TableClass>>, mode: ScopedMode): { named: boolean; positional: number } {
  const { named, positional } = analysed(sql, tables, mode);
  return { named, positional };
}

const isNamed = (value: unknown): value is Record<string, SQLInputValue> => typeof value === "object" && value !== null && !ArrayBuffer.isView(value);

/** Checks `sql` and returns what to bind: `{ ...named, ws }` when it holds `:ws` (the caller's `ws` is overwritten), else the
 * caller's own arguments. C11: each `?` standing for the workspace needs the workspace id among the positional params. */
export function scopedArgs(sql: string, workspaceId: string, tables: Readonly<Record<string, TableClass>>, mode: ScopedMode, params: Params):
  { named?: Record<string, SQLInputValue>; positional: SQLInputValue[] } {
  const found = analysed(sql, tables, mode);
  const given = isNamed(params[0]) ? params[0] : undefined;
  const positional = (given ? params.slice(1) : params) as SQLInputValue[];
  if (positional.filter((value) => value === workspaceId).length < found.positional) {
    fail(`Unscoped query on ${found.on}: the workspace id is not among the parameters.`);
  }
  if (found.named) return { named: { ...given, ws: workspaceId }, positional };
  return given ? { named: given, positional } : { positional };
}

/** The only way a store reaches its tables: every statement is checked before it is prepared. */
export function scopedDb(db: DatabaseSync, workspaceId: string, tables: Readonly<Record<string, TableClass>>): ScopedDb {
  const prepared = (sql: string, params: Params): [StatementSync, Record<string, SQLInputValue> | undefined, SQLInputValue[]] => {
    const { named, positional } = scopedArgs(sql, workspaceId, tables, "named", params);
    return [db.prepare(sql), named, positional];
  };
  return {
    workspaceId,
    get: <T>(sql: string, ...params: Params) => {
      const [statement, named, positional] = prepared(sql, params);
      return (named ? statement.get(named, ...positional) : statement.get(...positional)) as T | undefined;
    },
    all: <T>(sql: string, ...params: Params) => {
      const [statement, named, positional] = prepared(sql, params);
      return (named ? statement.all(named, ...positional) : statement.all(...positional)) as T[];
    },
    run: (sql: string, ...params: Params) => {
      const [statement, named, positional] = prepared(sql, params);
      return named ? statement.run(named, ...positional) : statement.run(...positional);
    },
  };
}
