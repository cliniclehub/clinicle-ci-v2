// T-S1 (SPEC S-1, §D-4 17b): no permission reads another person's private conversation, by any path. On a real server
// with a throwaway data folder and made-up people, staff member Bee starts a private conversation with an attached
// picture, a tool result and browser evidence (a step and its screenshot). Then each actor asks for it every way there
// is: a staff member holding every grantable key at `all`, one holding a clinic role with every grantable key, the head
// of her department, and two admins. Twice: in a clinic with no owner (so its admins act as the owner), and in one with
// an owner, who asks too. Every answer is 404 or leaves out Bee's words, picture, tool result and evidence; Bee herself
// reads each of them by the same routes, so the answers are not empty for want of content.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashPassword } from "../password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../people-store.ts";
import { createTeamRoles } from "../team-roles.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { workerPort } from "../testing/worker-port.ts";
import { PERMISSIONS } from "./catalog.ts";
import type { PermissionWrite } from "./store.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const CAPABILITY_KEY = "private-conversations-matrix-capability-01";
const PEOPLE = {
  owner: "owner@clinic.example", boss: "boss@clinic.example", boss2: "boss2@clinic.example", head: "head@clinic.example", keys: "keys@clinic.example",
  roled: "roled@clinic.example", bee: "bee@clinic.example",
} as const;
type Who = keyof typeof PEOPLE;
const MARKER = "quince-bee-marker";
const GENERATION = "beeturn-0001";
const SHOT = "step-000001.jpg";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`${MARKER}-shot`)]);
const EVERYTHING = "r_everythingxxxxxx";
// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Every key the editor could give a staff member (never owner-only, hidden or adminsOnly: S-2), at its widest scope. */
const GRANTABLE = [...PERMISSIONS.values()].filter((def) => !def.ownerOnly && !def.hidden && !def.adminsOnly)
  .map((def) => ({ key: def.key, scope: def.scopes.includes("all") ? "all" as const : def.scopes[0]!, effect: "allow" as const }));

posixOnly.each([{ owned: false }, { owned: true }])("T-S1: no permission reads another person's private conversation (owner set: $owned)", ({ owned }) => {
  const ACTORS: readonly Who[] = ["keys", "roled", "head", "boss", "boss2", ...(owned ? ["owner" as const] : [])];
  const port = workerPort(owned ? 29800 : 28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  let bot = "";
  let thread = "";
  let messageIds: string[] = [];
  let picture = "";
  let toolMessage = "";
  let attached = "";

  const api = async (method: string, path: string, as: Who | null, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let parsed: any = {};
    try { parsed = JSON.parse(bytes.toString("utf8")); } catch { /* not JSON */ }
    return { status: res.status, body: parsed, bytes };
  };
  const replies = async (who: Who, threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`, who)).body.messages ?? []) as Array<Record<string, any>>;
  const waitFor = async (read: () => Promise<boolean>, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await read())) {
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return true;
  };
  const talk = async (who: Who, threadId: string, text: string) => {
    const before = (await replies(who, threadId)).filter((line) => line.role === "bot" && line.kind === "text").length;
    const sent = await api("POST", `/api/bots/${bot}/messages`, who, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(await waitFor(async () => (await replies(who, threadId)).filter((line) => line.role === "bot" && line.kind === "text").length > before), log.slice(-3_000)).toBe(true);
  };
  const open = async (who: Who) => {
    const made = await api("POST", `/api/bots/${bot}/tasks`, who, { select: false });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.task.threadId as string;
  };
  /** Nothing of Bee's conversation: not her words, not her picture, not its name. */
  const leaksNothing = (answer: { status: number; bytes: Buffer }) =>
    answer.status === 404 || (!answer.bytes.includes(MARKER) && !answer.bytes.includes(PNG) && !answer.bytes.includes(picture) && !answer.bytes.includes(thread));
  /** Every GET that serves a conversation's content (permissions/routes.ts `content: true`), at Bee's. */
  const contentReads = () => [
    `/api/threads/${thread}/messages`, `/api/threads/${thread}/export`, `/api/threads/${thread}/evidence`, `/api/threads/${thread}/evidence.tar`,
    `/api/threads/${thread}/evidence/${GENERATION}/${SHOT}`, `/api/threads/${thread}/events`, `/api/attachments/${picture}`, `/api/search?q=${MARKER}`, "/api/notifications",
    `/api/bots/${bot}/memory/mine`, `/api/bots/${bot}/memory/mine/file`, "/api/published-apps",
    ...messageIds.flatMap((id) => ["file", "image", "tool", "app", "app/download"].map((part) => `/api/threads/${thread}/messages/${id}/${part}`)),
  ];

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-private-conversations-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    // Bee's turn runs a tool whose result carries her words, then answers.
    const script = join(home, "script.json");
    writeFileSync(script, JSON.stringify({ [MARKER]: [{ tool: "read the note", output: `${MARKER}-tool` }, { say: "Noted." }] }));
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: { talk: { driver: "grokAgent", environment: { FAKE_STREAM_SCRIPT: script, FAKE_STREAM_CADENCE: "64:0", FAKE_ACP_IMAGE_CAPABILITY: "1" }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    createTeamRoles(data).set("Ops", { members: [PEOPLE.bee, PEOPLE.keys, PEOPLE.roled], managers: [PEOPLE.head], access: "chat" });
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    const ids = Object.fromEntries((Object.entries(PEOPLE) as Array<[Who, string]>).filter(([who]) => owned || who !== "owner").map(([who, email]) =>
      [who, people.create({ email, name: who, role: who === "owner" ? "owner" : who.startsWith("boss") ? "admin" : "staff", passwordHash: hash }).id])) as Record<Who, string>;
    const writes: PermissionWrite[] = [
      { kind: "grants", subject: { kind: "person", id: ids.keys }, set: GRANTABLE },
      { kind: "role.create", id: EVERYTHING, name: "Everything", description: "" },
      { kind: "grants", subject: { kind: "role", id: EVERYTHING }, set: GRANTABLE },
      { kind: "members", roleId: EVERYTHING, add: [ids.roled], remove: [] },
    ];
    people.permissions.write(people.permissions.generation(), { kind: "batch", writes }, "cli");
    people.close();
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, OMB_VITEST_E2E: "1" },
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
    for (const who of (Object.keys(PEOPLE) as Who[]).filter((one) => owned || one !== "owner")) {
      const res = await fetch(`${base}/api/auth/password`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: PEOPLE[who], password: PASSWORD, label: who }) });
      expect(res.status, log.slice(-2_000)).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    }
    const made = await api("POST", "/api/bots", "boss", { name: "Notes" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    bot = made.body.bot.id;
    expect((await api("PATCH", `/api/bots/${bot}`, "boss", { modelSelection: { instanceId: "talk", model: "fake-model" }, approvalMode: "ask" })).status).toBe(200);
    thread = await open("bee");
    const uploaded = await fetch(`${base}/api/attachments`, { method: "POST", headers: { "content-type": "image/png", authorization: `Bearer ${tokens.bee}` }, body: PNG });
    expect(uploaded.status).toBe(201);
    const path = (await uploaded.json() as { path: string }).path;
    picture = path.split("/").at(-1)!;
    attached = path;
    await talk("bee", thread, `Bee's note: ${MARKER}\n<attached-image path="${path}" name="dot.png" />`);
    const lines = await replies("bee", thread);
    messageIds = lines.map((line) => line.id as string);
    expect(messageIds.length).toBeGreaterThan(1);
    toolMessage = lines.find((line) => line.tool?.output !== undefined)?.id ?? "";
    expect(toolMessage, JSON.stringify(lines)).not.toBe("");
    // A browser step of Bee's turn and its screenshot, as browser-evidence.ts keeps them.
    const steps = join(data, "evidence", thread, GENERATION);
    mkdirSync(steps, { recursive: true, mode: 0o700 });
    writeFileSync(join(steps, "steps.jsonl"), `${JSON.stringify({ v: 1, step: 1, at: Date.now(), threadId: thread, generation: GENERATION, image: SHOT, note: MARKER })}\n`, { mode: 0o600 });
    writeFileSync(join(steps, SHOT), JPEG, { mode: 0o600 });
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("holds what each actor should, and Bee reads her own words, picture, tool result and evidence", async () => {
    for (const path of [`/api/threads/${thread}/messages`, `/api/threads/${thread}/export`, `/api/threads/${thread}/evidence`, `/api/threads/${thread}/evidence.tar`]) {
      const answer = await api("GET", path, "bee");
      expect([path, answer.status, answer.bytes.includes(MARKER)]).toEqual([path, 200, true]);
    }
    expect((await api("GET", `/api/threads/${thread}/messages/${toolMessage}/tool`, "bee")).bytes.includes(`${MARKER}-tool`)).toBe(true);
    expect((await api("GET", `/api/threads/${thread}/evidence/${GENERATION}/${SHOT}`, "bee")).bytes).toEqual(JPEG);
    expect((await api("GET", `/api/attachments/${picture}`, "bee")).bytes).toEqual(PNG);
    // A thread's raw events are Admin's (S-1): an admin reads their own conversation's, while Bee's answer 404 below.
    expect((await api("GET", `/api/threads/${await open("boss")}/events`, "boss")).status).toBe(200);
    expect((await api("POST", `/api/threads/${thread}/messages/${messageIds[0]}/file`, "bee", { path: attached })).bytes.includes(PNG)).toBe(true);
    for (const who of ACTORS) expect((await api("GET", "/api/auth/session", who)).status, who).toBe(200);
    expect((await api("GET", "/api/admin-activity", "keys")).status, "the staff member's keys reach admin areas").toBe(200);
    expect((await api("GET", "/api/admin-activity", "roled")).status).toBe(200);
  });

  it("answers 404, or nothing of Bee's, to every way of reading her conversation", async () => {
    const leaked: string[] = [];
    for (const who of ACTORS) {
      for (const [method, path] of contentReads().map((path) => ["GET", path] as const)) {
        const answer = await api(method, path, who);
        if (!leaksNothing(answer)) leaked.push(`${who} ${method} ${path}: ${answer.status}`);
      }
      const file = await api("POST", `/api/threads/${thread}/messages/${messageIds[0]}/file`, who, { path: attached });
      if (!leaksNothing(file)) leaked.push(`${who} POST .../file: ${file.status}`);
      const removed = await api("DELETE", `/api/attachments/${picture}`, who);
      if (removed.status < 400) leaked.push(`${who} DELETE /api/attachments/<Bee's picture>: ${removed.status}`);
      // A turn the actor asks for, in their own conversation: the internal tools search and read nobody else's.
      const own = await open(who);
      const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bot, threadId: own }) });
      expect(minted.status).toBe(201);
      const { token } = await minted.json() as { token: string };
      for (const path of [`/api/internal/session-search?fromBotId=${bot}&q=${MARKER}`, `/api/internal/session-read?fromBotId=${bot}&threadId=${thread}&messageId=${messageIds[0]}`]) {
        const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        const answer = { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
        if (!leaksNothing(answer)) leaked.push(`${who} GET ${path.split("?")[0]}: ${answer.status}`);
      }
    }
    expect(leaked).toEqual([]);
    expect((await api("GET", `/api/attachments/${picture}`, "bee")).bytes, "Bee's picture is still hers").toEqual(PNG);
  }, 120_000);

  it("carries neither Bee's conversation nor her words in anyone else's event stream while she talks", async () => {
    const streams = await Promise.all(ACTORS.map(async (who) => {
      const controller = new AbortController();
      const stream = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${tokens[who]}`, accept: "text/event-stream" }, signal: controller.signal });
      expect(stream.status, who).toBe(200);
      const state = { who, text: "", controller };
      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      const reading = (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            state.text += decoder.decode(value);
          }
        } catch { /* aborted */ }
      })();
      return { state, reading };
    }));
    await talk("bee", thread, `a second line: ${MARKER}-2`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    for (const { state, reading } of streams) {
      state.controller.abort();
      await reading;
      expect(state.text.length, state.who).toBeGreaterThan(0);
      expect([state.who, state.text.includes(thread), state.text.includes(MARKER)]).toEqual([state.who, false, false]);
    }
  }, 60_000);

  it("serves Bee's attached picture to nobody else, even by its name", async () => {
    const leaked: string[] = [];
    for (const who of ACTORS) {
      const answer = await api("GET", `/api/attachments/${picture}`, who);
      if (!leaksNothing(answer)) leaked.push(`${who}: ${answer.status}`);
    }
    expect(leaked).toEqual([]);
  });
});
