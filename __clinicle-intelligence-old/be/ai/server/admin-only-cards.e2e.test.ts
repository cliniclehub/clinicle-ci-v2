// SPEC-P6 §0.R R-D6 on a real server with a throwaway data folder: a clinic server with an owner (Olga), an admin (Boss)
// and Cara, staff whose custom clinic role holds bots.approve at `all`. That raises the card routes to the admin scope
// (permissions/gate.ts), but the admins-only cards (MCP, webhook, team setup) and team-memory review stay an admin's: Cara
// is refused on each, an admin and the owner still approve, and a card that changes a bot's profile stays hers to approve as
// before. The app trigger and outside-write save cards share these lines (host/admin-only-cards.ts, tested there).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CAPABILITY_KEY = "admin-only-cards-capability-012345";
const PEOPLE = { olga: "olga@clinic.example", boss: "boss@clinic.example", cara: "cara@clinic.example" } as const;
type Who = keyof typeof PEOPLE;
const APPROVER_ROLE = "r_approverapprover";
const ADMIN_ONLY = "Only an admin can approve this. Share this conversation with an admin to ask.";
const MEMORY_ADMIN = "Only a workspace admin can review shared team memory.";

posixOnly("R-D6: bots.approve at all does not approve the admins-only cards", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  let general = { id: "", threadId: "" };
  let chief = "";

  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  /** Cara's own conversation with a bot, which the admin and the owner read along (K37: only its people answer). */
  const carasChat = async (botId: string) => {
    const made = await api("POST", `/api/bots/${botId}/tasks`, "cara", { select: false });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const threadId = made.body.task.threadId as string;
    const shared = await api("PUT", `/api/bots/${botId}/tasks/${threadId}/people`, "cara", { people: [PEOPLE.boss, PEOPLE.olga] });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    return threadId;
  };
  /** A bot's own call to an internal route from one of its conversations, as its tools make it. */
  const internal = async (botId: string, threadId: string, path: string, body: unknown) => {
    const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId }) });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) as any };
  };
  const cardOf = async (threadId: string, pick: (card: any) => boolean) => {
    const messages = (await api("GET", `/api/threads/${threadId}/messages?limit=200`, "cara")).body.messages as any[];
    const card = messages.findLast((message) => message.card && pick(message.card))?.card;
    expect(card, `no card:\n${log.slice(-2_000)}`).toBeDefined();
    return card.requestId as string;
  };
  const approve = (who: Who, threadId: string, requestId: string) => api("POST", `/api/threads/${threadId}/respond`, who, { requestId, behavior: "allow" });
  const undo = (who: Who, threadId: string, requestId: string) => api("POST", `/api/threads/${threadId}/undo`, who, { requestId });
  const refusal = (answer: { status: number; body: any }) => [answer.status, answer.body.error];

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-admin-only-cards-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: { talk: { driver: "grokAgent", environment: { FAKE_ACP_TEXT_REPLY: "Noted." }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    for (const [who, role] of [["olga", "owner"], ["boss", "admin"], ["cara", "staff"]] as const) people.create({ email: PEOPLE[who], name: who, role, passwordHash: hash });
    // A G6a-allowed grant an admin can give today: bots.approve is not adminsOnly.
    people.permissions.write(people.permissions.generation(), { kind: "batch", writes: [
      { kind: "role.create", id: APPROVER_ROLE, name: "Approver", description: "" },
      { kind: "grants", subject: { kind: "role", id: APPROVER_ROLE }, set: [{ key: "bots.approve", scope: "all", effect: "allow" }] },
      { kind: "members", roleId: APPROVER_ROLE, add: [people.byEmail(PEOPLE.cara)!.id], remove: [] },
    ] }, people.byEmail(PEOPLE.boss)!.id);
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
    const made = await api("POST", "/api/bots", "boss", { name: "General" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    general = { id: made.body.bot.id, threadId: made.body.bot.threadId };
    expect((await api("PATCH", `/api/bots/${general.id}`, "boss", { modelSelection: { instanceId: "talk", model: "fake-model" }, approvalMode: "ask" })).status).toBe(200);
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

  it("refuses her on team-memory review; an admin and the owner still approve", async () => {
    // A private conversation publishes no team memory: a room's does, and its cards are everyone's who sees its bots.
    const room = await api("POST", "/api/groups", "boss", { name: "Front desk", memberIds: [general.id] });
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const threadId = room.body.group.threadId as string;
    const requests: string[] = [];
    for (const name of ["Front door code", "Parking"]) {
      const proposed = await internal(general.id, threadId, "/api/internal/team-memory", { fromBotId: general.id, fromThreadId: threadId, kind: "term", name, detail: "Ask at the desk." });
      expect([proposed.status, proposed.body.state], JSON.stringify(proposed.body)).toEqual([201, "pending"]);
      requests.push(proposed.body.requestId as string);
    }
    for (const requestId of requests) expect(refusal(await approve("cara", threadId, requestId))).toEqual([403, MEMORY_ADMIN]);
    expect((await approve("boss", threadId, requests[0]!)).status).toBe(200);
    expect((await approve("olga", threadId, requests[1]!)).status).toBe(200);
  });

  it("refuses her on a webhook card's undo; an admin and the owner still undo one", async () => {
    const threadId = await carasChat(general.id);
    const requests: string[] = [];
    for (const name of ["Doorbell", "Lab results"]) {
      const created = await internal(general.id, threadId, "/api/internal/trigger-requests", { fromBotId: general.id, fromThreadId: threadId, action: "create", kind: "webhook", webhook: { name, instructions: "Tell the desk." } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      requests.push(created.body.requestId as string);
    }
    for (const requestId of requests) expect(refusal(await undo("cara", threadId, requestId))).toEqual([403, ADMIN_ONLY]);
    expect((await undo("boss", threadId, requests[0]!)).body).toMatchObject({ ok: true, undone: true });
    expect((await undo("olga", threadId, requests[1]!)).body).toMatchObject({ ok: true, undone: true });
  });

  it("refuses her on an MCP server card; an admin and the owner still answer one", async () => {
    const threadId = await carasChat(general.id);
    const requests: string[] = [];
    for (const name of ["notes", "files"]) {
      const filed = await internal(general.id, threadId, "/api/internal/mcp-servers", { action: "add", name, command: process.execPath, args: ["-e", "process.exit(0)"] });
      expect(filed.status, JSON.stringify(filed.body)).toBe(201);
      requests.push(await cardOf(threadId, (card) => card.mcpRequest?.name === name));
    }
    for (const requestId of requests) expect(refusal(await approve("cara", threadId, requestId))).toEqual([403, ADMIN_ONLY]);
    for (const [who, requestId] of [["boss", requests[0]!], ["olga", requests[1]!]] as const) {
      const answered = await approve(who, threadId, requestId);
      expect([who, answered.status], JSON.stringify(answered.body)).toEqual([who, 200]);
    }
  });

  it("refuses her on a team setup card; an admin and the owner still approve one", async () => {
    const threadId = await carasChat(chief);
    const requests: string[] = [];
    for (const description of ["Front desk helper", "Answers the phone"]) {
      const proposed = await internal(chief, threadId, "/api/internal/team-setup-requests", { plan: { reason: "Asked by Cara", operations: [{ action: "update", botId: general.id, fields: { description } }] } });
      expect([proposed.status, proposed.body.state], JSON.stringify(proposed.body)).toEqual([201, "pending"]);
      requests.push(proposed.body.requestId as string);
    }
    for (const requestId of requests) expect(refusal(await approve("cara", threadId, requestId))).toEqual([403, ADMIN_ONLY]);
    for (const [who, requestId] of [["boss", requests[0]!], ["olga", requests[1]!]] as const) {
      const answered = await approve(who, threadId, requestId);
      expect([who, answered.status], JSON.stringify(answered.body)).toEqual([who, 200]);
    }
  });

  it("leaves a card that changes a bot's profile hers to approve, as before", async () => {
    const threadId = await carasChat(general.id);
    const proposed = await internal(general.id, threadId, "/api/internal/profile-requests", { fromBotId: general.id, fromThreadId: threadId, changes: { title: "Receptionist" }, reason: "asked" });
    expect(proposed.body.state, JSON.stringify(proposed.body)).toBe("pending");
    const answered = await approve("cara", threadId, proposed.body.requestId as string);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  });
});
