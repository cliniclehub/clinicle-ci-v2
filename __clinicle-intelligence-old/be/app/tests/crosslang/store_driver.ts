// Runs the Node server's own messages.db code over the writes and queries test_store_parity.py sends on stdin, in the
// throwaway data folder it names. It records every writing statement the code ran (SQL and bound values), so the test
// can run the same ones on Python's SQLite, and every search statement with the rows Node's SQLite gave.
//   build  make the writes through message-db.ts, then ask the queries
//   query  ask the queries of a messages.db already in the folder
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

import { DATA_DIR } from "../../../ai/server/config.ts";
import { createConversationPeople } from "../../../ai/server/conversation-people.ts";
import * as mdb from "../../../ai/server/message-db.ts";
import { searchMessagesInDatabase, type SearchScope } from "../../../ai/server/message-search-query.ts";
import type { Message } from "../../../ai/server/store.ts";

type Op = Record<string, any>;
interface Request { mode: "build" | "query"; ops: Op[]; queries: Op[] }
interface Statement { how: "exec" | "run"; sql: string; params: unknown[] }
interface Read { sql: string; params: unknown[]; rows: unknown[] }

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const writes: Statement[] = [];
const reads: Read[] = [];
let asking = false;

const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql: string) {
  exec.call(this, sql);
  writes.push({ how: "exec", sql, params: [] });
};
const run = StatementSync.prototype.run as (this: StatementSync, ...params: never[]) => ReturnType<StatementSync["run"]>;
StatementSync.prototype.run = function (this: StatementSync, ...params: never[]) {
  const result = run.apply(this, params);
  writes.push({ how: "run", sql: this.sourceSQL, params });
  return result;
} as StatementSync["run"];
const all = StatementSync.prototype.all as (this: StatementSync, ...params: never[]) => ReturnType<StatementSync["all"]>;
StatementSync.prototype.all = function (this: StatementSync, ...params: never[]) {
  const rows = all.apply(this, params);
  if (asking) reads.push({ sql: this.sourceSQL, params, rows });
  return rows;
} as StatementSync["all"];

function apply(op: Op): void {
  switch (op.op) {
    case "append": return mdb.appendMessage(op.thread, op.message as Message);
    case "update": return mdb.updateMessage(op.thread, op.message as Message);
    case "relink": return mdb.importThread(op.thread, [], op.leaf, op.rows);
    case "notify": return mdb.insertNotificationLog({ id: op.id, at: op.at, kind: "done" as never, botId: "b-1", botName: "B", threadId: op.thread, title: "T", body: op.body, read: false });
    case "read": return mdb.markNotificationLogRead(op.ids, op.reader ?? undefined);
    case "forgetReader": return mdb.forgetNotificationReader(op.reader);
    case "memory": return mdb.indexMemoryFile(op.bot, op.path, op.text, { mtimeMs: op.mtimeMs, bytes: op.bytes });
    case "forgetMemory": return mdb.removeMemoryFile(op.bot, op.path);
    case "deleteThreads": return mdb.deleteThreads(op.threads);
    case "person": return createConversationPeople({ sql: mdb.prepared, now: () => 0 }).set(op.thread, op.person);
    default: throw new Error(`no such operation: ${op.op}`);
  }
}

function ask(query: Op, readOnly: DatabaseSync): unknown {
  if (query.fn === "search") {
    // The scoped scan runs in the worker, on a read-only connection of its own; the plain one on the server's.
    return query.scope
      ? searchMessagesInDatabase(readOnly, query.q, query.limit, undefined, query.scope as SearchScope)
      : mdb.searchMessages(query.q, query.limit, query.thread ?? undefined);
  }
  if (query.fn === "recall") return mdb.recallMessages(query.q, query.threads, query.limit, query.range ?? undefined, query.mode);
  return mdb.recallMemory(query.q, query.bot, query.limit, query.mode);
}

mdb.prepared("SELECT 1").get();
if (request.mode === "build") for (const op of request.ops) apply(op);
const written = writes.length;

const readOnly = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
asking = true;
const answers = request.queries.map((query) => {
  const from = reads.length;
  const outcome = (() => {
    try {
      return { hits: ask(query, readOnly) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  })();
  return { ...outcome, reads: reads.slice(from) };
});
asking = false;

const dump = (sql: string) => readOnly.prepare(sql).all();
const tables = {
  schema: dump("SELECT type, name, sql FROM sqlite_master ORDER BY type, name"),
  // Text as its bytes, so a replaced or cut character cannot pass as equal.
  messages: dump("SELECT rowid AS r, thread_id, id, at, typeof(at) AS atType, role, kind, hex(text) AS text, hex(json) AS json, hex(search_text) AS searchText FROM messages ORDER BY rowid"),
  leaves: dump("SELECT rowid AS r, thread_id, hex(active_leaf_id) AS leaf FROM thread_state ORDER BY rowid"),
  notifications: dump("SELECT rowid AS r, id, at, hex(body) AS body, read, hex(read_by) AS readBy FROM notification_log ORDER BY rowid"),
  memory: dump("SELECT rowid AS r, bot_id, path, hex(text) AS text, mtime_ms, typeof(mtime_ms) AS mtimeType, bytes, hex(search_text) AS searchText FROM memory_files ORDER BY rowid"),
  people: dump("SELECT rowid AS r, thread_id, person, role, at FROM conversation_people ORDER BY rowid"),
};
readOnly.close();
mdb.closeMessageDb();
process.stdout.write(JSON.stringify({
  sqlite: process.versions.sqlite,
  writes: writes.slice(0, written),
  answers,
  tables,
}));
