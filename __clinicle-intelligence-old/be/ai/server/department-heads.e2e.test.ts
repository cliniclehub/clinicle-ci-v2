// C3 on a real server with a throwaway data folder: a clinic server several people sign in to, with departments Front
// Desk and Billing, an owner, an admin, Hana (head of Front Desk), Bob (head of Billing) and Ada (Front Desk staff),
// password accounts and the fake ACP CLI. A head makes and sets up their departments' bots within limits (C16-C18, C24);
// staff change no bot's shared look (C19); a setup change asked for in a staff member's conversation waits on a card only
// an admin, or for a profile the bot's head, approves (C20); and only an admin makes group chats (X16, K19).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The app's own New bot, run against this server as a head's browser would: loaded by URL, so the server's typecheck
// stays out of the app's sources.
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
type Request = (path: string, init?: RequestInit) => Promise<unknown>;
const app = (file: string) => import(/* @vite-ignore */ new URL(`../../../fe/desktop/src/lib/${file}`, import.meta.url).href);
const newBot = await app("new-bot.ts") as { makeNewBot(action: { type: "newBot"; onError(message: string): void }, bots: unknown[], dispatch: (action: { type: string; bot?: unknown }) => void, showThreads: boolean, request: Request): Promise<void> };
const session = await app("session.ts") as { readSessionState(fetchImpl: typeof fetch): Promise<unknown> };
const viewer = await app("viewer.ts") as { seedViewer(state: unknown): void };

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { sectionsFileFor } from "./section-context.ts";
import { createTeamRoles } from "./team-roles.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CAPABILITY_KEY = "department-heads-capability-0123456";
const PEOPLE = { olga: "olga@clinic.example", boss: "boss@clinic.example", hana: "hana@clinic.example", bob: "bob@clinic.example", ada: "ada@clinic.example" } as const;
type Who = keyof typeof PEOPLE;
const ADMIN_ONLY = "Only an admin can approve this. Share this conversation with an admin to ask.";

posixOnly("C3: heads of department, setup approval and rooms on a clinic server", () => {
  const port = workerPort(28900, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  const bots: Record<"general" | "desk" | "deskChief" | "till", { id: string; threadId: string }> = {} as never;
  let chief = "";

  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const open = async (who: Who, botId: string) => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, who, { select: false });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.task.threadId as string;
  };
  /** A bot's own call to an internal route from one of its conversations, as its tools make it. */
  const internal = async (botId: string, threadId: string, path: string, body: unknown) => {
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  /** A bot's own call to an internal route from inside `who`'s own running turn with it (in a conversation on the hold
   * engine, whose turn waits for the gate file), so that person is the one the turn provably acts for. */
  const turnInternal = async (who: Who, botId: string, path: string, body: unknown) => {
    const threadId = await open(who, botId);
    const held = await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, who, { modelSelection: { instanceId: "hold", model: "fake-model" } });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    const sent = await api("POST", `/api/bots/${botId}/messages`, who, { text: "Make the room.", threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const deadline = Date.now() + 30_000;
    while (!JSON.stringify((await api("GET", `/api/threads/${threadId}/messages?limit=200`, who)).body.messages ?? []).includes("sleep")) {
      if (Date.now() > deadline) throw new Error(`the turn never started:\n${log.slice(-3_000)}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return internal(botId, threadId, path, body);
  };
  const botNamed = async (name: string) => ((await api("GET", "/api/bots?messages=0", "boss")).body.bots as Array<{ id: string; name: string; title?: string }>).find((bot) => bot.name === name);

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-department-heads-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const cli = { cli: FAKE_CLI, fullAuto: false };
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: {
        talk: { driver: "grokAgent", environment: { FAKE_ACP_TEXT_REPLY: "Noted." }, config: cli },
        // A turn that stays running until the gate file exists, so a call can be made from inside a person's own turn.
        hold: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "slow-tool", FAKE_ACP_TOOL_GATE: join(home, "hold-gate") }, config: { cli: FAKE_CLI, fullAuto: true } },
      },
      // An admin's saved New bot defaults: Full access, which a head's bot never takes.
      newBotDefaults: { profile: { approvalMode: "full" } },
    }));
    writeFileSync(join(data, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Front Desk", "Billing"])));
    const roles = createTeamRoles(data);
    roles.set("Front Desk", { members: [PEOPLE.hana, PEOPLE.ada], managers: [PEOPLE.hana], access: "chat" });
    roles.set("Billing", { members: [PEOPLE.bob], managers: [PEOPLE.bob], access: "chat" });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [who, role] of [["olga", "owner"], ["boss", "admin"], ["hana", "staff"], ["bob", "staff"], ["ada", "staff"]] as const) people.create({ email: PEOPLE[who], name: who, role, passwordHash: hash });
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
    for (const [name, section] of [["general", ""], ["desk", "Front Desk"], ["deskChief", "Front Desk"], ["till", "Billing"]] as const) {
      const made = await api("POST", "/api/bots", "boss", { name: name[0]!.toUpperCase() + name.slice(1), ...(section ? { section } : {}) });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      bots[name] = { id: made.body.bot.id, threadId: made.body.bot.threadId };
      const patched = await api("PATCH", `/api/bots/${bots[name].id}`, "boss", { modelSelection: { instanceId: "talk", model: "fake-model" }, approvalMode: "ask" });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    }
    expect((await api("PATCH", `/api/bots/${bots.deskChief.id}`, "boss", { chiefOfStaff: true })).status).toBe(200);
    chief = ((await api("GET", "/api/bots?messages=0", "boss")).body.bots as Array<{ id: string; chiefOfStaff?: boolean; section?: string }>)
      .find((bot) => bot.chiefOfStaff && !bot.section)!.id;
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("C16: a head makes a bot in their own department, at Ask whatever the New bot defaults say, and nowhere else", async () => {
    const made = await api("POST", "/api/bots", "hana", { name: "Greeter", section: "Front Desk" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.bot).toMatchObject({ section: "Front Desk", approvalMode: "ask" });
    const auto = await api("POST", "/api/bots", "hana", { name: "Scheduler", section: "Front Desk", settings: { approvalMode: "auto" }, acknowledgeLocalAuto: true });
    expect([auto.status, auto.body.bot?.approvalMode], JSON.stringify(auto.body)).toEqual([201, "auto"]);
    for (const [body, code] of [
      [{ name: "Elsewhere", section: "Billing" }, "head_move_out"],
      [{ name: "Everyone" }, "head_move_out"],
      [{ name: "Free", section: "Front Desk", settings: { approvalMode: "full" } }, "head_approval_full"],
      [{ name: "Shell", section: "Front Desk", computer: "local" }, "head_field"],
    ] as const) {
      const refused = await api("POST", "/api/bots", "hana", body);
      expect([refused.status, refused.body.code], JSON.stringify(body)).toEqual([403, code]);
    }
    expect((await api("POST", "/api/bots", "ada", { name: "Mine", section: "Front Desk" })).status, "staff who head nothing").toBe(403);
    expect(await botNamed("Elsewhere")).toBeUndefined();
  });

  it("the app's New bot, as a head who is not an admin: no route refused, and a bot made in their department", async () => {
    const calls: string[] = [];
    const asHana = async (path: string, init?: RequestInit) => {
      const res = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${tokens.hana}` } });
      calls.push(`${init?.method ?? "GET"} ${path} ${res.status}`);
      const body = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) throw Object.assign(new Error(body.error ?? String(res.status)), { status: res.status, body });
      return body;
    };
    viewer.seedViewer(await session.readSessionState((path, init) => fetch(`${base}${String(path)}`, { ...init, headers: { authorization: `Bearer ${tokens.hana}` } })));
    const dispatch = vi.fn<(action: { type: string; bot?: unknown }) => void>();
    try {
      await newBot.makeNewBot({ type: "newBot", onError: (message) => { throw new Error(message); } }, [], dispatch, false, asHana);
    } finally {
      viewer.seedViewer({ kind: "unauthenticated", error: "" });
    }
    expect(calls.filter((call) => !/ 2\d\d$/.test(call)), calls.join("\n")).toEqual([]);
    const made = dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "botAdded")?.bot as { id: string; name: string; section?: string } | undefined;
    expect(made, calls.join("\n")).toMatchObject({ section: "Front Desk" });
    expect(await botNamed(made!.name)).toMatchObject({ id: made!.id });
  });

  it("C17: a head sets up their department's bot within limits, never a Chief and never another department's", async () => {
    const changed = await api("PATCH", `/api/bots/${bots.desk.id}`, "hana", { soul: "Greet every patient by name.", approvalMode: "auto", acknowledgeLocalAuto: true });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.bot).toMatchObject({ approvalMode: "auto" });
    const out = await api("PATCH", `/api/bots/${bots.desk.id}`, "hana", { section: null });
    expect([out.status, out.body.code]).toEqual([403, "head_move_out"]);
    expect((await api("PATCH", `/api/bots/${bots.desk.id}`, "hana", { approvalMode: "full" })).body.code).toBe("head_approval_full");
    expect((await api("PATCH", `/api/bots/${bots.deskChief.id}`, "hana", { soul: "Lead." })).status, "a Chief in her department").toBe(403);
    expect((await api("PATCH", `/api/bots/${bots.desk.id}`, "bob", { soul: "Mine now." })).status, "Billing's head, behind the wall").toBe(404);
  });

  it("C18: on a clinic server a bot's profile is an admin's, or its department head's", async () => {
    const refused = await api("PATCH", `/api/bots/${bots.general.id}/profile`, "ada", { soul: "Ada's rules." });
    expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "not_your_department", "serverError.head.notYourDepartment"]);
    expect((await api("PATCH", `/api/bots/${bots.general.id}/profile`, "hana", { soul: "Hana's rules." })).status, "General has no head").toBe(403);
    expect((await api("PATCH", `/api/bots/${bots.general.id}/profile`, "boss", { soul: "The clinic's rules." })).status).toBe(200);
    const head = await api("PATCH", `/api/bots/${bots.desk.id}/profile`, "hana", { soul: "Front Desk's rules." });
    expect(head.status).toBe(200);
    expect(head.body.bot.id).toBe(bots.desk.id);
    expect(head.body.bot.visibility, "a head gets a member's copy of the bot").toBeUndefined();
  });

  it("C19: staff change no bot's shared look on a clinic server", async () => {
    expect((await api("PATCH", `/api/bots/${bots.general.id}`, "ada", { color: "blue" })).status).toBe(403);
    expect((await api("PATCH", `/api/bots/${bots.general.id}`, "ada", { unread: false })).status).toBe(200);
  });

  it("C24: a head reads their own department's Knowledge Base, and never another's", async () => {
    expect((await api("GET", `/api/bots/${bots.desk.id}/knowledge`, "hana")).status).toBe(200);
    expect((await api("GET", `/api/bots/${bots.till.id}/knowledge`, "hana")).status).toBe(404);
  });

  it("C20: a setup change asked for in a staff member's conversation waits for an admin; in an admin's it applies at once", async () => {
    const adas = await open("ada", chief);
    const pending = await internal(chief, adas, "/api/internal/create-bot", { name: "Intake", role: "Intake clerk", instructions: "Take new patients' details." });
    expect(pending.status, JSON.stringify(pending.body)).toBe(201);
    expect(pending.body.state).toBe("pending");
    expect(await botNamed("Intake")).toBeUndefined();
    const answered = await api("POST", `/api/threads/${adas}/respond`, "ada", { requestId: pending.body.requestId, behavior: "allow" });
    expect([answered.status, answered.body.error]).toEqual([403, ADMIN_ONLY]);
    expect(await botNamed("Intake")).toBeUndefined();

    const bosses = await open("boss", chief);
    const applied = await internal(chief, bosses, "/api/internal/create-bot", { name: "Records", role: "Records clerk", instructions: "Keep the records tidy." });
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);
    expect(applied.body.state).toBe("applied");
    expect(await botNamed("Records")).toBeDefined();
  }, 60_000);

  it("C20: staff may decline, never approve, a setup card in a conversation they answer, and the card is settled", async () => {
    const adas = await open("ada", chief);
    const pending = await internal(chief, adas, "/api/internal/create-bot", { name: "Triage", role: "Triage nurse", instructions: "Sort the queue." });
    expect(pending.body.state).toBe("pending");
    const requestId = pending.body.requestId as string;
    expect((await api("POST", `/api/threads/${adas}/respond`, "ada", { requestId, behavior: "answer", message: "yes" })).status, "an answer is not a decline").toBe(403);
    const declined = await api("POST", `/api/threads/${adas}/respond`, "ada", { requestId, behavior: "deny" });
    expect(declined.status, JSON.stringify(declined.body)).toBe(200);
    const card = ((await api("GET", `/api/threads/${adas}/messages`, "ada")).body.messages as Array<{ card?: { requestId?: string; state?: string; answeredBy?: unknown } }>)
      .find((message) => message.card?.requestId === requestId)?.card;
    expect(card?.answeredBy, JSON.stringify(card)).toMatchObject({ kind: "session" });
    expect((await api("POST", `/api/bots/${chief}/respond`, "ada", { requestId, behavior: "allow", threadId: adas })).status, "still never approve").toBe(403);
    expect(await botNamed("Triage")).toBeUndefined();
  }, 60_000);

  it("C20: a profile card for a Front Desk bot is answered by Front Desk's head once it is shared with her, never by the staff member alone", async () => {
    const adas = await open("ada", bots.desk.id);
    const proposed = await internal(bots.desk.id, adas, "/api/internal/profile-requests", { fromBotId: bots.desk.id, fromThreadId: adas, changes: { title: "Receptionist" }, reason: "asked" });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body.state).toBe("pending");
    const refused = await api("POST", `/api/threads/${adas}/respond`, "ada", { requestId: proposed.body.requestId, behavior: "allow" });
    expect([refused.status, refused.body.error]).toEqual([403, "Only an admin, or a head of Front Desk for its own bots, can approve this. Share this conversation with one of them to ask."]);
    expect((await api("PUT", `/api/bots/${bots.desk.id}/tasks/${adas}/people`, "ada", { people: [PEOPLE.hana] })).status).toBe(200);
    const approved = await api("POST", `/api/threads/${adas}/respond`, "hana", { requestId: proposed.body.requestId, behavior: "allow" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await botNamed("Desk"))?.title).toBe("Receptionist");
  }, 60_000);

  it("X16: only an admin makes a group chat, and a Chief makes one only from an admin's conversation", async () => {
    const refused = await api("POST", "/api/groups", "ada", { name: "Ada's room", memberIds: [bots.desk.id] });
    expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "rooms_admin_only", "serverError.clinic.roomsAdminOnly"]);
    expect((await api("POST", "/api/groups", "hana", { name: "Hana's room", memberIds: [bots.desk.id] })).status).toBe(403);
    // The same answer for a bot behind Ada's wall and an id that is nobody's: the refusal says nothing about which exists.
    for (const memberIds of [[bots.till.id], ["made-up-id-123"]]) {
      const probe = await api("POST", "/api/groups", "ada", { name: "Probe", memberIds });
      expect([probe.status, probe.body.code], memberIds[0]).toEqual([403, "rooms_admin_only"]);
    }
    expect((await api("POST", "/api/groups", "boss", { name: "Front office", memberIds: [bots.desk.id, bots.till.id] })).status).toBe(201);
    const adas = await open("ada", chief);
    const fromStaff = await internal(chief, adas, "/api/internal/create-room", { name: "Desk huddle", memberIds: [bots.desk.id] });
    expect([fromStaff.status, fromStaff.body.code]).toEqual([403, "rooms_admin_only"]);
    expect((await internal(chief, adas, "/api/internal/manage-room", {})).status).toBe(403);
    // G3 (decision 10): the Desk bot is Front Desk's, so the Chief gathers it only for a person proven behind the turn
    // who can use it: from a turn the admin's own line started, the room is made.
    try {
      const fromAdmin = await turnInternal("boss", chief, "/api/internal/create-room", { name: "Desk huddle", memberIds: [bots.desk.id] });
      expect(fromAdmin.status, JSON.stringify(fromAdmin.body)).toBe(201);
    } finally {
      writeFileSync(join(home, "hold-gate"), "");
    }
    // The same call in an admin's conversation with no turn running proves nobody: only General's bots are reachable,
    // and the refusal names no bot.
    const bosses = await open("boss", chief);
    const unproven = await internal(chief, bosses, "/api/internal/create-room", { name: "Desk huddle", memberIds: [bots.desk.id] });
    expect([unproven.status, unproven.body.error]).toEqual([403, "include yourself and only active bots you can reach (list_bots)"]);
    expect(JSON.stringify(unproven.body)).not.toMatch(new RegExp(`Desk|${bots.desk.id}`));
  }, 60_000);
});
