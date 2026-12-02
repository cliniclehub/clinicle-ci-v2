// SPEC-P34 P3 §4 test 3 on a real server with a throwaway data folder: a made-up clinic (an owner and two staff) and a
// Clinicle support account. CANARY- text is planted wherever content lives: a message and its reply, a file in the
// conversation's folder, a Knowledge Base document, a bot's memory and soul (and so its system prompt), the profile's About
// me, a routine's prompt, a span's detail and error, a turn's reason and who asked, a decision's summary and an admin
// activity row's values and names. Every route support reaches answers it without one. The fake ACP CLI plays the engine.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TraceList } from "../shared/usage-trace.ts";
import { appendAdminAction, flushAdminActivity } from "./admin-activity.ts";
import { appendDecision, flushDecisionLog } from "./decision-log.ts";
import { hashPassword } from "./password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "./people-store.ts";
import { PLATFORM_ROUTES } from "./permissions/platform.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";
import { appendUsage, flushUsageLedger } from "./usage-ledger.ts";
import { appendSpans, flushSpans } from "./usage-trace/spans.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const PASSWORD = "a long enough password";
const PEOPLE = { owner: "owner@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example", support: "support@clinicle.example" } as const;
type Who = keyof typeof PEOPLE;
const CANARY = /CANARY-/;
/** The update check asks the release server over the network; this test reaches no outside service. */
// Licence terms hold no content, and this server configures no licensing: licensing/licensing.e2e.test.ts drives them.
const NOT_SWEPT = new Set(["updates.check", "licensing.access", "licensing.view"]);

posixOnly("SPEC-P34 P3 test 3: nothing support reaches carries content", () => {
  const port = workerPort(28800, 10_000);
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;
  let home = "";
  let data = "";
  let log = "";
  const tokens: Partial<Record<Who, string>> = {};
  const ids = { desk: "", ada: "", thread: "" };

  const api = async (method: string, path: string, as: Who, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${tokens[as]}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, type: res.headers.get("content-type") ?? "", text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
  };
  const ok = async (method: string, path: string, as: Who, body?: unknown) => {
    const answer = await api(method, path, as, body);
    expect(answer.status, `${method} ${path}: ${answer.text.slice(0, 300)}\n${log.slice(-2_000)}`).toBeLessThan(300);
    return answer.body;
  };
  const waitFor = async <T>(read: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T | null> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  const today = () => new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-platform-content-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      profile: { name: "Clinic", aboutMe: "CANARY-about-me" },
      instances: { talk: { driver: "grokAgent", environment: { FAKE_ACP_TEXT_REPLY: "CANARY-reply" }, config: { cli: FAKE_CLI, fullAuto: false } } },
    }));
    const people = createPeopleStore(join(data, PEOPLE_FILE));
    const hash = await hashPassword(PASSWORD, { logN: 14 });
    people.create({ email: PEOPLE.owner, name: "Olive", role: "owner", passwordHash: hash });
    ids.ada = people.create({ email: PEOPLE.ada, name: "Ada", role: "staff", passwordHash: hash }).id;
    people.create({ email: PEOPLE.bob, name: "Bob", role: "staff", passwordHash: hash });
    people.create({ email: PEOPLE.support, name: "Sara", role: "platform", passwordHash: hash });
    people.close();
    // What a failed turn, its tools, a decision and an admin change leave on disk, in the server's own files.
    const now = Date.now();
    await appendUsage(data, {
      at: new Date(now - 60_000).toISOString(), botId: "b-old", botName: "Old desk", threadId: "t-canary", instanceId: "talk", driverKind: "grokAgent", model: "fake-model",
      input: 10, output: 5, costUsd: null, turnId: "turn-1", startedAt: new Date(now - 90_000).toISOString(), endedAt: new Date(now - 60_000).toISOString(),
      outcome: { status: "error", reason: "CANARY-timeout after 30s" }, steps: 1, tools: 1, toolErrors: 1, trigger: { kind: "user", email: PEOPLE.ada, label: "CANARY-Ada" },
    });
    await flushUsageLedger(data);
    appendSpans(data, [{ kind: "tool", id: "t-canary:turn-1:a", threadId: "t-canary", turnId: "turn-1", name: "web_search", detail: "CANARY-the patient's name",
      startedAt: now - 80_000, endedAt: now - 70_000, status: "error", error: "CANARY-timeout after 30s", timedBy: "engine" }], true);
    await flushSpans(data);
    appendDecision(data, { threadId: "t-canary", botId: "b-old", tool: "Bash", summary: "CANARY-summary", decision: "card-shown", source: "level" });
    await flushDecisionLog(data);
    appendAdminAction(data, { category: "config", action: "config.update", changed: ["profile.aboutMe"], before: { "profile.aboutMe": "CANARY-before" }, after: { "profile.aboutMe": "CANARY-after" }, actor: { kind: "cli" } });
    appendAdminAction(data, { category: "conversation", action: "conversation.share", target: { kind: "conversation", id: "t-canary", name: "CANARY-title" }, actor: { kind: "cli" } });
    await flushAdminActivity(data);

    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_VITEST_E2E: "1" },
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
      expect(res.status, `${who}: ${log.slice(-2_000)}`).toBe(200);
      tokens[who] = /=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
    }

    // The owner's bot, with a soul, memory, a Knowledge Base document and a routine.
    ids.desk = (await ok("POST", "/api/bots", "owner", { name: "Desk" })).bot.id;
    await ok("PATCH", `/api/bots/${ids.desk}`, "owner", { modelSelection: { instanceId: "talk", model: "fake-model" }, approvalMode: "ask" });
    await ok("PATCH", `/api/bots/${ids.desk}/profile`, "owner", { soul: "CANARY-soul" });
    await ok("PUT", `/api/bots/${ids.desk}/memory`, "owner", { text: "CANARY-memory" });
    await ok("PUT", `/api/bots/${ids.desk}/knowledge/enabled`, "owner", { enabled: true });
    await ok("POST", `/api/bots/${ids.desk}/knowledge`, "owner", { name: "CANARY-doc.md", text: "CANARY-knowledge text" });
    await ok("POST", "/api/routines", "owner", { name: "Morning check", prompt: "CANARY-routine prompt", botId: ids.desk, enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    // Ada's own conversation, its reply, and a file in its folder.
    ids.thread = (await ok("POST", `/api/bots/${ids.desk}/tasks`, "ada", {})).task.threadId;
    expect((await api("POST", `/api/bots/${ids.desk}/messages`, "ada", { text: "CANARY-what Ada asked", threadId: ids.thread })).status).toBe(202);
    const replied = await waitFor(async () => ((await api("GET", `/api/threads/${ids.thread}/messages?limit=50`, "ada")).body?.messages ?? [])
      .some((line: { role: string; text?: string }) => line.role === "bot" && line.text?.includes("CANARY-reply")));
    expect(replied, log.slice(-3_000)).toBe(true);
    mkdirSync(join(data, "task-workspaces", ids.desk, ids.thread), { recursive: true });
    writeFileSync(join(data, "task-workspaces", ids.desk, ids.thread, "CANARY-file.txt"), "CANARY-file body");
  }, 120_000);
  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await waitForExit(child);
    }
    if (home) await removeTempDir(home);
  });

  it("plants what it looks for: the clinic's own reads carry the canaries", async () => {
    for (const [who, path] of [["ada", `/api/threads/${ids.thread}/messages?limit=50`], ["owner", `/api/bots/${ids.desk}/memory`], ["owner", `/api/bots/${ids.desk}/knowledge`], ["owner", "/api/routines"],
      ["owner", "/api/admin-activity"], ["owner", "/api/bots?messages=0"]] as const) {
      expect([path, CANARY.test((await api("GET", path, who)).text)]).toEqual([path, true]);
    }
  });

  it("answers every route support reaches with JSON and no canary, the trace of each root included", async () => {
    const roots = ((await ok("GET", `/api/usage/traces?from=${today()}&to=${today()}`, "support")) as TraceList).roots;
    // Support's traces are every thread's: Ada's private conversation and the failed turn on disk are both there.
    expect(roots.map((root) => root.id)).toEqual(expect.arrayContaining(["t-canary~turn-1"]));
    expect(roots.some((root) => root.bots.some((bot) => bot.id === ids.desk))).toBe(true);
    const GETS: Record<string, readonly string[]> = {
      "session.view": ["/api/auth/session"], "health.view": ["/api/health"], "edition.view": ["/api/edition"], "brand.view": ["/api/brand"],
      "overview.view": ["/api/platform/overview"], "monitoring.view": ["/api/platform/health"], "audit.view": ["/api/platform/audit"], "updates.view": ["/api/updates/server"],
      "engines.view": ["/api/platform/engines"], "bots.view": ["/api/platform/bots"], "people.view": ["/api/platform/people"],
      "access.catalog": ["/api/access/catalog"], "access.roles": ["/api/access/roles", "/api/access/roles/staff", "/api/access/roles/admin"],
      "access.person": [`/api/access/people/${ids.ada}`], "access-map.view": ["/api/agent-platform/access-map"],
      "traces.list": [`/api/usage/traces?from=${today()}&to=${today()}`],
      "traces.detail": roots.map((root) => `/api/usage/traces/${encodeURIComponent(root.id)}?at=${root.startedAt}`),
    };
    // A new GET in PLATFORM_ROUTES is swept here, or the test fails.
    expect(PLATFORM_ROUTES.filter((route) => route.methods.includes("GET") && !NOT_SWEPT.has(route.id)).map((route) => route.id).sort()).toEqual(Object.keys(GETS).sort());
    const leaks: string[] = [];
    for (const [id, paths] of Object.entries(GETS)) {
      for (const path of paths) {
        const answer = await api("GET", path, "support");
        if (answer.status >= 300 || !answer.type.includes("application/json") || CANARY.test(answer.text)) leaks.push(`${id} ${path}: ${answer.status} ${answer.type} ${answer.text.slice(0, 300)}`);
      }
    }
    expect(leaks, log.slice(-2_000)).toEqual([]);
    const detail = await ok("GET", `/api/usage/traces/${encodeURIComponent("t-canary~turn-1")}`, "support");
    expect(detail.turns[0]).toMatchObject({ status: "error", reasonClass: "timeout" });
    expect(detail.turns[0].children.find((node: { kind: string }) => node.kind === "tool")).toMatchObject({ errorClass: "timeout", detailChars: "CANARY-the patient's name".length });
  });

  it("changes a bot's engine and model, and answers it without content", async () => {
    const changed = await api("PATCH", `/api/platform/bots/${ids.desk}/model`, "support", { instanceId: "talk", model: "grok-4.6" });
    expect([changed.status, CANARY.test(changed.text)], changed.text).toEqual([200, false]);
    expect(changed.body.bot).toMatchObject({ id: ids.desk, engine: { instanceId: "talk", model: "grok-4.6" } });
    const audit = await ok("GET", "/api/admin-activity", "owner");
    expect(JSON.stringify(audit)).toContain("modelSelection");
  });

  it("refuses support Ada's conversation itself, as before", async () => {
    for (const path of [`/api/threads/${ids.thread}/messages`, `/api/bots/${ids.desk}/memory`, `/api/bots/${ids.desk}/knowledge`, "/api/admin-activity", "/api/decisions"]) {
      const refused = await api("GET", path, "support");
      expect([path, refused.status, CANARY.test(refused.text)]).toEqual([path, 403, false]);
    }
  });
});
