// The fake ACP CLI in "permission" mode (every turn asks to run `echo hi`), and an email sign-in list naming one admin and
// two members whose sessions are issued before boot. With the clinic's owner that is a clinic server several people sign
// in to, where each conversation is its starter's and its readers' alone (B§3.9, K37): nobody else, an admin or the
// owner included, reads it or answers its cards, and a conversation nobody started (a bot's main chat) is nobody's.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CLOUD_NOBODY_KEY } from "./cloud-sharing.ts";
import type { DecisionRow } from "./decision-log.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const PORT = workerPort(28800, 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");
const BOSS = "boss@example.test";
const ADA = "ada@example.test";
const BOB = "bob@example.test";
const OWNER = "owner@example.test";
const CAPABILITY_KEY = "card-answerers-fixture-capability";

let child: ChildProcess;
let home: string;
let log = "";
const tokens: Record<string, string> = {};
const sessionIds: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, as?: string): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

async function start(env: NodeJS.ProcessEnv = {}) {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(PORT + 1),
      OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (c) => (log += c));
  child.stderr!.on("data", (c) => (log += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {
    }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function waitFor<T>(read: () => Promise<T | null | undefined>, ms = 30_000): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const openCard = (threadId: string, as = BOSS) => waitFor(async () => {
  const { body } = await api("GET", `/api/threads/${threadId}/messages`, undefined, as);
  return (body.messages ?? []).find((m: any) => m.kind === "options" && m.card?.requestId && !m.card.answered) ?? null;
});
const settledCard = (threadId: string, requestId: string, as = BOSS) => waitFor(async () => {
  const { body } = await api("GET", `/api/threads/${threadId}/messages`, undefined, as);
  return (body.messages ?? []).find((m: any) => m.card?.requestId === requestId && m.card.answeredBy) ?? null;
});
/** The decision log as the server wrote it: an admin's copy of a row from someone else's conversation leaves out what it
 * decided on (host/private-records.ts), and only admins read it. */
const decision = (requestId: string, kind: DecisionRow["decision"], ms?: number) => waitFor(async () => {
  const dir = join(home, ".openmausbot", "decisions");
  const rows = (existsSync(dir) ? readdirSync(dir) : []).flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as DecisionRow));
  return rows.find((row) => row.requestId === requestId && row.decision === kind) ?? null;
}, ms);

async function makeBot(name: string) {
  const created = await api("POST", "/api/bots", { name }, BOSS);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  // On Ask, so the fake engine's permission request becomes a card.
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId: "grok", model: "fake-model" }, approvalMode: "ask" }, BOSS);
  expect(patched.status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function cardFrom(bot: { id: string }, threadId: string, sender?: string, reader = sender ?? BOSS) {
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId }, sender);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  const card = await openCard(threadId, reader);
  expect(card, `no approval card appeared:\n${log.slice(-2_000)}`).not.toBeNull();
  return card.card.requestId as string;
}

/** A clinic server's own conversation, opened by `as` (its starter). */
async function ownChat(bot: { id: string }, as: string, title = "Own chat"): Promise<string> {
  const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title, select: false }, as);
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  return task.body.task.threadId as string;
}
/** Who else asks gets what a conversation that does not exist gets (B§3.6): nothing says it is there. */
const hidden = { status: 404, body: { error: "no such conversation" } };

posixOnly("who may answer a card on a shared workspace", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-card-answerers-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS], members: [ADA, BOB] },
      instances: { grok: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission" }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    // The clinic's owner is a person now: loopback on a server several people sign in to is a service, never the owner.
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    people.create({ email: OWNER, role: "owner" });
    people.close();
    const role = (email: string) => (email === BOSS || email === OWNER ? ["admin", "client"] as const : ["client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, ADA, BOB, OWNER]) {
      const issued = registry.issue({ label: `${email.split("@")[0]}'s laptop`, email, scopes: [...role(email)] });
      tokens[email] = issued.token;
      sessionIds[email] = issued.session.id;
    }
    registry.close(); // a clean close keeps account sessions across the server's boot
    await start();
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("lets the member who sent the request answer it, and no other member", async () => {
    const bot = await makeBot("Requested");
    // The bot's main chat is nobody's here: Ada asks in a conversation of her own.
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId: bot.threadId }, ADA))).toMatchObject(hidden);
    const threadId = await ownChat(bot, ADA);
    const requestId = await cardFrom(bot, threadId, ADA);

    for (const [path, body] of [
      [`/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }],
      [`/api/threads/${threadId}/respond`, { requestId, behavior: "deny" }],
      [`/api/bots/${bot.id}/respond`, { requestId, behavior: "allow", threadId }],
    ] as const) {
      const refused = await api("POST", path, body, BOB);
      expect(refused, path).toMatchObject(hidden);
    }
    expect((await openCard(threadId, ADA))?.card.requestId).toBe(requestId);

    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }, ADA);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.outcome).not.toBe("unavailable");
    const row = await decision(requestId, "user-approved");
    expect(row?.actor).toEqual({ kind: "session", sessionId: sessionIds[ADA], label: "ada's laptop", email: ADA });
    expect((await settledCard(threadId, requestId, ADA))?.card.answeredBy).toEqual({ kind: "session", name: ADA, person: expect.stringMatching(/^p_/u) });
  }, 90_000);

  it("lets a member answer any card on a thread they started", async () => {
    const bot = await makeBot("Started");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Bob's thread" }, BOB);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    expect(JSON.stringify(task.body)).not.toContain("startedBy");
    // Only an admin makes a group chat on a clinic server (K19); Bob opens his own conversation in the admin's room.
    const refusedRoom = await api("POST", "/api/groups", { memberIds: [bot.id], name: "Bob's room" }, BOB);
    expect([refusedRoom.status, refusedRoom.body.code]).toEqual([403, "rooms_admin_only"]);
    const room = await api("POST", "/api/groups", { memberIds: [bot.id], name: "Bob's room" }, BOSS);
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const roomTask = await api("POST", `/api/groups/${room.body.group.id}/tasks`, { title: "Bob's room thread" }, BOB);
    expect(roomTask.status, JSON.stringify(roomTask.body)).toBe(201);
    expect(JSON.stringify(roomTask.body)).not.toContain("startedBy");
    expect(JSON.stringify((await api("GET", "/api/bots?messages=0", undefined, BOB)).body)).not.toContain("startedBy");
    // Ada writes in Bob's conversation only once he shares it with her (B§3.7).
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId }, ADA))).toMatchObject(hidden);
    expect((await api("PUT", `/api/bots/${bot.id}/tasks/${threadId}/people`, { people: [ADA] }, BOB)).status).toBe(200);
    const requestId = await cardFrom(bot, threadId, ADA);
    const answered = await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "deny", threadId }, BOB);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await decision(requestId, "user-denied"))?.actor).toMatchObject({ kind: "session", email: BOB });
  }, 90_000);

  it("follows a thread a bot opened for a member back to that member", async () => {
    const opener = await makeBot("Opener");
    const helper = await makeBot("Helper");
    const sourceThread = await ownChat(opener, ADA);
    const source = await cardFrom(opener, sourceThread, ADA);
    // The opener, mid-way through Ada's request, hands work to a teammate in
    // a fresh thread (the threads route: coordinate_bots with thread "new",
    // an assignment on the job runtime, opened for the same person).
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: opener.id, threadId: sourceThread }),
    });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const opened = await fetch(`${BASE}/api/internal/threads`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ toBotId: helper.id, title: "Helper job", message: "run it" }),
    });
    const openedBody = await opened.json() as { receipts: Array<{ threadId: string; outcome: string }> };
    expect(opened.status, JSON.stringify(openedBody)).toBe(200);
    expect(openedBody.receipts[0]).toMatchObject({ outcome: "queued", threadId: expect.any(String) });
    const helperThreadId = openedBody.receipts[0]!.threadId;
    expect((await api("POST", `/api/threads/${sourceThread}/respond`, { requestId: source, behavior: "allow" }, ADA)).status).toBe(200);
    const delegated = await openCard(helperThreadId, ADA);
    expect(delegated, `the handoff never asked:\n${log.slice(-2_000)}`).not.toBeNull();
    const requestId = delegated.card.requestId as string;
    const refused = await api("POST", `/api/threads/${helperThreadId}/respond`, { requestId, behavior: "allow" }, BOB);
    expect(refused).toMatchObject(hidden);
    expect((await api("POST", `/api/threads/${helperThreadId}/respond`, { requestId, behavior: "allow" }, ADA)).status).toBe(200);
    expect((await decision(requestId, "user-approved"))?.actor).toMatchObject({ kind: "session", email: ADA });
  }, 90_000);

  it("lets only who may answer in a member's chat answer the copy of a run's card there", async () => {
    const bot = await makeBot("Reported");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Bob's chat" }, BOB);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    // Only Bob names his own chat (an admin's routine can't: it is hidden from them, B§3.6), so the routine is his.
    const named = { name: "Inbox watch", prompt: "run it", botId: bot.id, enabled: false, resultsThreadId: threadId,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } };
    expect(await api("POST", "/api/routines", named, BOSS)).toMatchObject(hidden);
    const routine = await api("POST", "/api/routines", named, BOB);
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, undefined, BOB)).status).toBe(201);
    const copy = await openCard(threadId, BOB);
    expect(copy, `the run's card was never copied into Bob's chat:\n${log.slice(-2_000)}`).toMatchObject({ automation: { name: "Inbox watch" } });
    const requestId = copy.card.requestId as string;

    for (const [path, body] of [
      [`/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }],
      [`/api/bots/${bot.id}/respond`, { requestId, behavior: "allow", threadId }],
    ] as const) {
      const refused = await api("POST", path, body, ADA);
      expect(refused, path).toMatchObject(hidden);
    }
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }, BOB);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await decision(requestId, "user-approved"))?.actor).toMatchObject({ kind: "session", email: BOB });
    expect((await settledCard(copy.automation.executionThreadId, requestId, BOB))?.card.answeredBy).toEqual({ kind: "session", name: BOB, person: expect.stringMatching(/^p_/u) });
  }, 90_000);

  it("lets nobody answer a card in a conversation nobody started (B21): it is nobody's to read", async () => {
    const bot = await makeBot("Unnamed");
    // A message from any signed-in person names them, and a session-less send is a service's (refused on this server). A
    // routine's run, started by an admin, is the conversation no person began.
    const routine = await api("POST", "/api/routines", {
      name: "Unnamed run", prompt: "run it", botId: bot.id, enabled: false, resultsThreadId: null,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    }, BOSS);
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    const run = await api("POST", `/api/routines/${routine.body.routine.id}/run`, undefined, BOSS);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    // Read where no session can: the run's conversation (a routine of the bot's shared place) has the nobody marker as
    // its starter (K6), so it is hidden from everyone who signs in, the admin who ran it included.
    const found = await waitFor(async () => {
      const db = new DatabaseSync(join(home, ".openmausbot", "messages.db"));
      try {
        const row = db.prepare("SELECT m.thread_id AS threadId, m.json FROM messages m JOIN conversation_people p ON p.thread_id = m.thread_id AND p.role = 'starter' WHERE p.person = ? AND m.kind = 'options' ORDER BY m.at DESC")
          .get(CLOUD_NOBODY_KEY) as { threadId: string; json: string } | undefined;
        const requestId = row ? (JSON.parse(row.json) as { card?: { requestId?: string } }).card?.requestId : undefined;
        return row && requestId ? { threadId: row.threadId, requestId } : null;
      } finally {
        db.close();
      }
    });
    expect(found, `the run never asked:\n${log.slice(-2_000)}`).not.toBeNull();
    const { threadId, requestId } = found!;
    for (const who of [BOB, BOSS, OWNER]) {
      expect(await api("GET", `/api/threads/${threadId}/messages`, undefined, who), who).toMatchObject(hidden);
      expect(await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }, who), who).toMatchObject(hidden);
    }
    expect(await decision(requestId, "user-approved", 2_000)).toBeNull();
  }, 90_000);

  it("lets neither an admin nor the clinic's owner answer someone else's card (K37); its person answers it", async () => {
    const bot = await makeBot("Anyone");
    const adas = await ownChat(bot, ADA);
    const first = await cardFrom(bot, adas, ADA);
    expect(await api("POST", `/api/threads/${adas}/respond`, { requestId: first, behavior: "allow" }, BOSS)).toMatchObject(hidden);
    expect(await api("POST", `/api/threads/${adas}/respond`, { requestId: first, behavior: "allow" }, OWNER)).toMatchObject(hidden);
    expect((await api("POST", `/api/threads/${adas}/respond`, { requestId: first, behavior: "allow" }, ADA)).status).toBe(200);
    expect((await decision(first, "user-approved"))?.actor).toMatchObject({ kind: "session", email: ADA });
    expect((await settledCard(adas, first, ADA))?.card.answeredBy).toEqual({ kind: "session", name: ADA, person: expect.stringMatching(/^p_/u) });

    const bobs = await ownChat(bot, BOB);
    const second = await cardFrom(bot, bobs, BOB);
    expect(await api("POST", `/api/threads/${bobs}/respond`, { requestId: second, behavior: "deny" }, OWNER)).toMatchObject(hidden);
    expect((await api("POST", `/api/threads/${bobs}/respond`, { requestId: second, behavior: "deny" }, BOB)).status).toBe(200);
    expect((await decision(second, "user-denied"))?.actor).toMatchObject({ kind: "session", email: BOB });
    expect((await settledCard(bobs, second, BOB))?.card.answeredBy).toEqual({ kind: "session", name: BOB, person: expect.stringMatching(/^p_/u) });
  }, 90_000);

  it("lets whoever may answer a card undo its receipt, and no other member", async () => {
    const bot = await makeBot("Undone");
    const propose = async (threadId: string) => {
      const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
        method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY },
        body: JSON.stringify({ botId: bot.id, threadId }),
      });
      const { token } = await minted.json() as { token: string };
      const proposed = await fetch(`${BASE}/api/internal/profile-requests`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, changes: { title: "Scout" }, reason: "asked" }),
      });
      return await proposed.json() as { requestId: string; state: string };
    };
    // A setup change asked for in a staff member's conversation waits for an admin on a clinic server (C§3.5, F9).
    const bobs = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Bob's thread" }, BOB);
    expect(bobs.status).toBe(201);
    expect((await propose(bobs.body.task.threadId as string)).state).toBe("pending");
    // In an admin's it applies on its own; its answerers (the admin, and readers who may approve setup) undo it.
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Boss's thread" }, BOSS);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    const applied = await propose(threadId);
    expect(applied.state, JSON.stringify(applied)).toBe("applied");
    expect((await api("PUT", `/api/bots/${bot.id}/tasks/${threadId}/people`, { people: [BOB] }, BOSS)).status).toBe(200);

    const refused = await api("POST", `/api/threads/${threadId}/undo`, { requestId: applied.requestId }, ADA);
    expect(refused).toMatchObject(hidden);
    const reader = await api("POST", `/api/threads/${threadId}/undo`, { requestId: applied.requestId }, BOB);
    // General has no head (head-bots.ts headsBot): the refusal names only who can approve.
    expect([reader.status, reader.body.error]).toEqual([403, "Only an admin can approve this. Share this conversation with an admin to ask."]);
    const undone = await api("POST", `/api/threads/${threadId}/undo`, { requestId: applied.requestId }, BOSS);
    expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { ok: true, undone: true } });
    expect((await api("GET", "/api/bots?messages=0", undefined, BOSS)).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).title).toBe("");
  }, 90_000);

  it("lets a session-less local service neither answer nor start anything on a shared clinic server", async () => {
    const bot = await makeBot("Serviced");
    await waitForExit(child, { signal: "SIGTERM" });
    await start({ OMB_LOOPBACK_TRUST: "service" });
    expect(log).toContain("local requests: service trust (OMB_LOOPBACK_TRUST)");
    const threadId = await ownChat(bot, ADA);
    const requestId = await cardFrom(bot, threadId, ADA);

    // K5(c) and X2: the conversation-changing routes refuse a session-less service with 403 service_refused, a decline too.
    const approve = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" });
    expect([approve.status, approve.body.code]).toEqual([403, "service_refused"]);
    expect(approve.body.error).toMatch(/Programs on this computer can't start or change conversations/);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" })).status).toBe(403);
    expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { allowKey: "shell:echo" })).status).toBe(403);
    expect((await api("POST", `/api/threads/${threadId}/undo`, { requestId })).status).toBe(403);
    expect((await openCard(threadId, ADA))?.card.requestId).toBe(requestId);

    const decline = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "deny" });
    expect([decline.status, decline.body.code]).toEqual([403, "service_refused"]);
    expect((await openCard(threadId, ADA))?.card.requestId).toBe(requestId);

    // A Slack-shaped request (the worker opens the thread and sends through the guarded route) is refused the same way.
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Slack · C1 · 1.0" });
    expect([task.status, task.body.code]).toEqual([403, "service_refused"]);
    const guarded = await api("POST", `/api/bots/${bot.id}/messages/guarded`, { threadId, text: "run it", sendId: "slackjob_card_answerers_1", expectedActiveLeafId: null });
    expect([guarded.status, guarded.body.code]).toEqual([403, "service_refused"]);

    // A person who signs in still answers it.
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "deny" }, ADA);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  }, 90_000);
});

// The same requests on a server one person uses behave as they always did (spec X2, last sentence): a chat-only
// paired device does not make a clinic (K1 counts people and sign-in lists), so a service is still a service there.
posixOnly("a session-less local service on a one-person server", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-card-answerers-solo-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: { grok: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission" }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    const registry = new SessionRegistry({ file: join(data, "sessions.json") });
    tokens[BOSS] = registry.issue({ label: "the one person's laptop", scopes: ["admin", "client"] }).token;
    tokens[ADA] = registry.issue({ label: "a paired phone", scopes: ["client"] }).token;
    registry.close();
    log = "";
    await start({ OMB_LOOPBACK_TRUST: "service" });
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("lets a session-less local service decline but never approve under service trust", async () => {
    const bot = await makeBot("Serviced");
    expect(log).toContain("local requests: service trust (OMB_LOOPBACK_TRUST)");
    const requestId = await cardFrom(bot, bot.threadId, BOSS);

    const approve = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "allow" });
    expect(approve.status).toBe(403);
    expect(approve.body.error).toMatch(/can only decline/);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" })).status).toBe(403);
    expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { allowKey: "shell:echo" })).status).toBe(403);
    expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId })).status).toBe(403);
    expect((await openCard(bot.threadId))?.card.requestId).toBe(requestId);

    const decline = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "deny" });
    expect(decline.status, JSON.stringify(decline.body)).toBe(200);
    expect((await decision(requestId, "user-denied"))?.actor).toEqual({ kind: "worker" });
    expect((await settledCard(bot.threadId, requestId))?.card.answeredBy).toEqual({ kind: "worker" });

    // A Slack-shaped request: the worker opens the thread and sends through
    // the guarded route, so no person can be named. Any member may approve it
    // in OpenMausBot, as before; nothing waits on an admin.
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Slack · C1 · 1.0" });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    const threadId = task.body.task.threadId as string;
    const page = await api("GET", `/api/threads/${threadId}/messages?limit=0`);
    const guarded = await api("POST", `/api/bots/${bot.id}/messages/guarded`, {
      threadId, text: "run it", sendId: "slackjob_card_answerers_1", expectedActiveLeafId: page.body.activeLeafId ?? null,
    });
    expect(guarded.status, JSON.stringify(guarded.body)).toBe(202);
    const slackCard = await openCard(threadId);
    expect(slackCard).not.toBeNull();
    const approved = await api("POST", `/api/threads/${threadId}/respond`, { requestId: slackCard.card.requestId, behavior: "allow" }, ADA);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  }, 90_000);
});
