// B1 on a real server with a throwaway data folder: who started each conversation lives in messages.db, thread-starters.json
// comes in once and stays byte for byte (X10), a deleted conversation's people go with it, the first switch to a shared
// clinic server runs once without a restart (B10, K43), and from then on a starter that can't be saved fails the
// conversation's create instead of leaving it nobody's (a one-person server logs it and carries on, as before).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runPeopleCommand } from "./cli-people.ts";
import { createConversationPeople } from "./conversation-people.ts";
import { hashPassword } from "./password-hash.ts";
import { personKey } from "./person-key.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const OWNER = "owner@clinic.example";
const STAFF = "staff@clinic.example";
const LEGACY = JSON.stringify({ "legacy-thread": personKey({ id: "", email: OWNER }), "bad id!": personKey({ id: "", email: OWNER }) }) + "\n";
const CAPABILITY_KEY = "conversation-people-capability-key-0123456789";
const SWITCHED = /private conversations: on — \d+ conversation\(s\) have a recorded starter; \d+ have none and are now visible to nobody/g;

posixOnly("B1: conversation people on a real server", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let data = "";
  let log = "";
  const tokens: Record<string, string> = {};
  let botId = "";
  let kept = "";

  const api = async (method: string, path: string, as: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), authorization: `Bearer ${tokens[as]}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const signIn = async (who: string, email: string) => {
    const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: email, password: PASSWORD, label: who }) });
    expect(res.status, log.slice(-2_000)).toBe(200);
    tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  };
  const messages = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  const starter = (threadId: string) => messages((db) => createConversationPeople({ sql: (text) => db.prepare(text) }).get(threadId));
  const unsaveable = (on: boolean) => messages((db) => db.exec(on
    ? "CREATE TRIGGER no_starters BEFORE INSERT ON conversation_people BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    : "DROP TRIGGER no_starters"));
  const tasks = async () => ((await api("GET", "/api/bots", "owner")).body.bots.find((bot: { id: string }) => bot.id === botId).tasks as Array<{ threadId: string }>).map((task) => task.threadId);
  const waitFor = async (done: () => boolean, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 150));
    return done();
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-conversation-people-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "thread-starters.json"), LEGACY);
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    people.create({ email: OWNER, role: "owner", passwordHash: await hashPassword(PASSWORD, { logN: 14 }) });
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
    await signIn("owner", OWNER);
    const bot = await api("POST", "/api/bots", "owner", { name: "Desk" });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
    botId = bot.body.bot.id;
  }, 60_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("X10: imports thread-starters.json at start, valid rows only, and leaves the file byte for byte", () => {
    expect(starter("legacy-thread")).toBe(personKey({ id: "", email: OWNER }));
    expect(starter("bad id!")).toBeUndefined();
    expect(readFileSync(join(data, "thread-starters.json"), "utf8")).toBe(LEGACY);
    expect(messages((db) => db.prepare("SELECT key FROM privacy_meta").all())).toEqual([{ key: "starters_imported" }]);
  });

  it("records who started a conversation, and forgets them when it is deleted", async () => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, "owner", {});
    expect(made.status).toBe(201);
    expect(starter(made.body.task.threadId)).toBe(personKey({ id: "", email: OWNER }));
    expect((await api("DELETE", `/api/bots/${botId}/tasks/${made.body.task.threadId}`, "owner")).status).toBe(200);
    expect(starter(made.body.task.threadId)).toBeUndefined();
  });

  it("on a one-person server, a starter that can't be saved is logged and the conversation is kept, as before", async () => {
    unsaveable(true);
    try {
      const made = await api("POST", `/api/bots/${botId}/tasks`, "owner", {});
      expect(made.status).toBe(201);
      kept = made.body.task.threadId;
      expect(await tasks()).toContain(kept);
      expect(log).toMatch(/could not record who started/);
    } finally {
      unsaveable(false);
    }
    expect(log.match(SWITCHED)).toBeNull();
  });

  it("B10, K43: the second person makes it a clinic server once, without a restart; every event stream closes", async () => {
    const stream = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${tokens.owner}`, accept: "text/event-stream" } });
    expect(stream.status).toBe(200);
    const ended = (async () => {
      const reader = stream.body!.getReader();
      while (!(await reader.read()).done) { /* frames */ }
      return true;
    })();
    const io = { log: () => {}, error: () => {}, interactive: false, ask: async () => "", secret: async () => PASSWORD, piped: async () => PASSWORD };
    const saved = process.env.OMB_DATA_DIR;
    try {
      expect(await runPeopleCommand(["people", "add", STAFF, "--data-dir", data], io)).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.OMB_DATA_DIR;
      else process.env.OMB_DATA_DIR = saved;
    }
    expect(await waitFor(() => (log.match(SWITCHED) ?? []).length > 0), log.slice(-2_000)).toBe(true);
    expect(await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve(false), 10_000))])).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(log.match(SWITCHED)).toHaveLength(1);
    expect(starter(kept)).toBeUndefined();
  });

  it("on a clinic server, a starter that can't be saved fails the create, and the conversation is not kept", async () => {
    const before = await tasks();
    unsaveable(true);
    try {
      const refused = await api("POST", `/api/bots/${botId}/tasks`, "owner", {});
      expect([refused.status, refused.body.errorKey, refused.body.error]).toEqual([500, "serverError.conversation.notRecorded", "Couldn't start this conversation. Try again."]);
    } finally {
      unsaveable(false);
    }
    expect(await tasks()).toEqual(before);
    // The same for a thread a bot opens for a teammate (the delegate tool's thread=new): no SQLite text reaches the bot.
    const mate = await api("POST", "/api/bots", "owner", { name: "Mate" });
    expect(mate.status, JSON.stringify(mate.body)).toBe(201);
    const mateTasks = async () => ((await api("GET", "/api/bots", "owner")).body.bots.find((bot: { id: string }) => bot.id === mate.body.bot.id).tasks as Array<{ threadId: string }>).map((task) => task.threadId);
    const mateBefore = await mateTasks();
    const source = (await api("POST", `/api/bots/${botId}/tasks`, "owner", {})).body.task.threadId as string;
    expect(starter(source)).toBe(personKey({ id: "", email: OWNER }));
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId: source }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    unsaveable(true);
    try {
      const res = await fetch(`${base}/api/internal/coordinate-bots?fromBotId=${botId}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: botId, fromThreadId: source, botIds: [mate.body.bot.id], message: "Please check this.", reply: "none", thread: "new" }) });
      const body = await res.json() as { error?: string; errorKey?: string };
      expect([res.status, body.errorKey, body.error], JSON.stringify(body)).toEqual([500, "serverError.conversation.notRecorded", "Couldn't start this conversation. Try again."]);
    } finally {
      unsaveable(false);
    }
    expect(await mateTasks()).toEqual(mateBefore);
    const made = await api("POST", `/api/bots/${botId}/tasks`, "owner", {});
    expect(made.status).toBe(201);
    expect(starter(made.body.task.threadId)).toBe(personKey({ id: "", email: OWNER }));
  });
});
