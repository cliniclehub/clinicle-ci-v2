// B2 on a real server with a throwaway data folder: a clinic server several people sign in to, with an admin (Boss) and
// three staff (Ada, Bob, Cy), password accounts, and the fake ACP CLI (Desk asks before every command, Notes and Helper
// just answer). Each conversation is its starter's and the colleagues it is shared with, alone: no other person, an admin
// included, lists, reads, writes in, searches, streams, changes or answers it (B11-B21, X5); the starter shares it with
// named colleagues (B23-B27, X12); the owner and admins see only that it exists (B18, K11); per-person About you, memory
// layers, learned facts and routines (B29, B30, X4, X11); a bot's hand-on stays the requester's (B32); the audit (B35).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createConversationPeople } from "./conversation-people.ts";
import { shareKey } from "./host/conversation-shares.ts";
import { hashPassword } from "./password-hash.ts";
import { personKey } from "./person-key.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CAPABILITY_KEY = "clinic-private-conversations-capability-0123";
const PEOPLE = { boss: "boss@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example", cy: "cy@clinic.example" } as const;
type Who = keyof typeof PEOPLE;
const key = (who: Who) => personKey({ id: "", email: PEOPLE[who] });
const NO_SUCH = "no such conversation";

posixOnly("B2: private conversations on a clinic server", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let data = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  const bots: Record<"desk" | "notes" | "helper" | "locked", string> = { desk: "", notes: "", helper: "", locked: "" };
  let adaNotes = "";
  let bobNotes = "";

  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const signIn = async (who: Who) => {
    const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: PEOPLE[who], password: PASSWORD, label: who }) });
    expect(res.status, log.slice(-2_000)).toBe(200);
    tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  };
  const messagesDb = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  const starter = (threadId: string) => messagesDb((db) => createConversationPeople({ sql: (text) => db.prepare(text) }).get(threadId));
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T | null> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  const tasksOf = async (who: Who, botId: string) =>
    (((await api("GET", "/api/bots?messages=0", who)).body.bots as Array<{ id: string; tasks?: Array<Record<string, any>> }>).find((bot) => bot.id === botId)?.tasks ?? []);
  const threadIds = async (who: Who, botId: string) => (await tasksOf(who, botId)).map((task) => task.threadId as string);
  const open = async (who: Who, botId: string, body: Record<string, unknown> = { select: false }) => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, who, body);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.task.threadId as string;
  };
  const replies = async (who: Who, threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`, who)).body.messages ?? []) as Array<Record<string, any>>;
  /** Sends and waits for the bot's answer. */
  const talk = async (who: Who, botId: string, threadId: string, text: string) => {
    const before = (await replies(who, threadId)).filter((line) => line.role === "bot" && line.kind === "text").length;
    const sent = await api("POST", `/api/bots/${botId}/messages`, who, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const answered = await waitFor(async () => (await replies(who, threadId)).filter((line) => line.role === "bot" && line.kind === "text").length > before);
    expect(answered, log.slice(-3_000)).toBe(true);
  };
  const openCard = (who: Who, threadId: string) => waitFor(async () =>
    (await replies(who, threadId)).find((line) => line.kind === "options" && line.card?.requestId && !line.card.answered) ?? null);

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-clinic-private-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const cli = { cli: FAKE_CLI, fullAuto: false };
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profile: { name: "Server", aboutMe: "The server's own notes." },
      instances: {
        ask: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission" }, config: cli },
        talk: { driver: "grokAgent", environment: { FAKE_ACP_TEXT_REPLY: "Noted." }, config: cli },
      },
    }));
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: PEOPLE.boss, name: "Boss", role: "admin", passwordHash: hash });
    for (const who of ["ada", "bob", "cy"] as const) people.create({ email: PEOPLE[who], name: who[0]!.toUpperCase() + who.slice(1), role: "staff", passwordHash: hash });
    people.close();
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    for (const who of Object.keys(PEOPLE) as Who[]) await signIn(who);
    for (const [name, instanceId] of [["desk", "ask"], ["notes", "talk"], ["helper", "talk"], ["locked", "talk"]] as const) {
      const made = await api("POST", "/api/bots", "boss", { name: name[0]!.toUpperCase() + name.slice(1) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      bots[name] = made.body.bot.id;
      const patched = await api("PATCH", `/api/bots/${bots[name]}`, "boss", { modelSelection: { instanceId, model: "fake-model" }, approvalMode: "ask",
        ...(name === "locked" ? { visibility: { people: [PEOPLE.ada] } } : {}) });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    }
    adaNotes = await open("ada", bots.notes, {});
    await talk("ada", bots.notes, adaNotes, "Ada's note: kumquat-ada-marker");
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("the session says conversations are private and lists the person's own", async () => {
    const session = await api("GET", "/api/auth/session", "ada");
    expect(session.body).toMatchObject({ privateConversations: true });
    expect(session.body.openedThreads).toContain(adaNotes);
    expect((await api("GET", "/api/auth/session", "bob")).body.openedThreads).not.toContain(adaNotes);
  });

  it("B11-B13: Bob neither lists, reads, writes in nor changes Ada's conversation; his own works", async () => {
    expect(await threadIds("ada", bots.notes)).toContain(adaNotes);
    expect(await threadIds("bob", bots.notes)).not.toContain(adaNotes);
    const line = (await replies("ada", adaNotes)).find((message) => message.role === "bot" && message.kind === "text")!;
    for (const [method, path, body] of [
      ["GET", `/api/threads/${adaNotes}/messages`],
      ["GET", `/api/threads/${adaNotes}/export`],
      ["POST", `/api/bots/${bots.notes}/tasks/${adaNotes}`, {}],
      ["POST", `/api/bots/${bots.notes}/messages`, { text: "hello", threadId: adaNotes }],
      // Ada's conversation is the bot's selected one: a send that names none would land there.
      ["POST", `/api/bots/${bots.notes}/messages`, { text: "hello" }],
      ["PATCH", `/api/bots/${bots.notes}/tasks/${adaNotes}`, { title: "Bob's now" }],
      ["PATCH", `/api/bots/${bots.notes}/tasks/${adaNotes}`, { approvalMode: "ask" }],
      ["POST", `/api/bots/${bots.notes}/tasks/${adaNotes}/forks`, { messageId: line.id }],
      ["DELETE", `/api/bots/${bots.notes}/tasks/${adaNotes}`],
      ["POST", `/api/bots/${bots.notes}/tasks/delete`, { threadIds: [adaNotes] }],
      ["GET", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`],
    ] as const) {
      const refused = await api(method, path, "bob", body);
      expect([refused.status, refused.body.error], `${method} ${path}`).toEqual([404, NO_SUCH]);
    }
    expect((await replies("ada", adaNotes)).some((message) => message.text === "hello")).toBe(false);
    expect(await threadIds("ada", bots.notes)).toContain(adaNotes);
    bobNotes = await open("bob", bots.notes);
    await talk("bob", bots.notes, bobNotes, "Bob's own line");
    expect(starter(bobNotes)).toBe(key("bob"));
  }, 90_000);

  it("B14: search finds only the viewer's own lines, even under 1,000 newer matches in someone else's conversation", async () => {
    // Newer matching lines, as many people's busy conversations would hold.
    messagesDb((db) => {
      const insert = db.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', ?, '{}')");
      const at = Date.now();
      db.exec("BEGIN");
      for (let index = 0; index < 1_100; index += 1) insert.run(bobNotes, `bulk-${index}`, at + index, "kumquat-ada-marker? no, Bob's");
      db.exec("COMMIT");
    });
    const mine = await api("GET", "/api/search?q=kumquat-ada-marker", "ada");
    expect(mine.status).toBe(200);
    expect((mine.body.hits as Array<{ threadId: string }>).map((hit) => hit.threadId)).toContain(adaNotes);
    expect((mine.body.hits as Array<{ threadId: string }>).every((hit) => hit.threadId === adaNotes)).toBe(true);
    const bob = await api("GET", "/api/search?q=kumquat-ada-marker", "bob");
    expect((bob.body.hits as Array<{ threadId: string }>).some((hit) => hit.threadId === adaNotes)).toBe(false);
    expect((await api("GET", "/api/search?q=kumquat-ada-marker", "boss")).body.hits).toEqual([]);
  });

  it("B16: Bob's event stream carries neither Ada's conversation nor her words while she talks", async () => {
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${tokens.bob}`, accept: "text/event-stream" }, signal: controller.signal });
    expect(stream.status).toBe(200);
    let text = "";
    const reading = (async () => {
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value);
        }
      } catch { /* aborted */ }
    })();
    await talk("ada", bots.notes, adaNotes, "a second line: plum-ada-marker");
    await new Promise((resolve) => setTimeout(resolve, 500));
    controller.abort();
    await reading;
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain(adaNotes);
    expect(text).not.toContain("plum-ada-marker");
  }, 60_000);

  it("B17, B18, B20, K11: an admin sees that Ada's conversation exists and who started it, never what is in it", async () => {
    expect(await threadIds("boss", bots.notes)).not.toContain(adaNotes);
    expect((await api("GET", `/api/threads/${adaNotes}/messages`, "boss")).status).toBe(404);
    const listed = await api("GET", `/api/clinic/conversations?botId=${bots.notes}`, "boss");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const row = (listed.body.conversations as Array<Record<string, any>>).find((entry) => entry.threadId === adaNotes);
    expect(row).toMatchObject({ botId: bots.notes, botName: "Notes", starter: { email: PEOPLE.ada, name: "Ada" } });
    expect(Object.keys(row!).sort()).toEqual(["botId", "botName", "createdAt", "lastActivityAt", "starter", "threadId"]);
    expect(JSON.stringify(listed.body)).not.toContain("kumquat");
    const byPerson = await api("GET", `/api/clinic/conversations?starter=${PEOPLE.bob}`, "boss");
    expect((byPerson.body.conversations as Array<{ threadId: string }>).map((entry) => entry.threadId)).toEqual([bobNotes]);
    const paged = await api("GET", "/api/clinic/conversations?limit=1", "boss");
    expect([paged.body.conversations.length, typeof paged.body.next]).toEqual([1, "number"]);
    expect((await api("GET", "/api/clinic/conversations?limit=0", "boss")).status).toBe(400);
    expect((await api("GET", "/api/clinic/conversations", "bob")).status).toBe(403);
    // B20: a bot's main chat has no starter: nobody's, the admin's included.
    const main = (listed.body.conversations as Array<Record<string, any>>).find((entry) => entry.starter === null);
    expect(main, "the main chat is listed as nobody's").toBeDefined();
    expect((await api("GET", `/api/threads/${main!.threadId}/messages`, "boss")).status).toBe(404);
    expect((await api("GET", `/api/threads/${main!.threadId}/messages`, "ada")).status).toBe(404);
  });

  it("B19, K5 a: a program on this computer reads no one's conversation", async () => {
    const res = await fetch(`${base}/api/threads/${adaNotes}/messages`);
    expect(res.status).toBe(404);
  });

  it("B23-B27, X12, B35: Ada shares with Cy, who then reads, writes and forks it; she removes Cy again", async () => {
    const people = await api("GET", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada");
    expect(people.status, JSON.stringify(people.body)).toBe(200);
    expect(people.body).toMatchObject({ starter: { email: PEOPLE.ada, name: "Ada" }, people: [], mine: true });
    expect((people.body.eligible as Array<{ email: string }>).map((person) => person.email)).toEqual([PEOPLE.bob, PEOPLE.boss, PEOPLE.cy]);
    const shared = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada", { people: [PEOPLE.cy] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.body).toEqual({ people: [{ email: PEOPLE.cy, name: "Cy" }], shared: true });

    const cyCopy = (await tasksOf("cy", bots.notes)).find((task) => task.threadId === adaNotes);
    expect(cyCopy).toMatchObject({ shared: true, sharedWith: { name: "Ada" } });
    expect((await tasksOf("ada", bots.notes)).find((task) => task.threadId === adaNotes)).toMatchObject({ shared: true, sharedWith: { name: "Cy", byYou: true } });
    expect((await replies("cy", adaNotes)).some((line) => String(line.text).includes("kumquat-ada-marker"))).toBe(true);
    await talk("cy", bots.notes, adaNotes, "Cy writes too");
    expect((await api("GET", `/api/threads/${adaNotes}/messages`, "bob")).status).toBe(404);
    // B§3.6: a reader posts, so they may also pick a reply version, compact, and edit their own words (never Ada's).
    const idle = async () => expect(await waitFor(async () => (await tasksOf("ada", bots.notes)).find((task) => task.threadId === adaNotes)?.busy !== true)).toBe(true);
    await idle();
    const lines = await replies("cy", adaNotes);
    const adaLine = lines.find((message) => message.role === "user" && String(message.text).includes("kumquat-ada-marker"))!;
    const cyLine = lines.find((message) => message.role === "user" && message.text === "Cy writes too")!;
    const notHers = await api("POST", `/api/bots/${bots.notes}/messages/${adaLine.id}/edit`, "cy", { threadId: adaNotes, text: "Cy rewrote Ada" });
    expect([notHers.status, notHers.body.error]).toEqual([403, "Only the person who started this conversation can change it."]);
    const version = await api("POST", `/api/bots/${bots.notes}/active-branch`, "cy", { threadId: adaNotes, messageId: lines.at(-1)!.id });
    expect(version.status, JSON.stringify(version.body)).toBe(200);
    const compacted = await api("POST", `/api/bots/${bots.notes}/compact`, "cy", { threadId: adaNotes });
    expect(compacted.status, JSON.stringify(compacted.body)).toBe(202);
    await idle();
    const edited = await api("POST", `/api/bots/${bots.notes}/messages/${cyLine.id}/edit`, "cy", { threadId: adaNotes, text: "Cy writes again" });
    expect(edited.status, JSON.stringify(edited.body)).toBe(202);
    await idle();
    // X12: the share notice is Cy's alone.
    const notices = async (who: Who) => ((await api("GET", "/api/notifications", who)).body.notifications as Array<{ threadId?: string; forPerson?: string }>)
      .filter((entry) => entry.threadId === adaNotes && entry.forPerson);
    expect((await notices("cy")).length).toBe(1);
    expect(await notices("ada")).toEqual([]);
    expect(await notices("bob")).toEqual([]);

    // B24: a reader can't share, rename or delete, but may fork; the fork is theirs.
    const notYours = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "cy", { people: [] });
    expect([notYours.status, notYours.body.errorKey]).toEqual([403, "serverError.share.notYours"]);
    expect((await api("GET", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "cy")).body).toMatchObject({ mine: false, eligible: [] });
    for (const [method, path, body] of [["PATCH", `/api/bots/${bots.notes}/tasks/${adaNotes}`, { title: "Cy's now" }], ["DELETE", `/api/bots/${bots.notes}/tasks/${adaNotes}`]] as const) {
      const refused = await api(method, path, "cy", body);
      expect([refused.status, refused.body.error], method).toEqual([403, "Only the person who started this conversation can change it."]);
    }
    const line = (await replies("cy", adaNotes)).find((message) => message.role === "bot" && message.kind === "text")!;
    const fork = await api("POST", `/api/bots/${bots.notes}/tasks/${adaNotes}/forks`, "cy", { messageId: line.id });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forked = fork.body.task.threadId as string;
    expect(starter(forked)).toBe(key("cy"));
    expect((await api("GET", `/api/threads/${forked}/messages`, "ada")).status).toBe(404);

    // B25
    const stranger = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada", { people: [PEOPLE.cy, "nobody@clinic.example"] });
    expect([stranger.status, stranger.body.errorKey, stranger.body.error]).toEqual([409, "serverError.share.notClinicPerson", "nobody@clinic.example doesn't have an account here."]);
    const herself = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada", { people: [PEOPLE.ada] });
    expect([herself.status, herself.body.errorKey]).toEqual([409, "serverError.share.notClinicPerson"]);
    const tooMany = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada", { people: Array.from({ length: 21 }, (_, index) => `p${index}@clinic.example`) });
    expect([tooMany.status, tooMany.body.error]).toEqual([400, "people must be a list of at most 20 email addresses"]);
    const lockedChat = await open("ada", bots.locked);
    const cantUse = await api("PUT", `/api/bots/${bots.locked}/tasks/${lockedChat}/people`, "ada", { people: [PEOPLE.bob] });
    expect([cantUse.status, cantUse.body.errorKey]).toEqual([409, "serverError.share.cantUse"]);

    // B26: removed, Cy loses it; the conversation keeps the share's own memory layer.
    const removed = await api("PUT", `/api/bots/${bots.notes}/tasks/${adaNotes}/people`, "ada", { people: [] });
    expect(removed.body).toEqual({ people: [], shared: true });
    expect(await threadIds("cy", bots.notes)).not.toContain(adaNotes);
    expect((await api("GET", `/api/threads/${adaNotes}/messages`, "cy")).status).toBe(404);
    await talk("ada", bots.notes, adaNotes, "after Cy left");
    const layers = readdirSync(join(data, "workspaces"));
    expect(layers).toContain(`${bots.notes}--member-${shareKey(adaNotes)}`);

    // B35: the audit row names the people by address, the conversation by id and its bot, never its title.
    const rows = readdirSync(join(data, "admin-activity")).flatMap((file) => readFileSync(join(data, "admin-activity", file), "utf8").trim().split("\n"))
      .map((line) => JSON.parse(line) as Record<string, any>).filter((row) => row.action === "conversation.share");
    expect(rows[0]).toMatchObject({ category: "conversation", target: { kind: "conversation", id: adaNotes, name: "Notes" }, changed: [bots.notes],
      before: { people: [] }, after: { people: [PEOPLE.cy] }, actor: { kind: "session", email: PEOPLE.ada } });
    expect(rows.at(-1)).toMatchObject({ before: { people: [PEOPLE.cy] }, after: { people: [] } });
  }, 120_000);

  it("B35: export and delete (single and bulk) each write one conversation.* row with the bot's name, never the title", async () => {
    const exported = await fetch(`${base}/api/threads/${adaNotes}/export`, { headers: { authorization: `Bearer ${tokens.ada}` } });
    expect(exported.status).toBe(200);
    await exported.text();
    const one = await open("ada", bots.helper), bulk = await open("ada", bots.helper);
    expect((await api("DELETE", `/api/bots/${bots.helper}/tasks/${one}`, "ada")).status).toBe(200);
    const deleted = await api("POST", `/api/bots/${bots.helper}/tasks/delete`, "ada", { threadIds: [bulk] });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    const rows = await waitFor(async () => {
      const all = readdirSync(join(data, "admin-activity")).flatMap((file) => readFileSync(join(data, "admin-activity", file), "utf8").trim().split("\n"))
        .map((line) => JSON.parse(line) as Record<string, any>).filter((row) => row.action === "conversation.export" || row.action === "conversation.delete");
      return all.length >= 3 ? all : null;
    }, 5_000);
    expect(rows!.map((row) => [row.category, row.action, row.target, row.actor?.email])).toEqual([
      ["conversation", "conversation.export", { kind: "conversation", id: adaNotes, name: "Notes" }, PEOPLE.ada],
      ["conversation", "conversation.delete", { kind: "conversation", id: one, name: "Helper" }, PEOPLE.ada],
      ["conversation", "conversation.delete", { kind: "conversation", id: bulk, name: "Helper" }, PEOPLE.ada],
    ]);
  });

  it("K19: a room is not a private conversation: its admin renames it and changes its bulletin", async () => {
    const made = await api("POST", "/api/groups", "boss", { name: "Front desk", memberIds: [bots.notes], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots.notes } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group.id as string;
    for (const patch of [{ name: "Reception" }, { bulletin: "Opening hours 8-6" }]) {
      const changed = await api("PATCH", `/api/groups/${room}`, "boss", patch);
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    }
  });

  it("B21, X5: only the starter and its readers answer a card; Bob and the admin never reach it", async () => {
    const chat = await open("ada", bots.desk);
    const sent = await api("POST", `/api/bots/${bots.desk}/messages`, "ada", { text: "run it", threadId: chat });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const card = await openCard("ada", chat);
    expect(card, log.slice(-3_000)).not.toBeNull();
    const requestId = card!.card.requestId as string;
    for (const who of ["bob", "boss"] as const) {
      for (const [path, body] of [
        [`/api/threads/${chat}/respond`, { requestId, behavior: "allow" }],
        [`/api/bots/${bots.desk}/respond`, { requestId, behavior: "allow", threadId: chat }],
        [`/api/threads/${chat}/undo`, { requestId }],
      ] as const) {
        const refused = await api("POST", path, who, body);
        expect([refused.status, refused.body.error], `${who} ${path}`).toEqual([404, NO_SUCH]);
      }
    }
    // A first share would move the conversation into its own audience under a running turn.
    const busy = await api("PUT", `/api/bots/${bots.desk}/tasks/${chat}/people`, "ada", { people: [PEOPLE.cy] });
    expect([busy.status, busy.body.errorKey]).toEqual([409, "serverError.share.busy"]);
    const answered = await api("POST", `/api/threads/${chat}/respond`, "ada", { requestId, behavior: "allow" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const idle = await waitFor(async () => (await tasksOf("ada", bots.desk)).find((task) => task.threadId === chat)?.busy !== true);
    expect(idle).toBe(true);
    const shared = await waitFor(async () => (await api("PUT", `/api/bots/${bots.desk}/tasks/${chat}/people`, "ada", { people: [PEOPLE.cy] })).status === 200);
    expect(shared).toBe(true);
    const again = await api("POST", `/api/bots/${bots.desk}/messages`, "ada", { text: "run it again", threadId: chat });
    expect(again.status).toBe(202);
    const next = await waitFor(async () => (await replies("cy", chat)).find((line) => line.kind === "options" && line.card?.requestId && line.card.requestId !== requestId && !line.card.answered) ?? null);
    expect(next, log.slice(-3_000)).not.toBeNull();
    const refused = await api("POST", `/api/threads/${chat}/respond`, "bob", { requestId: next!.card.requestId, behavior: "allow" });
    expect(refused.status).toBe(404);
    const reader = await api("POST", `/api/bots/${bots.desk}/respond`, "cy", { requestId: next!.card.requestId, behavior: "deny", threadId: chat });
    expect(reader.status, JSON.stringify(reader.body)).toBe(200);
  }, 120_000);

  it("B29: About you is each person's own; the server's profile is untouched", async () => {
    const saved = await api("PUT", "/api/me", "ada", { aboutMe: "Ada prefers mornings." });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).not.toHaveProperty("team");
    expect((await api("GET", "/api/config", "ada")).body.profile).toMatchObject({ email: PEOPLE.ada, aboutMe: "Ada prefers mornings." });
    expect((await api("GET", "/api/me", "ada")).body).toMatchObject({ email: PEOPLE.ada, aboutMe: "Ada prefers mornings." });
    expect((await api("GET", "/api/config", "bob")).body.profile.aboutMe).toBe("");
    // An admin's Settings → Profile is their own too, never the server's.
    expect((await api("PATCH", "/api/config", "boss", { profile: { aboutMe: "Boss runs the rota." } })).status).toBe(200);
    expect((await api("GET", "/api/config", "boss")).body.profile.aboutMe).toBe("Boss runs the rota.");
    expect((await api("GET", "/api/config", "ada")).body.profile.aboutMe).toBe("Ada prefers mornings.");
    expect(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).profile.aboutMe).toBe("The server's own notes.");
  });

  it("B30, X11: each person reads their own memory layer; a layer is no bot's id; the server-wide learned facts are no one's", async () => {
    expect((await api("GET", `/api/bots/${bots.notes}/memory/mine`, "ada")).status).toBe(200);
    expect((await api("GET", `/api/bots/${bots.notes}--member-${key("ada")}/memory`, "boss")).status).toBe(404);
    expect((await api("GET", "/api/profile/learned", "boss")).body).toEqual({ learned: [] });
    expect((await api("POST", "/api/profile/learned/abc/remove", "boss", {})).status).toBe(404);
  });

  it("X4: a routine made in Ada's conversation is hers alone, and so is its run's conversation", async () => {
    const chat = await open("ada", bots.helper);
    const made = await api("POST", "/api/routines", "ada", { name: "Ada's digest", prompt: "Sum up my day", botId: bots.helper,
      schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 }, resultsThreadId: chat });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.routine.id as string;
    const listed = async (who: Who) => ((await api("GET", "/api/routines", who)).body.routines as Array<{ id: string }>).some((routine) => routine.id === id);
    expect(await listed("ada")).toBe(true);
    expect(await listed("bob")).toBe(false);
    expect(await listed("boss")).toBe(false);
    expect((await api("POST", `/api/routines/${id}/run`, "bob")).status).toBe(404);
    const ran = await api("POST", `/api/routines/${id}/run`, "ada");
    expect(ran.status, JSON.stringify(ran.body)).toBeLessThan(300);
    const runThread = await waitFor(async () => {
      const runs = (await api("GET", "/api/routines", "ada")).body.runs as Array<{ routineId: string; threadId?: string }>;
      return runs.find((run) => run.routineId === id && run.threadId)?.threadId ?? null;
    });
    expect(runThread).not.toBeNull();
    expect(starter(runThread!)).toBe(key("ada"));
    expect((await api("GET", `/api/threads/${runThread}/messages`, "bob")).status).toBe(404);
  }, 60_000);

  it("B32: a bot's hand-on from Ada's conversation opens one that is Ada's alone", async () => {
    const chat = await open("ada", bots.notes);
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bots.notes, threadId: chat }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const opened = await fetch(`${base}/api/internal/threads`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ toBotId: bots.helper, title: "Ada's job", message: "Look into it" }) });
    const body = await opened.json() as { receipts?: Array<{ threadId: string }> };
    expect(opened.status, JSON.stringify(body)).toBe(200);
    const childThread = body.receipts![0]!.threadId;
    expect(starter(childThread)).toBe(key("ada"));
    expect(await threadIds("ada", bots.helper)).toContain(childThread);
    expect(await threadIds("bob", bots.helper)).not.toContain(childThread);
    expect((await api("GET", `/api/threads/${childThread}/messages`, "bob")).status).toBe(404);
  }, 60_000);
});
