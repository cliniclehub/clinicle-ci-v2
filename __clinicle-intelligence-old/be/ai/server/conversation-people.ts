// Who each conversation on this server is for, in messages.db next to the messages it protects: the person who started
// it (recorded once, never overwritten) and, once it is shared, the colleagues it is shared with. Nothing is evicted, and
// a conversation with no starter row is nobody's (fail closed). On a shared clinic server a starter that can't be saved
// fails the conversation's create; elsewhere it is logged, as thread-starters.json's was. Team Cloud and My Cloud keep
// thread-starters.json (thread-starters.ts); this store imports that file once (`privacy_meta.starters_imported`) and
// leaves it as it is, so an earlier build still reads it.
import { readFileSync } from "node:fs";
import type { StatementSync } from "node:sqlite";

import { memberAudience, type Audience } from "./audience.ts";
import { shareKey } from "./host/conversation-shares.ts";

export const MAX_SHARE_PEOPLE = 20;
const KEY = /^p_[\w-]{22}$/;
const THREAD = /^[\w-]{1,128}$/;
const STARTERS_IMPORTED = "starters_imported";

/** Created with the other tables of messages.db (message-db.ts), and by `openmausbot people claim-conversations`. */
export const CONVERSATION_PEOPLE_TABLES = `
  CREATE TABLE IF NOT EXISTS conversation_people (
    thread_id  TEXT    NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 128),
    person     TEXT    NOT NULL CHECK (person GLOB 'p_*' AND length(person) = 24),
    role       TEXT    NOT NULL CHECK (role IN ('starter', 'reader')),
    at         INTEGER NOT NULL,
    shared_at  INTEGER,
    added_by   TEXT,
    PRIMARY KEY (thread_id, person),
    CHECK (role = 'starter' OR shared_at IS NULL),
    CHECK (role = 'reader' OR added_by IS NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS conversation_people_starter ON conversation_people(thread_id) WHERE role = 'starter';
  CREATE INDEX IF NOT EXISTS conversation_people_person ON conversation_people(person, role, at);
  CREATE TABLE IF NOT EXISTS privacy_meta (
    key TEXT PRIMARY KEY CHECK (key IN ('starters_imported')),
    at  INTEGER NOT NULL
  );
`;

/** What the server asks of whichever starter store it runs with (this one, or thread-starters.json on a Cloud). */
export interface StarterStore {
  get(threadId: string): string | undefined;
  /** Record once; a thread keeps the person it was first opened for. A bad key or thread id is ignored. */
  set(threadId: string, person: string | undefined): void;
  /** The person's own conversations, newest first. */
  threadsOf(person: string, limit: number): string[];
  people(): Set<string>;
  reassign(move: (person: string) => boolean, to: string): string[];
  handTo(threadId: string, person: string): void;
}

export interface ConversationPeople extends StarterStore {
  /** The starter and then its readers, once the conversation has been shared; null while it never has been. */
  readers(threadId: string): readonly string[] | null;
  sharedWith(threadId: string): string[];
  /** A conversation once shared keeps an audience of its own for good, even with no reader left. */
  audienceOf(threadId: string): Audience | null;
  isShareKey(key: string): boolean;
  mayAnswer(threadId: string, person: string): boolean;
  /** Started for this person: by them, or as work a shared conversation they are in handed on (never as its reader). */
  startedFor(threadId: string, person: string): boolean;
  /** The starter's act alone: replaces the readers with `people` (at most MAX_SHARE_PEOPLE, never the starter). */
  share(threadId: string, by: string, people: readonly string[], at?: number): { first: boolean; added: string[]; removed: string[] };
  /** A conversation as `viewer` is sent it: once shared, the starter's copy names its readers, a reader's its starter. */
  forViewer<T extends { threadId: string }>(task: T, viewer: string, nameOf: (key: string) => string | undefined): T;
  forget(threadIds: readonly string[]): void;
  /** thread-starters.json's starters, once (the marker), in the file's order; the file is left as it is. */
  importLegacy(file: string): number;
  /** True once thread-starters.json has been imported (the marker is set). */
  imported(): boolean;
  /** Every starter, oldest first: what a Cloud home started on a folder that ran as this server takes into its file. */
  starters(): Array<[threadId: string, person: string]>;
}

export function createConversationPeople(options: {
  sql: (text: string) => StatementSync;
  /** True where a starter that can't be saved must fail the conversation (a shared clinic server); else it is logged. */
  failClosed?: () => boolean;
  now?: () => number;
}): ConversationPeople {
  const { sql } = options;
  const failClosed = options.failClosed ?? (() => true);
  const now = options.now ?? Date.now;
  let shareKeys: Map<string, string> | null = null;

  const transaction = <T>(fn: () => T): T => {
    sql("BEGIN IMMEDIATE").run();
    try {
      const result = fn();
      sql("COMMIT").run();
      return result;
    } catch (error) {
      sql("ROLLBACK").run();
      throw error;
    }
  };
  const imported = () => sql("SELECT 1 FROM privacy_meta WHERE key = ?").get(STARTERS_IMPORTED) !== undefined;
  const starterRow = (threadId: string) =>
    sql("SELECT person, shared_at FROM conversation_people WHERE thread_id = ? AND role = 'starter'").get(threadId) as { person: string; shared_at: number | null } | undefined;
  const readerKeys = (threadId: string) =>
    (sql("SELECT person FROM conversation_people WHERE thread_id = ? AND role = 'reader' ORDER BY at, rowid").all(threadId) as Array<{ person: string }>).map((row) => row.person);
  const insertStarter = (threadId: string, person: string, at: number) =>
    Number(sql("INSERT OR IGNORE INTO conversation_people (thread_id, person, role, at) VALUES (?, ?, 'starter', ?)").run(threadId, person, at).changes);
  const sharedByKey = () => shareKeys ??= new Map((sql("SELECT thread_id FROM conversation_people WHERE role = 'starter' AND shared_at IS NOT NULL").all() as Array<{ thread_id: string }>)
    .map((row) => [shareKey(row.thread_id), row.thread_id]));
  /** Work a shared conversation handed on is started for its share key, which no session holds (cloud-team-host privateTo):
   * its people are that conversation's people, as they are now. */
  const handedFrom = (threadId: string): string | undefined => {
    const starter = starterRow(threadId);
    return starter && starter.shared_at === null ? sharedByKey().get(starter.person) : undefined;
  };
  const sharedReaders = (threadId: string | undefined): string[] | null => {
    const starter = threadId === undefined ? undefined : starterRow(threadId);
    return starter && starter.shared_at !== null ? [starter.person, ...readerKeys(threadId!)] : null;
  };
  const isIn = (threadId: string, person: string) => sql("SELECT 1 FROM conversation_people WHERE thread_id = ? AND person = ?").get(threadId, person) !== undefined;
  const moveStarter = (threadId: string, from: string, to: string) => {
    sql("DELETE FROM conversation_people WHERE thread_id = ? AND person = ? AND role = 'reader'").run(threadId, to);
    sql("UPDATE conversation_people SET person = ? WHERE thread_id = ? AND person = ? AND role = 'starter'").run(to, threadId, from);
  };

  return {
    get(threadId) {
      return starterRow(threadId)?.person;
    },

    set(threadId, person) {
      if (!person || !KEY.test(person) || !THREAD.test(threadId)) return;
      try {
        insertStarter(threadId, person, now());
      } catch (error) {
        if (failClosed()) throw error;
        console.warn(`conversation people: could not record who started ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    threadsOf(person, limit) {
      return (sql("SELECT thread_id FROM conversation_people WHERE person = ? AND role = 'starter' ORDER BY at DESC, rowid DESC LIMIT ?")
        .all(person, limit) as Array<{ thread_id: string }>).map((row) => row.thread_id);
    },

    starters() {
      return (sql("SELECT thread_id, person FROM conversation_people WHERE role = 'starter' ORDER BY at, rowid").all() as Array<{ thread_id: string; person: string }>)
        .map((row) => [row.thread_id, row.person]);
    },

    people() {
      return new Set((sql("SELECT DISTINCT person FROM conversation_people WHERE role = 'starter'").all() as Array<{ person: string }>).map((row) => row.person));
    },

    reassign(move, to) {
      if (!KEY.test(to)) return [];
      return transaction(() => {
        const moved: string[] = [];
        for (const row of sql("SELECT thread_id, person FROM conversation_people WHERE role = 'starter'").all() as Array<{ thread_id: string; person: string }>) {
          if (row.person === to || !move(row.person)) continue;
          moveStarter(row.thread_id, row.person, to);
          moved.push(row.thread_id);
        }
        return moved;
      });
    },

    handTo(threadId, person) {
      const starter = starterRow(threadId)?.person;
      if (!KEY.test(person) || starter === undefined || starter === person) return;
      transaction(() => moveStarter(threadId, starter, person));
    },

    readers(threadId) {
      return sharedReaders(threadId) ?? sharedReaders(handedFrom(threadId));
    },

    sharedWith(threadId) {
      return readerKeys(threadId);
    },

    audienceOf(threadId) {
      return starterRow(threadId)?.shared_at != null ? memberAudience(shareKey(threadId)) : null;
    },

    isShareKey(key) {
      return sharedByKey().has(key);
    },

    mayAnswer(threadId, person) {
      if (isIn(threadId, person)) return true;
      const from = handedFrom(threadId);
      return from !== undefined && isIn(from, person);
    },

    startedFor(threadId, person) {
      if (starterRow(threadId)?.person === person) return true;
      const from = handedFrom(threadId);
      return from !== undefined && isIn(from, person);
    },

    share(threadId, by, people, at = now()) {
      const wanted = [...new Set(people)];
      if (wanted.length > MAX_SHARE_PEOPLE) throw new Error(`a conversation is shared with at most ${MAX_SHARE_PEOPLE} people`);
      if (wanted.some((person) => !KEY.test(person))) throw new Error("a conversation is shared only with people");
      const result = transaction(() => {
        const starter = starterRow(threadId);
        if (!starter || starter.person !== by) throw new Error("only the person who started a conversation shares it");
        if (wanted.includes(starter.person)) throw new Error("the person who started a conversation is already in it");
        const before = readerKeys(threadId);
        const first = starter.shared_at === null;
        if (first) sql("UPDATE conversation_people SET shared_at = ? WHERE thread_id = ? AND role = 'starter'").run(at, threadId);
        const removed = before.filter((person) => !wanted.includes(person));
        const added = wanted.filter((person) => !before.includes(person));
        for (const person of removed) sql("DELETE FROM conversation_people WHERE thread_id = ? AND person = ? AND role = 'reader'").run(threadId, person);
        for (const person of added) sql("INSERT INTO conversation_people (thread_id, person, role, at, added_by) VALUES (?, ?, 'reader', ?, ?)").run(threadId, person, at, by);
        return { first, added, removed };
      });
      shareKeys?.set(shareKey(threadId), threadId);
      return result;
    },

    forViewer(task, viewer, nameOf) {
      const starter = starterRow(task.threadId);
      if (!starter || starter.shared_at === null) return task;
      if (starter.person !== viewer) return { ...task, shared: true, sharedWith: { name: nameOf(starter.person) ?? "" } };
      const names = readerKeys(task.threadId).map((person) => nameOf(person) ?? "").filter(Boolean);
      return { ...task, shared: true, sharedWith: { name: names.join(", "), byYou: true } };
    },

    forget(threadIds) {
      if (!threadIds.length) return;
      transaction(() => {
        for (const threadId of threadIds) sql("DELETE FROM conversation_people WHERE thread_id = ?").run(threadId);
      });
      for (const threadId of threadIds) shareKeys?.delete(shareKey(threadId));
    },

    imported,

    importLegacy(file) {
      if (imported()) return 0;
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        console.warn(`conversation people: could not read ${file}, so its conversations stay with nobody until it can be read: ${error instanceof Error ? error.message : String(error)}`);
        return 0;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        console.warn(`conversation people: ${file} is not a list of starters, so its conversations stay with nobody until it is`);
        return 0;
      }
      return transaction(() => {
        let imported = 0;
        Object.entries(raw).forEach(([threadId, person], order) => {
          if (THREAD.test(threadId) && typeof person === "string" && KEY.test(person)) imported += insertStarter(threadId, person, order);
        });
        sql("INSERT INTO privacy_meta (key, at) VALUES (?, ?)").run(STARTERS_IMPORTED, now());
        return imported;
      });
    },
  };
}

/** False when a shared clinic server's store could not save who started `threadId` (it throws there; elsewhere it logs):
 * the conversation would be nobody's, so its create deletes it and answers serverError.conversation.notRecorded. */
export function recordStarter(starters: Pick<StarterStore, "set">, threadId: string, person: string | undefined): boolean {
  try {
    starters.set(threadId, person);
    return true;
  } catch (error) {
    console.warn(`conversations: could not record who started ${threadId}, so it was not kept: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** K1, K43: what the server does once, the first time it becomes a shared clinic server, when every conversation becomes
 * only its starter's and readers'. Starters a start could not import come in now; the counts are logged; every viewer is
 * worked out again and every event stream closes, once, so each reconnects as its person. */
export function privateConversationsOn(deps: {
  importLegacy(): number;
  conversations(): Iterable<string>;
  starter(threadId: string): string | undefined;
  forgetVisibility(): void;
  audienceChanged(): void;
  streams(): Iterable<{ close(): void }>;
  log?(line: string): void;
}): void {
  deps.importLegacy();
  let known = 0;
  let hidden = 0;
  for (const threadId of new Set(deps.conversations())) {
    if (deps.starter(threadId) === undefined) hidden += 1;
    else known += 1;
  }
  (deps.log ?? console.log)(`private conversations: on — ${known} conversation(s) have a recorded starter; ${hidden} have none and are now visible to nobody`);
  deps.forgetVisibility();
  deps.audienceChanged();
  for (const stream of deps.streams()) stream.close();
}
