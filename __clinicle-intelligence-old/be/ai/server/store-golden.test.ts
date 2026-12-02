// Slice 9a (T1, T2, and what T9 and T10 mean before an owner exists): the bytes of bots.json and groups.json and the rows
// of messages.db after every step of seeded sequences, as TypeScript writes them today. A store owner must reproduce
// them. A change here is a change of the stored format: record it again on purpose with
//   OMB_STORE_GOLDEN_RECORD=1 pnpm exec vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/store-golden.test.ts
// OMB_STORE_GOLDEN_SEQUENCES=2000 checks every recorded sequence rather than the first SMOKE.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OwnedFile } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import * as mdb from "./message-db.ts";
import { BASE_TIME, checkSearchIndexes, digestSequence, dumpDatabase, openStore, OPERATION_COUNT, registry, resetWorld, runSequence, STEPS } from "./testing/store-sequences.ts";

const GOLDENS = new URL("./testing/goldens/", import.meta.url);
const RECORD = Boolean(process.env.OMB_STORE_GOLDEN_RECORD);
const RECORDED = 2_000;
const SMOKE = 60;
const SEQUENCES = RECORD ? RECORDED : Math.min(RECORDED, Number(process.env.OMB_STORE_GOLDEN_SEQUENCES) || SMOKE);

function golden(name: string, actual: string): void {
  const file = new URL(name, GOLDENS);
  if (RECORD) {
    mkdirSync(GOLDENS, { recursive: true });
    writeFileSync(file, actual);
  }
  expect(actual).toBe(readFileSync(file, "utf8"));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const quiet = () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
};

describe("store goldens", () => {
  it(`writes the recorded registry bytes and messages.db rows after every step of ${SEQUENCES} sequences`, () => {
    const recorded = RECORD ? [] : readFileSync(new URL("store-sequences.txt", GOLDENS), "utf8").trimEnd().split("\n");
    if (!RECORD) expect(recorded).toHaveLength(RECORDED);
    const lines: string[] = [];
    const seen = new Set<string>();
    const differing: string[] = [];
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      quiet();
      const digest = digestSequence(seed);
      for (const operation of digest.operations) seen.add(operation);
      lines.push(`${seed} ${digest.registry} ${digest.database}`);
      if (!RECORD && lines.at(-1) !== recorded[seed - 1]) {
        differing.push(`seed ${seed}: got ${lines.at(-1)}, recorded ${recorded[seed - 1]} (${digest.operations.join(" ")})`);
        if (differing.length === 3) break;
      }
      vi.restoreAllMocks();
    }
    expect(differing).toEqual([]);
    // Every kind of operation ran, or a golden would pin less than it says.
    expect(seen.size).toBe(OPERATION_COUNT);
    if (RECORD) golden("store-sequences.txt", `${lines.join("\n")}\n`);
  }, 900_000);

  it("keeps the schema, one sequence's registry bytes and its rows in a form that can be read", () => {
    quiet();
    runSequence(37, () => {});
    const dump = dumpDatabase();
    golden("store-schema.sql", `${dump.schema.join("\n")}\n`);
    golden("store-sample-bots.json", registry().bots);
    golden("store-sample-groups.json", registry().groups);
    golden("store-sample-rows.txt", Object.entries(dump.tables)
      .flatMap(([table, rows]) => rows.map((row) => `${table} ${JSON.stringify(row)}`)).join("\n") + "\n");
  });

  it("leaves the running state out of the registry, and writes a file again only when its text changes", () => {
    quiet();
    resetWorld(1);
    const store = openStore();
    const bot = store.createBot({ name: "Quiet" }, { seedMessages: false });
    const group = store.createGroup("Room", [bot.id]);
    const stamps = () => ["bots.json", "groups.json"].map((name) => statSync(join(DATA_DIR, name), { bigint: true }).ino);
    const before = { files: registry(), stamps: stamps() };
    store.setTaskActivity(bot.id, bot.threadId, "working");
    store.patchGroup(group.id, { busyBotId: bot.id });
    expect(store.bot(bot.id)!.busy).toBe(true);
    // A save of the same text is skipped: the file is not replaced (a replacement is a new inode).
    store.patchGroup(group.id, {});
    store.patchBot(bot.id, {});
    expect(registry()).toEqual(before.files);
    expect(stamps()).toEqual(before.stamps);
    for (const key of ["busy", "activity", "turnStartedAt", "busyBotId"]) {
      expect(registry().bots).not.toContain(`"${key}":`);
      expect(registry().groups).not.toContain(`"${key}":`);
    }
    store.patchBot(bot.id, { title: "Changed" });
    expect(stamps()[0]).not.toBe(before.stamps[0]);
  });

  // An older or hand-edited file may hold `"pinned": false`; a save drops it from every task and keeps `true`.
  it("saves a task's pin only when it is true, whatever the loaded file held", () => {
    quiet();
    resetWorld(1);
    const first = openStore();
    const bot = first.createBot({ name: "Pins" }, { seedMessages: false });
    first.createTask(bot.id, "Other");
    const group = first.createGroup("Room", [bot.id]);
    first.createGroupTask(group.id, "Second");
    mdb.closeMessageDb();
    type Saved = Array<{ tasks: Array<{ pinned?: boolean }> }>;
    for (const name of ["bots.json", "groups.json"]) {
      const records = JSON.parse(readFileSync(join(DATA_DIR, name), "utf8")) as Saved;
      const record = records.find((one) => one.tasks.length > 1)!;
      record.tasks[0]!.pinned = false;
      record.tasks[1]!.pinned = true;
      writeFileSync(join(DATA_DIR, name), JSON.stringify(records));
    }
    const store = openStore();
    store.patchBot(bot.id, { title: "Saved again" });
    store.patchGroup(group.id, { name: "Saved again" });
    for (const [name, text] of Object.entries(registry())) {
      expect(text, name).toContain("Saved again");
      expect(text, name).toContain('"pinned":true');
      expect(text, name).not.toContain('"pinned":false');
    }
  });

  it.skipIf(process.platform === "win32")("keeps the registry files and messages.db owner-only", () => {
    quiet();
    resetWorld(1);
    mkdirSync(DATA_DIR, { recursive: true });
    for (const name of ["bots.json", "groups.json"]) writeFileSync(join(DATA_DIR, name), "[]");
    for (const name of ["bots.json", "groups.json"]) chmodSync(join(DATA_DIR, name), 0o644);
    openStore();
    mdb.prepared("SELECT 1").get();
    for (const name of ["bots.json", "groups.json", "messages.db"]) {
      expect(statSync(join(DATA_DIR, name)).mode & 0o777, name).toBe(0o600);
    }
  });

  it("starts a fresh folder with the schema and no rows, and a second start changes nothing", () => {
    quiet();
    resetWorld(1);
    openStore();
    expect(registry()).toEqual({ bots: "", groups: "" });
    mdb.prepared("SELECT 1").get();
    const first = dumpDatabase();
    expect(Object.values(first.tables).flat()).toEqual([]);
    mdb.closeMessageDb();
    openStore();
    mdb.prepared("SELECT 1").get();
    expect(dumpDatabase()).toEqual(first);
  });

  it("keeps the 500 newest notifications, ties by the later row", () => {
    resetWorld(1);
    const entry = (n: number, at: number) => ({ id: `n-${n}`, at, kind: "done" as never, botId: "b", botName: "B", threadId: "t", title: "T", body: "", read: false });
    // The first two share the oldest time: the earlier row goes first.
    mdb.insertNotificationLog(entry(0, BASE_TIME));
    mdb.insertNotificationLog(entry(1, BASE_TIME));
    for (let n = 2; n < 500; n++) mdb.insertNotificationLog(entry(n, BASE_TIME + n));
    const ids = () => (dumpDatabase().tables.notification_log as Array<{ id: string; _rowid: number }>).map((row) => row.id);
    expect(ids()).toHaveLength(500);
    mdb.insertNotificationLog(entry(500, BASE_TIME + 500));
    expect(ids()).toHaveLength(500);
    expect(ids().slice(0, 2)).toEqual(["n-1", "n-2"]);
    // One older than all that are kept is dropped by its own insert.
    mdb.insertNotificationLog(entry(501, BASE_TIME - 1));
    expect(ids()).not.toContain("n-501");
  });

  it("imports a legacy transcript file once, at boot, and renames it", () => {
    quiet();
    resetWorld(1);
    const store = openStore();
    const bot = store.createBot({ name: "Legacy" }, { seedMessages: false });
    const legacy = join(DATA_DIR, `messages-${bot.threadId}.json`);
    const rows = [
      { id: "old-1", at: BASE_TIME - 2_000, role: "user", kind: "text", text: "病房 notes" },
      { id: "old-2", at: BASE_TIME - 1_000, role: "bot", kind: "text", text: "noted", parentId: "old-1" },
    ];
    writeFileSync(legacy, JSON.stringify({ messages: rows, activeLeafId: "old-2" }));
    mdb.closeMessageDb();
    openStore();
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(`${legacy}.imported`, "utf8")).toContain("old-2");
    if (process.platform !== "win32") expect(statSync(`${legacy}.imported`).mode & 0o777).toBe(0o600);
    const dump = dumpDatabase();
    expect(dump.tables.messages).toEqual(rows.map((row, index) => ({
      _rowid: index + 1, thread_id: bot.threadId, id: row.id, at: row.at, role: row.role, kind: row.kind, text: row.text,
      json: JSON.stringify(row), search_text: index === 0 ? "病\u200b房 notes" : null,
    })));
    expect(dump.tables.thread_state).toEqual([{ _rowid: 1, thread_id: bot.threadId, active_leaf_id: "old-2" }]);
    // The file that was imported is left alone, and a file put back is not read over the rows.
    renameSync(`${legacy}.imported`, legacy);
    mdb.closeMessageDb();
    openStore();
    expect(existsSync(legacy)).toBe(true);
    expect(dumpDatabase().tables).toEqual(dump.tables);
  });

  // The sequences only add new ids, so the two ways a row is replaced are pinned here.
  it("replaces a row in place, its search text with it, whether it is inserted again or updated", () => {
    resetWorld(1);
    const row = (text: string) => ({ id: "m-1", at: BASE_TIME, role: "bot" as const, kind: "text" as const, text, parentId: null });
    mdb.insertMessage("t-1", row("病房"));
    for (const [write, text, search] of [
      [mdb.insertMessage, "药量", "药\u200b量"],
      [mdb.insertMessage, "dose", null],
      [mdb.updateMessage, "查房", "查\u200b房"],
      [mdb.updateMessage, "ward", null],
    ] as const) {
      write("t-1", row(text));
      expect(dumpDatabase().tables.messages).toEqual([{
        _rowid: 1, thread_id: "t-1", id: "m-1", at: BASE_TIME, role: "bot", kind: "text", text, json: JSON.stringify(row(text)), search_text: search,
      }]);
      checkSearchIndexes();
    }
  });

  it.skipIf(process.platform === "win32")("looks for a deleted database file again after a second", () => {
    quiet();
    resetWorld(1);
    const file = join(DATA_DIR, "messages.db");
    mdb.setActiveLeaf("t-1", "m-1");
    rmSync(file);
    mdb.setActiveLeaf("t-2", "m-2");
    expect(existsSync(file)).toBe(false);
    vi.setSystemTime(Date.now() + 1_000);
    mdb.setActiveLeaf("t-3", "m-3");
    expect(existsSync(file)).toBe(true);
    expect(dumpDatabase().tables.thread_state).toEqual([{ _rowid: 1, thread_id: "t-3", active_leaf_id: "m-3" }]);
  });

  // T9 before there is an owner: stopping and starting over one folder, which a switch of writer does, loses nothing.
  it("ends with the same files whether or not the server restarts between steps", () => {
    const final = (seed: number, restart: (step: number) => boolean) => {
      // No failed saves: some of them stay in memory, which a restart drops (the next test).
      runSequence(seed, () => {}, { restart, failedSaves: false });
      // Both end with a start, so each has had the boot's own repairs.
      mdb.closeMessageDb();
      openStore();
      return { files: registry(), tables: dumpDatabase().tables, terms: dumpDatabase().terms };
    };
    for (let seed = 1; seed <= 20; seed++) {
      quiet();
      const through = final(seed, () => false);
      const restarted = final(seed, (step) => step % 5 === seed % 5 && step < STEPS);
      expect(restarted, `sequence ${seed}`).toEqual(through);
      vi.restoreAllMocks();
    }
  }, 120_000);

  // Today's behaviour, which an owner keeps: most changes are undone in memory when their save fails; a project's is not.
  it("keeps a project in memory when its save fails, and writes it with the next save", () => {
    quiet();
    resetWorld(1);
    const store = openStore();
    const bot = store.createBot({ name: "Projects" }, { seedMessages: false });
    const full = () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(full);
    expect(() => store.createTask(bot.id, "Undone")).toThrow();
    expect(store.tasks(bot.id).map((task) => task.title)).not.toContain("Undone");
    vi.spyOn(OwnedFile.prototype, "write").mockImplementationOnce(full);
    expect(() => store.createProject(bot.id, "Kept")).toThrow(/no space/);
    expect(registry().bots).not.toContain("Kept");
    store.patchBot(bot.id, { title: "Later" });
    expect(registry().bots).toContain("Kept");
    expect(registry().bots).not.toContain("Undone");
  });

  it("gives each sequence the same bytes whichever ran before it", () => {
    quiet();
    const first = [3, 4, 5].map((seed) => digestSequence(seed));
    const reversed = [5, 4, 3].map((seed) => digestSequence(seed)).reverse();
    expect(reversed).toEqual(first);
  });
});
