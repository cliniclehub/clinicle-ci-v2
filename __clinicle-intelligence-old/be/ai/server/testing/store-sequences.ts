// Slice 9a: seeded sequences of writes through the Store and messages.db, with a fake clock and fake ids, and what the
// files hold after each step. store-golden.test.ts pins them; a later store owner is run over the same sequences.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";

import { OwnedFile } from "../atomic.ts";
import { runCommand } from "../commands.ts";
import { DATA_DIR } from "../config.ts";
import { createConversationPeople } from "../conversation-people.ts";
import * as mdb from "../message-db.ts";
import { batchSaves } from "../save-batch.ts";
import { Store, type Message } from "../store.ts";

export const BASE_TIME = Date.UTC(2026, 0, 5, 9, 0, 0);

/** Words in the scripts the search index treats differently. All made up. */
export const WORDS = [
  "ward", "round", "notes", "Zoë", "café", "naïve", "İstanbul", "STRASSE", "straße", "مريض", "الجُرعَة", "موعد",
  "薬の量を確認", "病房查房记录", "ｶﾀｶﾅ", "한국어", "\"quoted\"", "a_b%c\\d", "🚑", "line\nbreak", "\u2028sep",
];
const PEOPLE = ["a", "b", "c"].map((name) => `p_${name.repeat(22)}`);

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A fresh data folder, with the clock, the ids and Math.random all following `seed`. */
export function resetWorld(seed: number) {
  mdb.closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(BASE_TIME);
  let ids = 0;
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}`,
  );
  vi.spyOn(Math, "random").mockImplementation(mulberry32(seed ^ 0x5bd1e995));
}

export const openStore = () =>
  new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }), (selection) => selection, () => "claude", "en");

export const registry = (): { bots: string; groups: string } => {
  const read = (name: string) => (existsSync(join(DATA_DIR, name)) ? readFileSync(join(DATA_DIR, name), "utf8") : "");
  return { bots: read("bots.json"), groups: read("groups.json") };
};

const FTS_SHADOW = /^(messages|memory)_fts(_|$)/;

/** Every schema statement, every row of every table with its rowid, and each search index's tokens by position. The
 * index's own storage blobs are left out: they depend on how SQLite merged them, not on what they hold. */
export function dumpDatabase(): { schema: string[]; tables: Record<string, unknown[]>; terms: Record<string, unknown[]> } {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    const master = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as Array<{ type: string; name: string; sql: string | null }>;
    const tables: Record<string, unknown[]> = {};
    for (const { type, name } of master) {
      if (type !== "table" || FTS_SHADOW.test(name) || name.startsWith("sqlite_")) continue;
      tables[name] = db.prepare(`SELECT rowid AS _rowid, * FROM ${name} ORDER BY rowid`).all();
    }
    const terms: Record<string, unknown[]> = {};
    for (const index of ["messages_fts", "memory_fts"]) {
      db.exec(`CREATE VIRTUAL TABLE temp.${index}_vocab USING fts5vocab(main, ${index}, 'instance')`);
      terms[index] = db.prepare(`SELECT term, doc, "offset" FROM temp.${index}_vocab ORDER BY term, doc, "offset"`).all();
    }
    return { schema: master.map((row) => `${row.type} ${row.name}: ${row.sql ?? ""}`), tables, terms };
  } finally {
    db.close();
  }
}

/** Throws unless each search index agrees with the rows it indexes. */
export function checkSearchIndexes(): void {
  for (const index of ["messages_fts", "memory_fts"]) mdb.prepared(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`).run();
}

interface World {
  store: Store;
  random: () => number;
  step: number;
}

const pick = <T>(random: () => number, list: readonly T[]): T | undefined => list[Math.floor(random() * list.length)];
const words = (random: () => number, count = 1 + Math.floor(random() * 5)): string =>
  Array.from({ length: count }, () => pick(random, WORDS)!).join(" ");

const botThreads = (store: Store) => store.bots.flatMap((bot) => (bot.tasks ?? []).map((task) => ({ bot, threadId: task.threadId })));
const allThreads = (store: Store) => [
  ...botThreads(store).map((entry) => entry.threadId),
  ...store.groups.flatMap((group) => (group.tasks ?? []).map((task) => task.threadId)),
];
const aMessage = (world: World) => {
  const threadId = pick(world.random, allThreads(world.store));
  if (!threadId) return undefined;
  const message = pick(world.random, world.store.messagesFor(threadId));
  return message ? { threadId, message } : undefined;
};

/** One operation each; one that finds nothing to act on does nothing. */
const OPERATIONS: Record<string, (world: World) => void> = {
  createBot: ({ store, random }) => {
    if (store.bots.length < 5) store.createBot({ name: `Bot ${words(random, 1)}`.slice(0, 60), description: words(random) }, { seedMessages: random() < 0.5 });
  },
  patchBot: ({ store, random }) => {
    const bot = pick(random, store.bots);
    if (bot) store.patchBot(bot.id, random() < 0.5 ? { unread: random() < 0.5, title: words(random) } : { pinnedMessageId: random() < 0.5 ? undefined : "m-pinned", description: words(random) });
  },
  deleteBot: ({ store, random }) => {
    const bot = pick(random, store.bots);
    if (bot) store.deleteBot(bot.id);
  },
  section: ({ store, random }) => {
    const ids = store.bots.filter(() => random() < 0.5).map((bot) => bot.id);
    if (ids.length) store.setBotsSection(ids, pick(random, ["", "Night shift", "قسم الأشعة"])!);
  },
  reorder: ({ store, random }) => {
    if (store.bots.length > 1) store.reorderBots([...store.bots].reverse().slice(0, 1 + Math.floor(random() * store.bots.length)).map((bot) => bot.id));
    if (store.groups.length > 1) store.reorderGroups([...store.groups].reverse().map((group) => group.id));
  },
  project: ({ store, random }) => {
    const bot = pick(random, store.bots);
    if (!bot) return;
    const project = pick(random, bot.projects ?? []);
    if (!project || random() < 0.5) store.createProject(bot.id, words(random, 2));
    else if (random() >= 0.5) store.deleteProject(bot.id, project.id);
    else store.patchProject(bot.id, project.id, { name: words(random, 2) });
  },
  activity: ({ store, random }) => {
    // Held in memory only: the next save must leave it out.
    const entry = pick(random, botThreads(store));
    if (entry) store.setTaskActivity(entry.bot.id, entry.threadId, pick(random, ["working", "idle", "waiting-on-you"] as const)!);
  },
  createTask: ({ store, random }) => {
    const bot = pick(random, store.bots);
    if (bot) store.createTask(bot.id, random() < 0.5 ? words(random, 3) : undefined, random() < 0.5);
  },
  patchTask: ({ store, random }) => {
    const entry = pick(random, botThreads(store));
    if (!entry) return;
    store.patchTask(entry.bot.id, entry.threadId, pick(random, [
      { title: words(random) }, { pinned: true }, { pinned: false }, { unread: true }, { unread: false }, { snoozedUntil: BASE_TIME + 1 }, { approvalMode: "ask" as const, autoApprove: false },
    ])!);
  },
  switchTask: ({ store, random }) => {
    const entry = pick(random, botThreads(store));
    if (entry) store.switchTask(entry.bot.id, entry.threadId);
  },
  askedAt: ({ store, random }) => {
    const entry = pick(random, botThreads(store));
    if (entry) store.setTaskAskedAt(entry.bot.id, entry.threadId, Date.now());
  },
  deleteTasks: ({ store, random }) => {
    const bot = pick(random, store.bots);
    if (bot) store.deleteTasks(bot.id, (bot.tasks ?? []).filter(() => random() < 0.4).map((task) => task.threadId));
  },
  forkTask: ({ store, random }) => {
    const found = aMessage({ store, random, step: 0 });
    const bot = found && store.botByThread(found.threadId);
    if (found && bot) store.forkTask(bot.id, found.threadId, found.message.id);
  },
  createGroup: ({ store, random }) => {
    if (store.bots.length > 1 && store.groups.length < 4) store.createGroup(words(random, 2), store.bots.slice(0, 2).map((bot) => bot.id), random() < 0.25);
  },
  patchGroup: ({ store, random }) => {
    const group = pick(random, store.groups);
    if (group) store.patchGroup(group.id, random() < 0.5 ? { bulletin: words(random), unread: random() < 0.5 } : { name: words(random, 2), busyBotId: random() < 0.5 ? group.memberIds[0] : null });
  },
  groupTask: ({ store, random }) => {
    const group = pick(random, store.groups.filter((candidate) => !candidate.dm));
    if (!group) return;
    const task = pick(random, group.tasks ?? [])!;
    const roll = random();
    if (roll < 0.35) store.createGroupTask(group.id, words(random, 2), random() < 0.5);
    else if (roll < 0.5) store.switchGroupTask(group.id, task.threadId);
    else if (roll < 0.7) store.patchGroupTask(group.id, task.threadId, { title: words(random), pinned: random() < 0.5 });
    else if (roll < 0.85) store.markGroupThreadUnread(group.id, task.threadId, random() < 0.5, "m-read");
    else store.deleteGroupTasks(group.id, [task.threadId]);
  },
  deleteGroup: ({ store, random }) => {
    const group = pick(random, store.groups);
    if (group) store.deleteGroup(group.id);
  },
  say: ({ store, random }) => {
    const threadId = pick(random, allThreads(store));
    if (!threadId) return;
    const roll = random();
    if (roll < 0.4) store.appendMessage(threadId, { role: "user", kind: "text", text: words(random), sendId: `send-${Math.floor(random() * 1e6)}` });
    // A made-up key in a line a bot wrote: stored as the redactor leaves it.
    else if (roll < 0.5) store.appendMessage(threadId, { role: "bot", kind: "text", text: `${words(random)} sk-ant-${"synthetic0".repeat(4)}` });
    else if (roll < 0.8) store.appendMessage(threadId, { role: "bot", kind: "text", text: words(random), turnId: `turn-${Math.floor(random() * 4)}` });
    else if (roll < 0.9) store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: "Read", ok: random() < 0.5 } } as Omit<Message, "id" | "at">);
    else for (let i = 0; i < 6; i++) store.appendMessage(threadId, { role: "bot", kind: "screen", png: "c3ludGhldGlj" } as Omit<Message, "id" | "at">);
  },
  revise: (world) => {
    const found = aMessage(world);
    if (!found) return;
    const { store, random } = world;
    const roll = random();
    if (roll < 0.35) store.patchMessage(found.threadId, found.message.id, { text: words(random) });
    else if (roll < 0.5) store.setReaction(found.threadId, found.message.id, "user", { emoji: "👍", at: Date.now() } as never);
    else if (roll < 0.65) store.branchMessage(found.threadId, found.message.id, words(random));
    else if (roll < 0.8) store.setActiveLeaf(found.threadId, found.message.id);
    else store.insertMessageAfter(found.threadId, found.message.id, { role: "bot", kind: "text", text: words(random) });
  },
  command: ({ store, random, step }) => {
    const threadId = pick(random, allThreads(store));
    if (!threadId) return;
    // The second run of a key returns the first result and writes nothing.
    const command = { kind: "digest.append", key: `turn-${step % 3}` };
    const first = store.appendMessage(threadId, { role: "bot", kind: "text", text: words(random) }, command);
    const again = store.appendMessage(threadId, { role: "bot", kind: "text", text: "never written" }, command);
    runCommand({ kind: "hook.ingest", key: first.id }, () => ({ at: Date.now(), again: again.id }));
  },
  followup: ({ store, random, step }) => {
    const threadId = pick(random, allThreads(store));
    const waiting = mdb.chatFollowups();
    if (threadId && (random() < 0.6 || !waiting.length)) {
      mdb.saveChatFollowup({ id: `f-${step}`, kind: pick(random, ["bot", "channel", "aside"] as const)!, ownerId: "owner-1", threadId, payload: { text: words(random), sendId: `send-${step}` } });
    } else if (waiting.length) {
      mdb.settleChatFollowups([waiting[0]!.id], pick(random, ["dispatching", "interrupted", "cancelled", null] as const)!);
    }
  },
  notify: ({ store, random, step }) => {
    const threadId = pick(random, allThreads(store)) ?? "t-none";
    const reader = pick(random, PEOPLE)!;
    const stored = mdb.recentNotificationLog().map((entry) => entry.id);
    const roll = random();
    if (roll < 0.5 || !stored.length) {
      mdb.insertNotificationLog({ id: `n-${step}`, at: Date.now() - Math.floor(random() * 3), kind: "done" as never, botId: "b", botName: words(random, 1), threadId, title: words(random, 2), body: words(random), read: false, ...(random() < 0.3 ? { forPerson: reader } : {}) });
    } else if (roll < 0.65) mdb.markNotificationLogRead(stored.slice(0, 2));
    else if (roll < 0.85) mdb.markNotificationLogRead(stored.slice(0, 3), reader);
    else mdb.forgetNotificationReader(reader);
  },
  people: ({ store, random }) => {
    const threadId = pick(random, allThreads(store));
    if (!threadId) return;
    const people = createConversationPeople({ sql: mdb.prepared });
    const roll = random();
    if (roll < 0.4) people.set(threadId, pick(random, PEOPLE));
    else if (roll < 0.65) {
      const starter = people.get(threadId);
      if (starter) people.share(threadId, starter, PEOPLE.filter((person) => person !== starter && random() < 0.6));
    } else if (roll < 0.75) people.handTo(threadId, pick(random, PEOPLE)!);
    else if (roll < 0.85) people.reassign((person) => person === PEOPLE[0], PEOPLE[1]!);
    else if (roll < 0.95) people.forget([threadId]);
    else {
      const file = join(DATA_DIR, "thread-starters.json");
      writeFileSync(file, JSON.stringify({ [threadId]: PEOPLE[2], "not a thread": PEOPLE[2] }));
      people.importLegacy(file);
    }
  },
  memory: ({ store, random }) => {
    const botId = pick(random, store.bots)?.id;
    if (!botId) return;
    const path = pick(random, ["MEMORY.md", "memory/topics/ward.md", "memory/log/2026-01-05.md"])!;
    if (random() < 0.8) mdb.indexMemoryFile(botId, path, words(random, 8), { mtimeMs: Date.now() + 0.5, bytes: 64 });
    else mdb.removeMemoryFile(botId, path);
  },
  batch: (world) => {
    batchSaves(() => {
      for (let i = 0; i < 3; i++) {
        OPERATIONS.askedAt!(world);
        OPERATIONS.createTask!(world);
        vi.setSystemTime(Date.now() + 1);
      }
    });
  },
  // The next registry write fails, as on a full disk: what the operation changed is what memory and files keep.
  failedSave: (world) => {
    const name = pick(world.random, ["createBot", "patchTask", "switchTask", "deleteTasks", "createTask", "patchGroup", "groupTask", "deleteBot", "createGroup", "section", "project", "reorder"])!;
    const spy = vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(() => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });
    try {
      OPERATIONS[name]!(world);
    } catch {
      // Refused, as the caller of the operation would hear it.
    } finally {
      spy.mockRestore();
    }
  },
};

const WEIGHTED = [
  ...Object.keys(OPERATIONS), "say", "say", "say", "say", "revise", "revise", "createTask", "createTask", "createBot",
  "patchTask", "groupTask", "failedSave",
].filter((name) => name !== "deleteBot" && name !== "deleteGroup").concat("deleteBot", "deleteGroup");

/** Every operation, and the setup step. */
export const OPERATION_COUNT = Object.keys(OPERATIONS).length + 1;
export const STEPS = 24;

/** Runs sequence `seed`, calling `after` with the files in place after each step. `restart` picks the steps after which
 * the server stops and starts again on the same folder; `failedSaves: false` leaves out the saves that fail. */
export function runSequence(seed: number, after: (step: number, operation: string) => void,
  { restart = () => false, failedSaves = true }: { restart?: (step: number) => boolean; failedSaves?: boolean } = {}): void {
  resetWorld(seed);
  const random = mulberry32(seed);
  const world: World = { store: openStore(), random, step: 0 };
  world.store.createBot({ name: "First" });
  world.store.createBot({ name: "Second" }, { seedMessages: false });
  after(0, "setup");
  for (let step = 1; step <= STEPS; step++) {
    world.step = step;
    vi.setSystemTime(Date.now() + Math.floor(random() * 3) * 1_000);
    const operation = pick(random, WEIGHTED)!;
    try {
      if (failedSaves || operation !== "failedSave") OPERATIONS[operation]!(world);
    } catch (error) {
      throw new Error(`sequence ${seed}, step ${step} (${operation}) failed: ${(error as Error).message}`, { cause: error });
    }
    after(step, operation);
    if (restart(step)) {
      mdb.closeMessageDb();
      world.store = openStore();
    }
  }
}

export interface SequenceDigest {
  registry: string;
  database: string;
  operations: string[];
}

/** One digest over every step's bytes, for the registry files and for messages.db. */
export function digestSequence(seed: number): SequenceDigest {
  const files = createHash("sha256");
  const database = createHash("sha256");
  const operations: string[] = [];
  runSequence(seed, (_step, operation) => {
    operations.push(operation);
    files.update(JSON.stringify(registry()));
    database.update(JSON.stringify(dumpDatabase()));
  });
  checkSearchIndexes();
  return { registry: files.digest("hex").slice(0, 16), database: database.digest("hex").slice(0, 16), operations };
}
