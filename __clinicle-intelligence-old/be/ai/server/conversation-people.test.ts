// B1-B4, B6, B10, X10: who each conversation is for, in messages.db. Recorded once, never evicted, shared by its starter
// alone; thread-starters.json comes in once and is left byte for byte; the first switch to a shared server runs once.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONVERSATION_PEOPLE_TABLES, createConversationPeople, MAX_SHARE_PEOPLE, privateConversationsOn } from "./conversation-people.ts";
import { shareKey } from "./host/conversation-shares.ts";
import { personKey } from "./person-key.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { ThreadStarters } from "./thread-starters.ts";

const ada = personKey({ id: "", email: "ada@clinic.example" });
const bob = personKey({ id: "", email: "bob@clinic.example" });
const cy = personKey({ id: "", email: "cy@clinic.example" });
let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-conversation-people-"));
  db = new DatabaseSync(join(dir, "messages.db"));
  db.exec(CONVERSATION_PEOPLE_TABLES);
});
afterEach(async () => {
  if (db.isOpen) db.close();
  await removeTempDir(dir);
});

const store = (options: { failClosed?: () => boolean; now?: () => number } = {}) => createConversationPeople({ sql: (text) => db.prepare(text), ...options });

describe("B1: recording who started a conversation", () => {
  it("records once, keeps the first, and ignores a bad key or thread id", () => {
    const people = store();
    people.set("t1", ada);
    people.set("t1", bob);
    expect(people.get("t1")).toBe(ada);
    people.set("t2", "not-a-key");
    people.set("bad thread", ada);
    people.set("t3", undefined);
    expect([people.get("t2"), people.get("bad thread"), people.get("t3")]).toEqual([undefined, undefined, undefined]);
    expect(people.get("unknown")).toBeUndefined();
  });

  it("throws when the database can't take it, and only logs where a lost starter doesn't fail the conversation", () => {
    db.exec("DROP TABLE conversation_people");
    expect(() => store().set("t1", ada)).toThrow();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => store({ failClosed: () => false }).set("t1", ada)).not.toThrow();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not record who started t1/));
    } finally {
      warn.mockRestore();
    }
    db.close();
    expect(() => store().set("t2", ada)).toThrow();
  });

  it("lists a person's own conversations newest first, and who has started any", () => {
    let at = 0;
    const people = store({ now: () => (at += 1) });
    people.set("t1", ada);
    people.set("t2", bob);
    people.set("t3", ada);
    expect(people.threadsOf(ada, 10)).toEqual(["t3", "t1"]);
    expect(people.threadsOf(ada, 1)).toEqual(["t3"]);
    expect(people.people()).toEqual(new Set([ada, bob]));
    expect(people.starters()).toEqual([["t1", ada], ["t2", bob], ["t3", ada]]);
  });
});

describe("B2: nothing is evicted", () => {
  it("keeps 60,000 starters and still answers for the first", () => {
    const people = store();
    db.exec("BEGIN");
    for (let i = 0; i < 60_000; i += 1) people.set(`t${i}`, ada);
    db.exec("COMMIT");
    expect(people.get("t0")).toBe(ada);
    expect(people.get("t59999")).toBe(ada);
    expect((db.prepare("SELECT count(*) AS n FROM conversation_people").get() as { n: number }).n).toBe(60_000);
  });
});

describe("B3: sharing", () => {
  it("sets shared_at once, keeps the share audience with no readers left, and refuses the starter or too many people", () => {
    const people = store({ now: () => 100 });
    people.set("t1", ada);
    expect(people.audienceOf("t1")).toBeNull();
    expect(people.readers("t1")).toBeNull();
    expect(people.isShareKey(shareKey("t1"))).toBe(false);
    expect(people.share("t1", ada, [bob, cy, bob], 200)).toEqual({ first: true, added: [bob, cy], removed: [] });
    expect(people.readers("t1")).toEqual([ada, bob, cy]);
    expect(people.sharedWith("t1")).toEqual([bob, cy]);
    expect(people.audienceOf("t1")).toBe(`member:${shareKey("t1")}`);
    expect(people.isShareKey(shareKey("t1"))).toBe(true);
    expect([people.mayAnswer("t1", ada), people.mayAnswer("t1", cy)]).toEqual([true, true]);
    expect(people.share("t1", ada, [cy], 300)).toEqual({ first: false, added: [], removed: [bob] });
    expect(people.mayAnswer("t1", bob)).toBe(false);
    expect(people.share("t1", ada, [], 400)).toEqual({ first: false, added: [], removed: [cy] });
    expect(people.readers("t1")).toEqual([ada]);
    expect(people.audienceOf("t1")).toBe(`member:${shareKey("t1")}`);
    expect((db.prepare("SELECT shared_at FROM conversation_people WHERE thread_id = 't1' AND role = 'starter'").get() as { shared_at: number }).shared_at).toBe(200);

    expect(() => people.share("t1", ada, [ada])).toThrow();
    const many = Array.from({ length: MAX_SHARE_PEOPLE + 1 }, (_, i) => personKey({ id: "", email: `p${i}@clinic.example` }));
    expect(() => people.share("t1", ada, many)).toThrow();
    expect(() => people.share("t1", bob, [cy]), "only the starter shares").toThrow();
    expect(() => people.share("t9", ada, [cy]), "no starter").toThrow();
    expect(people.readers("t1")).toEqual([ada]);
  });

  it("says on each person's copy who it is shared with: the starter's names the readers, a reader's the starter", () => {
    const people = store();
    const names = new Map([[ada, "Ada"], [bob, "Bob"], [cy, "Cy"]]);
    const nameOf = (key: string) => names.get(key);
    people.set("t1", ada);
    const task = { threadId: "t1", title: "Rota" };
    expect(people.forViewer(task, ada, nameOf), "never shared").toBe(task);
    people.share("t1", ada, [bob, cy]);
    expect(people.forViewer(task, ada, nameOf)).toEqual({ threadId: "t1", title: "Rota", shared: true, sharedWith: { name: "Bob, Cy", byYou: true } });
    expect(people.forViewer(task, cy, nameOf)).toEqual({ threadId: "t1", title: "Rota", shared: true, sharedWith: { name: "Ada" } });
    people.share("t1", ada, []);
    expect(people.forViewer(task, ada, nameOf), "shared once, with no one left").toEqual({ threadId: "t1", title: "Rota", shared: true, sharedWith: { name: "", byYou: true } });
  });

  it("forgets a deleted conversation's people", () => {
    const people = store();
    people.set("t1", ada);
    people.share("t1", ada, [bob]);
    people.set("t2", ada);
    people.forget(["t1"]);
    expect([people.get("t1"), people.mayAnswer("t1", bob), people.isShareKey(shareKey("t1")), people.get("t2")]).toEqual([undefined, false, false, ada]);
  });
});

describe("work handed on from a shared conversation (K31, K37)", () => {
  it("is read and answered by the shared conversation's people, as they are now, and by nobody else", () => {
    const people = store();
    people.set("t1", ada);
    people.share("t1", ada, [bob]);
    people.set("work", shareKey("t1"));
    expect([people.mayAnswer("work", ada), people.mayAnswer("work", bob), people.mayAnswer("work", cy)]).toEqual([true, true, false]);
    expect(people.readers("work")).toEqual([ada, bob]);
    expect([people.startedFor("work", ada), people.startedFor("work", bob), people.startedFor("t1", ada), people.startedFor("t1", bob)], "a reader of the shared one is not its starter").toEqual([true, true, true, false]);
    people.share("t1", ada, [cy]);
    expect([people.mayAnswer("work", bob), people.mayAnswer("work", cy)]).toEqual([false, true]);
    expect(people.readers("work")).toEqual([ada, cy]);
    expect(people.audienceOf("work"), "the work keeps its own audience").toBeNull();
    people.set("unshared", ada);
    people.set("stray", shareKey("unshared"));
    expect([people.mayAnswer("stray", ada), people.readers("stray")], "a key no shared conversation has is nobody's").toEqual([false, null]);
    people.forget(["t1"]);
    expect([people.mayAnswer("work", ada), people.readers("work")]).toEqual([false, null]);
  });
});

describe("B4, X10: importing thread-starters.json", () => {
  const file = () => join(dir, "thread-starters.json");

  it("imports valid rows only, in the file's order, once, and leaves the file byte for byte", () => {
    const text = JSON.stringify({ old: ada, "bad id": bob, newer: bob, broken: "p_short", newest: ada }) + "\n";
    writeFileSync(file(), text);
    const people = store();
    expect(people.importLegacy(file())).toBe(3);
    expect([people.get("old"), people.get("newer"), people.get("newest"), people.get("bad id"), people.get("broken")]).toEqual([ada, bob, ada, undefined, undefined]);
    expect(people.threadsOf(ada, 10)).toEqual(["newest", "old"]);
    expect(readFileSync(file(), "utf8")).toBe(text);
    writeFileSync(file(), JSON.stringify({ later: cy }));
    expect(store().importLegacy(file()), "the marker stops a second import").toBe(0);
    expect(people.get("later")).toBeUndefined();
  });

  it("reads the file thread-starters.ts writes, and a starter recorded since keeps its person", () => {
    new ThreadStarters(file()).set("t1", ada);
    const people = store();
    people.set("t1", bob);
    expect(people.importLegacy(file())).toBe(0);
    expect(people.get("t1")).toBe(bob);
  });

  it("imports nothing from an unreadable file and sets no marker, so a later start tries again", () => {
    writeFileSync(file(), "{ not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(store().importLegacy(file())).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not read/));
    } finally {
      warn.mockRestore();
    }
    expect(db.prepare("SELECT count(*) AS n FROM privacy_meta").get()).toEqual({ n: 0 });
    expect(store().imported()).toBe(false);
    writeFileSync(file(), JSON.stringify({ t1: ada }));
    expect(store().importLegacy(file())).toBe(1);
    expect(store().imported()).toBe(true);
  });

  it("does nothing, and sets no marker, without a file", () => {
    expect(store().importLegacy(file())).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM privacy_meta").get()).toEqual({ n: 0 });
  });
});

describe("a Cloud home started on a folder that ran self-hosted", () => {
  const file = () => join(dir, "thread-starters.json");

  it("takes the starters its file lacks ahead of its own, in one write, and writes nothing when it has them all", () => {
    const cloud = new ThreadStarters(file());
    cloud.set("c1", ada);
    cloud.set("c2", ada);
    expect(cloud.adopt([["s1", ada], ["c1", bob], ["s2", ada], ["bad id", ada]])).toBe(2);
    expect(Object.keys(JSON.parse(readFileSync(file(), "utf8")))).toEqual(["s1", "s2", "c1", "c2"]);
    expect(cloud.get("c1"), "a set never overwrites").toBe(ada);
    expect(cloud.threadsOf(ada, 10)).toEqual(["c2", "c1", "s2", "s1"]);
    rmSync(file());
    expect(new ThreadStarters(join(dir, "missing.json")).adopt([]), "nothing to take").toBe(0);
    expect(cloud.adopt([["s1", ada], ["c2", bob]])).toBe(0);
    expect(existsSync(file()), "nothing new, nothing written").toBe(false);
  });

  it("past its cap drops what it took before any starter of its own", () => {
    writeFileSync(file(), JSON.stringify(Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`c${i}`, ada]))));
    const cloud = new ThreadStarters(file());
    expect(cloud.adopt([["s1", bob], ["s2", bob]])).toBe(0);
    expect([cloud.get("c0"), cloud.get("c49999"), cloud.get("s1"), cloud.get("s2")]).toEqual([ada, ada, undefined, undefined]);
  });
});

describe("B6: the table's own checks", () => {
  const insert = (thread: string, person: string, role: string, extra: { shared_at?: number; added_by?: string } = {}) =>
    db.prepare("INSERT INTO conversation_people (thread_id, person, role, at, shared_at, added_by) VALUES (?, ?, ?, 1, ?, ?)").run(thread, person, role, extra.shared_at ?? null, extra.added_by ?? null);

  it("refuses shared_at on a reader, a second starter, a person not shaped like a key, and any other meta key", () => {
    insert("t1", ada, "starter");
    expect(() => insert("t1", bob, "reader", { shared_at: 5, added_by: ada })).toThrow(/CHECK/);
    expect(() => insert("t1", bob, "starter")).toThrow(/UNIQUE/);
    expect(() => insert("t2", "someone", "starter")).toThrow(/CHECK/);
    expect(() => insert("t2", ada, "starter", { added_by: bob })).toThrow(/CHECK/);
    expect(() => insert("t2", ada, "owner")).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO privacy_meta (key, at) VALUES ('private_since', 1)").run()).toThrow(/CHECK/);
    insert("t1", bob, "reader", { added_by: ada });
  });
});

describe("B10: the first switch to a shared clinic server", () => {
  it("imports, logs the counts, works out every viewer again and closes every stream, once each", () => {
    const calls: string[] = [];
    const streams = new Set<{ close(): void }>();
    for (const name of ["admin", "member"]) {
      const stream = { close: () => { calls.push(`close ${name}`); streams.delete(stream); } };
      streams.add(stream);
    }
    const starters: Record<string, string> = { t1: ada, t2: bob };
    const log = vi.fn();
    privateConversationsOn({
      importLegacy: () => { calls.push("import"); return 0; },
      conversations: () => ["t1", "t2", "main", "t1"],
      starter: (threadId) => starters[threadId],
      forgetVisibility: () => calls.push("forget"),
      audienceChanged: () => calls.push("audience"),
      streams: () => streams,
      log,
    });
    expect(log).toHaveBeenCalledWith("private conversations: on — 2 conversation(s) have a recorded starter; 1 have none and are now visible to nobody");
    expect(calls).toEqual(["import", "forget", "audience", "close admin", "close member"]);
    expect(streams.size).toBe(0);
  });
});
