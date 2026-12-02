// One step of test_store_crash.py, in a data folder the test names (OMB_DATA_DIR), with fixed ids and a fixed clock.
//   setup <op>  make the folder an operation starts from
//   act <op>    run the operation; with KILL_AT=n the process kills itself just before its n-th write boundary (an exec,
//               a writing statement or a registry rename), and with n past the last one just after it, before it exits
//   state       what the folder holds, and whether a Store then opens on it, as a starting server's does
import fs, { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";

const [phase, operation = ""] = process.argv.slice(2);
const AT = Date.UTC(2026, 0, 5);
let clock = AT;
Date.now = () => clock;
let ids = phase === "act" ? 1_000 : 0;
globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${(++ids).toString(16).padStart(12, "0")}`;
Math.random = () => 0.25;

let armed = false;
const events: string[] = [];
const killAt = Number(process.env.KILL_AT ?? 0);
const die = () => process.kill(process.pid, "SIGKILL");
function boundary(label: string): void {
  if (!armed) return;
  events.push(label.replace(/\s+/g, " ").slice(0, 40));
  if (events.length === killAt) die();
}
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql: string) {
  boundary(`exec ${sql}`);
  exec.call(this, sql);
};
const run = StatementSync.prototype.run as (this: StatementSync, ...params: never[]) => ReturnType<StatementSync["run"]>;
StatementSync.prototype.run = function (this: StatementSync, ...params: never[]) {
  boundary(`run ${this.sourceSQL}`);
  return run.apply(this, params);
} as StatementSync["run"];
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const name = String(to).split("/").pop()!;
  if (/^(bots|groups)\.json$|\.imported$/.test(name)) boundary(`rename ${name}`);
  rename(from, to);
};
syncBuiltinESMExports();

const { DATA_DIR } = await import("../../../ai/server/config.ts");
const { Store } = await import("../../../ai/server/store.ts");
const mdb = await import("../../../ai/server/message-db.ts");
const { createConversationPeople } = await import("../../../ai/server/conversation-people.ts");

const open = () => new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }), (s) => s, () => "claude", "en");
const person = (letter: string) => `p_${letter.repeat(22)}`;
const people = () => createConversationPeople({ sql: mdb.prepared });
type Store = InstanceType<typeof Store>;

/** The bot, its two threads and a room, as `setup` made them: ids and clock are fixed, so they are known by place. */
const found = (store: Store) => {
  const bot = store.bots.find((candidate) => candidate.name === "Crash")!;
  const room = store.groups[0]!;
  return { bot, main: bot.tasks!.at(-1)!.threadId, extra: bot.tasks![0]!.threadId, room };
};

const OPERATIONS: Record<string, { prepare?: (store: Store) => void; act: (store: Store) => void }> = {
  append: { act: (store) => void store.appendMessage(found(store).main, { role: "bot", kind: "text", text: "reply" }) },
  patch: { act: (store) => void store.patchMessage(found(store).main, "m-first", { text: "edited" }) },
  command: { act: (store) => void store.appendMessage(found(store).main, { role: "bot", kind: "text", text: "once" }, { kind: "digest.append", key: "turn-1" }) },
  followup: { act: (store) => mdb.saveChatFollowup({ id: "f-2", kind: "bot", ownerId: "o", threadId: found(store).main, payload: { text: "later", sendId: "s-2" } }) },
  settle: { act: () => mdb.settleChatFollowups(["f-1"], "cancelled") },
  notify: { act: () => mdb.insertNotificationLog({ id: "n-new", at: AT + 10_000, kind: "done" as never, botId: "b", botName: "B", threadId: "t", title: "T", body: "", read: false }) },
  markRead: { act: () => mdb.markNotificationLogRead(["n-1", "n-2"], person("a")) },
  share: { act: (store) => void people().share(found(store).main, person("a"), [person("b"), person("c")], AT) },
  createTask: { act: (store) => void store.createTask(found(store).bot.id, "Another") },
  deleteTasks: { act: (store) => void store.deleteTasks(found(store).bot.id, [found(store).extra]) },
  deleteGroupTasks: { act: (store) => void store.deleteGroupTasks(found(store).room.id, [found(store).room.tasks![0]!.threadId]) },
  createBot: { act: (store) => void store.createBot({ name: "Greeter" }) },
  forkTask: { act: (store) => void store.forkTask(found(store).bot.id, found(store).main, "m-first") },
  legacyImport: {
    prepare: () => writeFileSync(join(DATA_DIR, "messages-legacy.json"), JSON.stringify({ messages: [{ id: "old-1", at: AT, role: "user", kind: "text", text: "from the file" }], activeLeafId: "old-1" })),
    act: () => void mdb.readThread("legacy", join(DATA_DIR, "messages-legacy.json")),
  },
};

function setup(): void {
  const store = open();
  const bot = store.createBot({ name: "Crash" }, { seedMessages: false });
  const main = bot.threadId;
  mdb.appendMessage(main, { id: "m-first", at: AT, role: "bot", kind: "text", text: "first", parentId: null });
  const extra = store.createTask(bot.id, "Extra")!.threadId;
  mdb.appendMessage(extra, { id: "m-extra", at: AT, role: "user", kind: "text", text: "doomed", parentId: null });
  const room = store.createGroup("Room", [bot.id]);
  const second = store.createGroupTask(room.id, "Second")!.threadId;
  mdb.appendMessage(second, { id: "m-room", at: AT, role: "user", kind: "text", text: "room", parentId: null });
  for (const threadId of [extra, second]) {
    mdb.saveChatFollowup({ id: threadId === extra ? "f-1" : "f-room", kind: "bot", ownerId: "o", threadId, payload: { text: "queued", sendId: `s-${threadId}` } });
  }
  [extra, second].forEach((threadId, index) => mdb.insertNotificationLog({ id: `n-${index + 1}`, at: AT + index, kind: "done" as never, botId: bot.id, botName: "B", threadId, title: "T", body: "", read: false }));
  people().set(main, person("a"));
}

function state() {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  const rows = (sql: string) => db.prepare(sql).all();
  db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)");
  const files = (name: string) => readFileSync(join(DATA_DIR, name), "utf8");
  const held = {
    bots: files("bots.json"),
    groups: files("groups.json"),
    messages: rows("SELECT thread_id, id, json FROM messages ORDER BY rowid"),
    leaves: rows("SELECT * FROM thread_state ORDER BY thread_id"),
    followups: rows("SELECT * FROM chat_followups ORDER BY id"),
    receipts: rows("SELECT * FROM command_receipts ORDER BY kind, key"),
    notifications: rows("SELECT * FROM notification_log ORDER BY id"),
    people: rows("SELECT * FROM conversation_people ORDER BY thread_id, person"),
    legacy: readdirSync(DATA_DIR).filter((name) => name.startsWith("messages-") && !name.endsWith(".tmp")).sort(),
  };
  const sound = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
  db.close();
  const temporary = readdirSync(DATA_DIR).filter((name) => name.endsWith(".tmp")).length;
  // What a starting server does with the folder: it must work, whatever the killed process was doing.
  clock = AT + 60_000;
  const store = open();
  return { held, sound, temporary, opens: store.bots.map((bot) => bot.name).sort() };
}

console.warn = () => {};
if (phase === "setup") {
  setup();
  // A second start, so the boot's own repairs are saved before anything is measured.
  const store = open();
  OPERATIONS[operation]!.prepare?.(store);
} else if (phase === "act") {
  const store = open();
  const { extra, main, room } = found(store);
  // Read first, as a running server has: what is measured is the operation's own writes.
  for (const threadId of [main, extra, ...room.tasks!.map((task) => task.threadId)]) store.messagesFor(threadId);
  clock = AT + 1_000;
  armed = true;
  OPERATIONS[operation]!.act(store);
  armed = false;
  if (killAt > events.length) die();
} else {
  process.stdout.write(JSON.stringify(state()));
}
if (phase === "act") process.stdout.write(JSON.stringify(events));
mdb.closeMessageDb();
