// C2 on a real server with a throwaway data folder: a clinic server several people sign in to, with departments Front
// Desk and Billing, an owner, an admin and three staff (Ada in Front Desk, Bob in Billing, Cy in both), password accounts
// and the fake ACP CLI (Ledger asks before every command, the others just answer). Staff see General's bots and their own
// departments' only (C13, C14); a change to a department's people takes effect at once, and what a person started stays
// theirs to read (C15, the own-thread exception). A bot hands work on only to a bot the person it works for can use
// (G3): never past their wall, and with nobody proven behind it only to General's bots. Work handed on while they could
// use that bot stays theirs to read and answer from Needs-you (K31), and work handed on from a shared conversation is
// answered by that conversation's people (the B2 escalation).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { defaultCapabilityConfig } from "../shared/agent-platform.ts";
import { createConversationPeople } from "./conversation-people.ts";
import { shareKey } from "./host/conversation-shares.ts";
import { hashPassword } from "./password-hash.ts";
import { personKey } from "./person-key.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { sectionsFileFor } from "./section-context.ts";
import { createTeamRoles } from "./team-roles.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CAPABILITY_KEY = "department-walls-capability-0123456";
const PEOPLE = { olga: "olga@clinic.example", boss: "boss@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example", cy: "cy@clinic.example", hana: "hana@clinic.example" } as const;
type Who = keyof typeof PEOPLE;
const key = (who: Who) => personKey({ id: "", email: PEOPLE[who] });

posixOnly("C2: department walls on a clinic server", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let data = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  const bots: Record<"chief" | "asker" | "desk" | "ledger" | "till", { id: string; threadId: string }> = {} as never;

  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 30_000): Promise<T | null> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  const starter = (threadId: string) => {
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      return createConversationPeople({ sql: (text) => db.prepare(text) }).get(threadId);
    } finally {
      db.close();
    }
  };
  /** The bots of this fixture a person's list holds (the server's own Clinicle Intelligence is in General as well). */
  const botIds = async (who: Who) => {
    const made = new Set(Object.values(bots).map((bot) => bot.id));
    return ((await api("GET", "/api/bots?messages=0", who)).body.bots as Array<{ id: string }>).map((bot) => bot.id).filter((id) => made.has(id)).sort();
  };
  const replies = async (who: Who, threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`, who)).body.messages ?? []) as Array<Record<string, any>>;
  const open = async (who: Who, botId: string) => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, who, { select: false });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.task.threadId as string;
  };
  const talk = async (who: Who, botId: string, threadId: string, text: string) => {
    const sent = await api("POST", `/api/bots/${botId}/messages`, who, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(await waitFor(async () => (await replies(who, threadId)).some((line) => line.role === "bot" && line.kind === "text")), log.slice(-3_000)).toBe(true);
  };
  /** A bot's hand-on from `threadId` (as coordinate_bots does) with nobody proven behind it, as the server answered it. */
  const tryHandOn = async (from: { id: string }, threadId: string, to: { id: string }, message: string) => {
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: from.id, threadId }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const opened = await fetch(`${base}/api/internal/threads`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ toBotId: to.id, title: "Work", message }) });
    return { status: opened.status, body: await opened.json() as { receipts?: Array<{ threadId: string }>; error?: string } };
  };
  /** An agents call `from` makes in `threadId` with nobody proven behind it (a stand-in turn, as a routine's or a webhook's). */
  const internal = async (from: { id: string }, threadId: string, method: string, path: string, body?: unknown) => {
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: from.id, threadId }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  /** A room an admin made, its setup done. */
  const room = async (name: string, memberIds: string[]) => {
    const made = await api("POST", "/api/groups", "boss", { name, memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.group as { id: string; threadId: string };
  };
  /** The conversation such a hand-on opened. */
  const handOn = async (from: { id: string }, threadId: string, to: { id: string }, message: string) => {
    const { status, body } = await tryHandOn(from, threadId, to, message);
    expect(status, JSON.stringify(body)).toBe(200);
    return body.receipts![0]!.threadId;
  };
  /** A General bot on `instanceId` (delegate-peer: it hands work to the teammate its instance names), made by an admin. */
  const router = async (name: string, instanceId: string) => {
    const made = await api("POST", "/api/bots", "boss", { name });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const patched = await api("PATCH", `/api/bots/${made.body.bot.id}`, "boss", { modelSelection: { instanceId, model: "fake-model" } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    return made.body.bot.id as string;
  };
  /** What a person's own line to `botId` made it say: its coordinate_bots answer, as the fake reports it. */
  const handedBy = async (who: Who, botId: string, text: string) => {
    const chat = await open(who, botId);
    await talk(who, botId, chat, text);
    const said = (await replies(who, chat)).find((line) => line.role === "bot" && line.kind === "text" && /delegate/.test(String(line.text)))?.text as string | undefined;
    expect(said, log.slice(-3_000)).toBeDefined();
    // A refused call comes back as its error text alone, an accepted one as the server's JSON.
    const body = said!.replace(/^delegated: /, "");
    const answer = (body.startsWith("{") ? JSON.parse(body) : { error: body }) as { error?: string; receipts?: Array<{ threadId: string }> };
    return { chat, said: said!, answer };
  };
  /** The open card a person's Needs-you lists from this conversation. */
  const needsYou = async (who: Who, threadId: string) => ((await api("GET", "/api/inbox", who)).body.rows as Array<Record<string, any>>)
    .find((row) => row.tab === "needs-you" && row.origin?.threadId === threadId && row.card?.requestId);
  /** Agents calls from inside `who`'s own running turn with `botId` (on the hold engine, its turn waits for the gate file),
   * in a conversation of their own or, given `inRoom`, in that room where `botId` answers. */
  const turnCall = async (who: Who, botId: string, inRoom?: { id: string; threadId: string }) => {
    const chat = inRoom?.threadId ?? await open(who, botId);
    const sent = await api("POST", inRoom ? `/api/groups/${inRoom.id}/messages` : `/api/bots/${botId}/messages`, who, { text: "Who can you reach?", threadId: chat });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(await waitFor(async () => (await replies(who, chat)).some((line) => JSON.stringify(line).includes("sleep"))), log.slice(-3_000)).toBe(true);
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId: chat }) });
    const { token } = await minted.json() as { token: string };
    return async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => ({})) as any };
    };
  };
  const department = (name: string, change: Record<string, unknown>) => api("PATCH", `/api/teams/${encodeURIComponent(name)}/people`, "boss", change);

  function openStream(as: Who) {
    const controller = new AbortController();
    const frames: any[] = [];
    const state = { hello: false, ended: false };
    void (async () => {
      try {
        const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${tokens[as]}` }, signal: controller.signal });
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            for (const line of buffer.slice(0, end).split("\n")) {
              if (!line.startsWith("data: ")) continue;
              const frame = JSON.parse(line.slice(6));
              if (frame.kind === "hello") state.hello = true;
              else if (frame.kind !== "ping") frames.push(frame);
            }
            buffer = buffer.slice(end + 2);
          }
        }
        state.ended = true;
      } catch { /* aborted */ }
    })();
    return { frames, state, close: () => controller.abort() };
  }

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-department-walls-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const cli = { cli: FAKE_CLI, fullAuto: false };
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: {
        ask: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission" }, config: cli },
        talk: { driver: "grokAgent", environment: { FAKE_ACP_TEXT_REPLY: "Noted." }, config: cli },
        // A person's own line makes these hand work to the teammate named, through the real agents proxy.
        toLedger: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "delegate-peer", FAKE_ACP_PEER_NAME: "Ledger" }, config: { cli: FAKE_CLI, fullAuto: true } },
        toAsker: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "delegate-peer", FAKE_ACP_PEER_NAME: "Asker" }, config: { cli: FAKE_CLI, fullAuto: true } },
        // A turn that stays running until the gate file exists, so a call can be made from inside a person's own turn.
        hold: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "slow-tool", FAKE_ACP_TOOL_GATE: join(home, "hold-gate") }, config: { cli: FAKE_CLI, fullAuto: true } },
      },
    }));
    writeFileSync(join(data, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Front Desk", "Billing"])));
    const roles = createTeamRoles(data);
    roles.set("Front Desk", { members: [PEOPLE.ada, PEOPLE.cy, PEOPLE.hana], managers: [PEOPLE.hana], access: "chat" });
    roles.set("Billing", { members: [PEOPLE.bob, PEOPLE.cy], managers: [], access: "chat" });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [who, role] of [["olga", "owner"], ["boss", "admin"], ["ada", "staff"], ["bob", "staff"], ["cy", "staff"], ["hana", "staff"]] as const) people.create({ email: PEOPLE[who], name: who, role, passwordHash: hash });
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
    for (const who of Object.keys(PEOPLE) as Who[]) {
      const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: PEOPLE[who], password: PASSWORD, label: who }) });
      expect(res.status, log.slice(-2_000)).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    }
    for (const [name, section, instanceId] of [["chief", "", "talk"], ["asker", "", "ask"], ["desk", "Front Desk", "talk"], ["ledger", "Billing", "ask"], ["till", "Billing", "talk"]] as const) {
      const made = await api("POST", "/api/bots", "boss", { name: name[0]!.toUpperCase() + name.slice(1), ...(section ? { section } : {}) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      bots[name] = { id: made.body.bot.id, threadId: made.body.bot.threadId };
      const patched = await api("PATCH", `/api/bots/${bots[name].id}`, "boss", { modelSelection: { instanceId, model: "fake-model" }, approvalMode: "ask" });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    }
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("C13: a Front Desk staff member sees General's and Front Desk's bots only; Billing's are not there", async () => {
    expect(await botIds("ada")).toEqual([bots.chief.id, bots.asker.id, bots.desk.id].sort());
    const sections = (await api("GET", "/api/bots?messages=0", "ada")).body.sections as string[] | undefined;
    if (sections) expect(sections).not.toContain("Billing");
    for (const [method, path, body] of [
      ["GET", `/api/bots/${bots.till.id}`],
      ["GET", `/api/threads/${bots.till.threadId}/messages`],
      ["POST", `/api/bots/${bots.till.id}/tasks`, { select: false }],
      ["POST", `/api/bots/${bots.till.id}/messages`, { text: "hello" }],
    ] as const) expect((await api(method, path, "ada", body)).status, `${method} ${path}`).toBe(404);
    const map = await api("GET", "/api/team-map", "ada");
    expect(map.status).toBe(200);
    expect(JSON.stringify(map.body)).not.toContain(bots.till.id);
    // Bob's Billing conversation: never in Ada's search, and he can't share it with someone the wall keeps from its bot.
    const bobs = await open("bob", bots.till.id);
    await talk("bob", bots.till.id, bobs, "bob-billing-marker");
    expect((await api("GET", "/api/search?q=bob-billing-marker", "bob")).body.hits.length).toBeGreaterThan(0);
    expect((await api("GET", "/api/search?q=bob-billing-marker", "ada")).body.hits).toEqual([]);
    const shared = await api("PUT", `/api/bots/${bots.till.id}/tasks/${bobs}/people`, "bob", { people: [PEOPLE.ada] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(409);
    // A Billing bot's frame never reaches Ada's stream; a Front Desk bot's does.
    const stream = openStream("ada");
    expect(await waitFor(() => stream.state.hello)).toBe(true);
    expect((await api("PATCH", `/api/bots/${bots.till.id}`, "boss", { description: "billing-frame-marker" })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${bots.desk.id}`, "boss", { description: "desk-frame-marker" })).status).toBe(200);
    expect(await waitFor(() => stream.frames.some((frame) => frame.kind === "bot" && frame.bot?.id === bots.desk.id))).toBe(true);
    expect(JSON.stringify(stream.frames)).not.toContain(bots.till.id);
    expect(JSON.stringify(stream.frames)).not.toContain("billing-frame-marker");
    stream.close();
  }, 60_000);

  it("C14: a staff member in two departments sees both; an admin and the owner see every bot", async () => {
    const every = Object.values(bots).map((bot) => bot.id).sort();
    expect(await botIds("cy")).toEqual(every);
    expect(await botIds("bob")).toEqual([bots.chief.id, bots.asker.id, bots.ledger.id, bots.till.id].sort());
    expect(await botIds("boss")).toEqual(every);
    expect(await botIds("olga")).toEqual(every);
  });

  it("C15: adding Ada to Billing closes her stream and shows its bots; taking her out hides them, and leaves her own conversation hers to read", async () => {
    const stream = openStream("ada");
    expect(await waitFor(() => stream.state.hello)).toBe(true);
    const added = await department("Billing", { add: { members: [PEOPLE.ada] } });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(await waitFor(() => stream.state.ended), "her open stream was closed").toBe(true);
    expect(await botIds("ada")).toContain(bots.till.id);
    const hers = await open("ada", bots.till.id);
    await talk("ada", bots.till.id, hers, "Ada in Billing");
    const again = openStream("ada");
    expect(await waitFor(() => again.state.hello)).toBe(true);
    const removed = await department("Billing", { remove: { members: [PEOPLE.ada] } });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await waitFor(() => again.state.ended)).toBe(true);
    expect(await botIds("ada")).not.toContain(bots.till.id);
    // The own-thread exception: what she started stays hers to read, never to post in.
    expect((await api("GET", `/api/threads/${hers}/messages`, "ada")).status).toBe(200);
    expect((await api("POST", `/api/bots/${bots.till.id}/messages`, "ada", { text: "still here?", threadId: hers })).status).toBe(404);
  }, 60_000);

  it("G3: a bot hands work on only to a bot the person it works for can use; General's bots stay reachable", async () => {
    const toLedger = await router("Router", "toLedger");
    const toAsker = await router("Relay", "toAsker");
    // Ada (Front Desk) cannot use Ledger (Billing): her General bot's hand-off is refused, plainly and without its name.
    const refused = await handedBy("ada", toLedger, "Ask Ledger about the invoice");
    expect(refused.answer.receipts, refused.said).toBeUndefined();
    expect(refused.answer.error).toMatch(/not one the person you are working for can use, so nothing was sent/);
    expect(refused.answer.error).not.toMatch(/Ledger|Billing/);
    // Bob is in Billing and the admin sees every bot: the same hand-off goes through for them.
    for (const who of ["bob", "boss"] as const) {
      const sent = await handedBy(who, toLedger, "Ask Ledger about the invoice");
      expect(sent.answer.error, `${who}: ${sent.said}`).toBeUndefined();
      expect(sent.answer.receipts?.length, who).toBe(1);
    }
    // A General bot is everyone's.
    const general = await handedBy("ada", toAsker, "Ask Asker to draft the rota");
    expect(general.answer.error, general.said).toBeUndefined();
    expect(general.answer.receipts?.length).toBe(1);
    // With nobody proven behind it (a routine, a webhook, another app) only General's bots are reached.
    const chat = await open("ada", bots.chief.id);
    const unproven = await tryHandOn(bots.chief, chat, bots.ledger, "Check the invoice");
    expect(unproven.status, JSON.stringify(unproven.body)).toBe(403);
    expect(unproven.body.error).toMatch(/No person's own request is behind this work/);
    expect(unproven.body.error).not.toMatch(/Ledger|Billing/);
  }, 120_000);

  // Replaces K31's cross-wall hand-on (a General bot handing Ada's work to Ledger while she was outside Billing), which G3
  // refuses: the own-thread exception now covers work handed on while she could use the bot.
  it("K31: work handed on while Ada could use a bot behind the wall stays hers to read and answer from Needs-you, never to post in", async () => {
    const toLedger = await router("Courier", "toLedger");
    expect((await department("Billing", { add: { members: [PEOPLE.ada] } })).status).toBe(200);
    const { answer, said } = await handedBy("ada", toLedger, "Check the invoice");
    expect(answer.receipts?.length, said).toBe(1);
    const work = answer.receipts![0]!.threadId;
    expect(starter(work)).toBe(key("ada"));
    const row = await waitFor(() => needsYou("ada", work));
    expect(row, log.slice(-3_000)).not.toBeNull();
    expect((await department("Billing", { remove: { members: [PEOPLE.ada] } })).status).toBe(200);
    expect(row!.from).toMatchObject({ botId: bots.ledger.id, name: "Ledger" });
    expect(await botIds("ada")).not.toContain(bots.ledger.id);
    expect(await needsYou("ada", work)).toBeDefined();
    expect((await api("GET", `/api/threads/${work}/messages`, "ada")).status).toBe(200);
    expect((await api("POST", `/api/bots/${bots.ledger.id}/messages`, "ada", { text: "let me in", threadId: work })).status).toBe(404);
    expect((await api("GET", `/api/threads/${work}/messages`, "bob")).status, "Billing's own staff don't read Ada's work").toBe(404);
    expect(await needsYou("bob", work)).toBeUndefined();
    const answered = await api("POST", `/api/threads/${work}/respond`, "ada", { requestId: row!.card.requestId, behavior: "allow" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  }, 90_000);

  it("B2 escalation: work handed on from a shared conversation is answered from Needs-you by its starter and readers, nobody else", async () => {
    const chat = await open("ada", bots.chief.id);
    const shared = await api("PUT", `/api/bots/${bots.chief.id}/tasks/${chat}/people`, "ada", { people: [PEOPLE.cy] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const work = await handOn(bots.chief, chat, bots.asker, "Draft the rota");
    expect(starter(work)).toBe(shareKey(chat));
    const row = await waitFor(() => needsYou("ada", work));
    expect(row, log.slice(-3_000)).not.toBeNull();
    expect(await needsYou("cy", work)).toBeDefined();
    for (const who of ["bob", "boss"] as const) {
      expect(await needsYou(who, work), who).toBeUndefined();
      expect((await api("POST", `/api/threads/${work}/respond`, who, { requestId: row!.card.requestId, behavior: "allow" })).status, who).toBe(404);
    }
    const answered = await api("POST", `/api/threads/${work}/respond`, "cy", { requestId: row!.card.requestId, behavior: "allow" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(await waitFor(async () => !(await needsYou("ada", work)))).toBe(true);
  }, 60_000);

  it("G3: in the room it speaks in a bot hands work to any member there, by id or name, with nobody proven behind it", async () => {
    const here = await room("Billing desk", [bots.chief.id, bots.till.id]);
    const targets = await internal(bots.chief, here.threadId, "GET", "/api/internal/room-targets");
    expect(targets.status, JSON.stringify(targets.body)).toBe(200);
    expect((targets.body.rooms as Array<{ id: string; members: Array<{ id: string }> }>).find((one) => one.id === here.id)?.members.map((one) => one.id)).toEqual([bots.till.id]);
    for (const named of [bots.till.id, "Till"]) {
      const sent = await internal(bots.chief, here.threadId, "POST", "/api/internal/coordinate-bots", { botIds: [named], message: "Check the till", reply: "none" });
      expect(sent.status, `${named}: ${JSON.stringify(sent.body)}`).toBe(200);
    }
    // From a conversation of the Chief's own the same bot is behind the wall, alone or beside a General one: nothing is sent.
    const chat = await open("ada", bots.chief.id);
    for (const botIds of [[bots.till.id], [bots.asker.id, bots.till.id], [bots.asker.id, "Till"]]) {
      const refused = await internal(bots.chief, chat, "POST", "/api/internal/coordinate-bots", { botIds, message: "Check the till", reply: "none" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.error).toMatch(/No person's own request is behind this work/);
      expect(refused.body.error).not.toMatch(/Till|Billing/);
    }
  }, 60_000);

  it("G3: rooms name, take words for and gather only bots the person a turn acts for can use", async () => {
    const walled = await room("Ledger room", [bots.asker.id, bots.ledger.id]);
    const front = await room("Front room", [bots.asker.id, bots.chief.id]);
    const speaking = await room("Asker's room", [bots.asker.id, bots.chief.id]);
    // Speaking in a room of its own (a private chat posts into no room at all).
    const listed = await internal(bots.asker, speaking.threadId, "GET", "/api/internal/rooms");
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const rooms = listed.body.rooms as Array<{ id: string; members: string[] }>;
    expect(rooms.flatMap((one) => one.members)).not.toContain("Ledger");
    expect(rooms.find((one) => one.id === front.id)?.members.sort()).toEqual(["Asker", "Chief"]);
    expect(rooms.find((one) => one.id === walled.id)).toBeUndefined();
    expect((listed.body.unpostable as Array<{ name: string; reason: string }>).find((one) => one.name === "Ledger room")?.reason).toMatch(/nothing was posted/);
    // Posting the turn's words into a room reaches every bot there: refused, without naming them, where one is behind the wall.
    const refused = await internal(bots.asker, speaking.threadId, "POST", "/api/internal/post-to-room", { groupId: walled.id, message: "The invoice is late" });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.error).toMatch(/nothing was posted/);
    expect(refused.body.error).not.toMatch(/Ledger|Billing/);
    const posted = await internal(bots.asker, speaking.threadId, "POST", "/api/internal/post-to-room", { groupId: front.id, message: "The rota is ready" });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    // K19 holds (a room only for an admin), and an admin's conversation with nobody proven behind this turn gathers General's bots only.
    const ci = ((await api("GET", "/api/bots?messages=0", "boss")).body.bots as Array<{ id: string; name: string }>).find((bot) => bot.name === "Clinicle Intelligence")!;
    const hers = await open("ada", ci.id);
    expect((await internal(ci, hers, "POST", "/api/internal/create-room", { name: "Hers", memberIds: [bots.asker.id] })).status).toBe(403);
    const boss = await open("boss", ci.id);
    const gathered = await internal(ci, boss, "POST", "/api/internal/create-room", { name: "Behind the wall", memberIds: [bots.ledger.id] });
    expect(gathered.status, JSON.stringify(gathered.body)).toBe(403);
    expect(JSON.stringify(gathered.body)).not.toMatch(/Ledger/);
    const made = await internal(ci, boss, "POST", "/api/internal/create-room", { name: "General desk", memberIds: [bots.asker.id] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const added = await internal(ci, boss, "POST", "/api/internal/manage-room", { roomId: made.body.id, action: "add_members", memberIds: [bots.ledger.id] });
    expect(added.status, JSON.stringify(added.body)).toBe(403);
  }, 60_000);

  it("G3: start_thread and retry_thread meet the wall before anything about the bot behind it is said", async () => {
    const chat = await open("ada", bots.chief.id);
    const started = await internal(bots.chief, chat, "POST", "/api/internal/threads", { toBotId: bots.ledger.id, title: "Work", message: "Check the invoice", folder: "Invoices" });
    expect(started.status, JSON.stringify(started.body)).toBe(403);
    expect(started.body.error).toMatch(/No person's own request is behind this work/);
    expect(started.body.error).not.toMatch(/Ledger|folder/);
    const ci = ((await api("GET", "/api/bots?messages=0", "boss")).body.bots as Array<{ id: string; name: string }>).find((bot) => bot.name === "Clinicle Intelligence")!;
    const boss = await open("boss", ci.id);
    const retried = await internal(ci, boss, "POST", "/api/internal/retry-thread", { toBotId: bots.ledger.id, toThreadId: chat });
    expect(retried.status, JSON.stringify(retried.body)).toBe(403);
    expect(retried.body.error).toMatch(/No person's own request is behind this work/);
    expect(retried.body.error).not.toMatch(/Ledger/);
  }, 60_000);

  it("G3: list_bots and list_room_targets leave out a bot behind the wall of the person the turn acts for", async () => {
    const holder = await router("Holder", "hold");
    /** An agents call from inside `who`'s own running turn with Holder. */
    const inTurn = async (who: Who) => {
      const call = await turnCall(who, holder);
      return async (path: string) => {
        const res = await call("GET", path);
        expect(res.status, path).toBe(200);
        return res.body;
      };
    };
    try {
      const [ada, bob] = [await inTurn("ada"), await inTurn("bob")];
      for (const [call, sees, hidden] of [[ada, [bots.chief.id, bots.asker.id, bots.desk.id], [bots.ledger.id, bots.till.id]], [bob, [bots.chief.id, bots.asker.id, bots.ledger.id, bots.till.id], [bots.desk.id]]] as const) {
        const listed = (await call("/api/internal/agents")).bots as Array<{ id: string }>;
        const targets = await call("/api/internal/room-targets");
        for (const ids of [listed.map((bot) => bot.id), (targets.bots as Array<{ id: string }>).map((bot) => bot.id)]) {
          for (const id of sees) expect(ids).toContain(id);
          for (const id of hidden) expect(ids).not.toContain(id);
        }
      }
    } finally {
      writeFileSync(join(home, "hold-gate"), "");
    }
  }, 90_000);

  it("G3: work handed into a room the bot doesn't speak in reaches every member there, so a General member is no way past the wall", async () => {
    // Ada (Front Desk) in a room with a General bot -> a room holding General Asker and Billing's Ledger: Asker's turn would
    // speak in that room, with Ledger beside it, and its result would come back to her. Refused at that first hop.
    const usher = await router("Usher", "hold");
    const billing = await room("Billing room", [bots.asker.id, bots.ledger.id]);
    const desk = await room("Usher's desk", [usher]);
    const ask = { groupId: billing.id, botIds: [bots.asker.id], message: "Ask Ledger about the invoice", reply: "none" };
    const roomIds = (body: any) => (body.rooms as Array<{ id: string; members: Array<{ id: string }> }>);
    rmSync(join(home, "hold-gate"), { force: true });
    try {
      const ada = await turnCall("ada", usher, desk);
      const listed = await ada("GET", "/api/internal/room-targets");
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect(roomIds(listed.body).map((one) => one.id)).not.toContain(billing.id);
      expect(JSON.stringify(listed.body)).not.toContain(bots.ledger.id);
      const refused = await ada("POST", "/api/internal/coordinate-bots", ask);
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.error).toMatch(/can't use, so nothing was posted/);
      expect(refused.body.error).not.toMatch(/Ledger|Billing|Asker/);
      // Cy is in Front Desk and Billing: she can use every bot there, so the room is listed whole and the work goes in. (Her
      // own room and bot: a line of hers in Usher's desk would wait behind Ada's held turn.)
      const porter = await router("Porter", "hold");
      const cy = await turnCall("cy", porter, await room("Porter's desk", [porter]));
      const hers = await cy("GET", "/api/internal/room-targets");
      expect(roomIds(hers.body).find((one) => one.id === billing.id)?.members.map((one) => one.id).sort()).toEqual([bots.asker.id, bots.ledger.id].sort());
      const sent = await cy("POST", "/api/internal/coordinate-bots", ask);
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    } finally {
      writeFileSync(join(home, "hold-gate"), "");
    }
    // With nobody proven behind it (a room where no person's turn runs) only a room of General bots takes work.
    const quiet = await room("Chief's desk", [bots.chief.id]);
    const unproven = await internal(bots.chief, quiet.threadId, "POST", "/api/internal/coordinate-bots", ask);
    expect(unproven.status, JSON.stringify(unproven.body)).toBe(403);
    expect(unproven.body.error).toMatch(/No person's own request is behind this work/);
    expect(unproven.body.error).not.toMatch(/Ledger|Billing|Asker/);
  }, 120_000);

  it("a published Bot Builder audience decides who sees a bot as well as who uses it; unpublished bots keep the walls only", async () => {
    const made = await api("POST", "/api/bots", "boss", { name: "Olive" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const olive = made.body.bot.id as string;
    const listed = async (who: Who) => ((await api("GET", "/api/bots?messages=0", who)).body.bots as Array<{ id: string }>).some((bot) => bot.id === olive);
    const seers = async () => Object.fromEntries(await Promise.all((["olga", "boss", "ada", "hana"] as const).map(async (who) => [who, await listed(who)])));
    expect(await seers(), "unpublished: General's bot, everyone sees it").toEqual({ olga: true, boss: true, ada: true, hana: true });
    const publish = async (access: { everyone?: boolean; people?: string[]; teams?: string[] }) => {
      const config = defaultCapabilityConfig("custom");
      config.access = { everyone: false, people: [], teams: [], ...access };
      const draft = await api("PUT", `/api/agent-platform/bots/${olive}/draft`, "olga", { config });
      expect(draft.status, JSON.stringify(draft.body)).toBe(200);
      const published = await api("POST", `/api/agent-platform/bots/${olive}/publish`, "olga", {});
      expect(published.status, JSON.stringify(published.body)).toBe(200);
    };
    const stream = openStream("ada");
    expect(await waitFor(() => stream.state.hello)).toBe(true);
    await publish({ people: [PEOPLE.boss] });
    expect(await seers()).toEqual({ olga: true, boss: true, ada: false, hana: false });
    expect(await waitFor(() => stream.state.ended), "a member's open stream is closed once the audience changes").toBe(true);
    expect((await api("GET", `/api/bots/${olive}`, "ada")).status).toBe(404);
    expect((await api("POST", `/api/bots/${olive}/tasks`, "hana", { select: false })).status).toBe(404);
    const again = openStream("ada");
    expect(await waitFor(() => again.state.hello)).toBe(true);
    expect((await api("PATCH", `/api/bots/${olive}`, "boss", { description: "olive-frame-marker" })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${bots.desk.id}`, "boss", { description: "desk-frame-marker-2" })).status).toBe(200);
    expect(await waitFor(() => again.frames.some((frame) => frame.kind === "bot" && frame.bot?.id === bots.desk.id))).toBe(true);
    expect(JSON.stringify(again.frames)).not.toContain("olive-frame-marker");
    again.close();
    await publish({ people: [PEOPLE.ada] });
    expect(await seers()).toEqual({ olga: true, boss: true, ada: true, hana: false });
    const team = await api("POST", "/api/agent-platform/teams", "olga", { name: "Heads", members: [PEOPLE.hana] });
    expect(team.status, JSON.stringify(team.body)).toBe(200);
    await publish({ teams: [team.body.id] });
    expect(await seers()).toEqual({ olga: true, boss: true, ada: false, hana: true });
    await publish({ everyone: true });
    expect(await seers()).toEqual({ olga: true, boss: true, ada: true, hana: true });
    await publish({ people: [PEOPLE.boss] });
    const disabled = await api("POST", `/api/agent-platform/bots/${olive}/state`, "olga", { state: "disabled" });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(await seers(), "a disabled publication is no audience: the walls alone").toEqual({ olga: true, boss: true, ada: true, hana: true });
  }, 60_000);
});
