import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { routineVisible, webhookVisible, type RoutineRef, type VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { RoutineManager } from "../routines.ts";
import { WebhookManager } from "../webhooks.ts";
import { activeGroups, AUTOMATION_READ_GROUP, PYTHON_ROUTE_GROUPS } from "./groups.ts";
import { automationState, HOST_HEADER, signHostRequest, startPythonHost, type AutomationReadSources, type InflightRequest, type PythonHost } from "./host.ts";

const owner = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const member = { kind: "session", scopes: ["client"], viewer: "member" } as unknown as RequestAuth;
const open: PythonHost[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const folder = () => {
  const dir = mkdtempSync("/tmp/omb-auto-host-");
  dirs.push(dir);
  return dir;
};

function seeing(kind: "all" | "member"): VisibleSet {
  const all = kind === "all";
  return {
    everything: all, filtersThreads: !all, member: !all,
    bot: (id: string) => all || id !== "b-private", group: (id: string) => all || id !== "g-private",
    hides: (threadId: string) => !all && threadId.startsWith("hidden"),
    routineShown: (ref: RoutineRef) => all || ref.name !== "Someone's own",
  } as unknown as VisibleSet;
}

const PART = { r: "c1".repeat(32), w: "d2".repeat(32) };
const STAMP = { installId: "ab".repeat(16), key: "package-key-1", parts: { name: PART, prompt: PART, schedule: PART, target: PART } };

function managers(dir: string) {
  const routines = new RoutineManager({ file: join(dir, "routines.json"), now: () => 1_790_000_000_000, botState: () => "ready", createTask: () => null, startTurn: async () => {} });
  const webhooks = new WebhookManager({ file: join(dir, "webhooks.json"), now: () => 1_790_000_000_000, botState: () => "ready", enqueue: () => ({ id: "run-1" }) });
  return { routines, webhooks };
}

function sourcesOf(dir: string, frozen = false): AutomationReadSources & ReturnType<typeof managers> {
  const made = managers(dir);
  return { ...made, ingress: () => ({ available: true, baseUrl: "http://127.0.0.1:8800" }), frozen: () => frozen, visible: (auth) => seeing(auth === owner ? "all" : "member") };
}

function post(socketPath: string, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function hostFor(sources: AutomationReadSources | undefined) {
  const dir = folder();
  const key = randomBytes(32);
  const inflight = new Map<string, InflightRequest>([
    ["rid-routines", { auth: member, path: "/api/routines", group: AUTOMATION_READ_GROUP }],
    ["rid-wake", { auth: owner, path: "/api/routines/wake", group: AUTOMATION_READ_GROUP }],
    ["rid-webhooks", { auth: member, path: "/api/webhooks", group: AUTOMATION_READ_GROUP }],
    ["rid-records", { auth: owner, path: "/api/routines", group: "records" }],
  ]);
  const fail = () => { throw new Error("not asked"); };
  const host = await startPythonHost({
    socketPath: join(dir, "host.sock"), key: () => key, inflight,
    handlers: {
      visibility: fail, scrubHeld: (texts) => texts, usageFacts: fail, threadsShown: fail, traceLive: fail, traceTitles: fail, knowledge: fail,
      ...(sources ? { automation: () => sources } : {}),
    },
  });
  open.push(host);
  const ask = async (rid: string, path: string, question: unknown) => {
    const body = JSON.stringify(question);
    const header = signHostRequest(key, { rid, nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path, body: Buffer.from(body) });
    const answer = await post(host.socketPath, path, body, { [HOST_HEADER]: header });
    return { ...answer, body: JSON.parse(answer.text) as Record<string, unknown> };
  };
  return { ask };
}

describe("the automation-read group", () => {
  const group = PYTHON_ROUTE_GROUPS.find((candidate) => candidate.name === AUTOMATION_READ_GROUP)!;

  it("forwards exactly the three GET reads, falls back while the app is down, and is off unless named", () => {
    for (const path of ["/api/routines", "/api/routines/wake", "/api/webhooks"]) expect(group.matches("GET", path), path).toBe(true);
    for (const [method, path] of [["HEAD", "/api/routines"], ["POST", "/api/routines"], ["PATCH", "/api/webhooks"], ["GET", "/api/routines/"],
      ["GET", "/api/routines/r-1"], ["GET", "/api/webhooks/w-1/address"], ["GET", "/api/routine-runs/seen-all"], ["POST", "/api/routines/wake"]] as const) {
      expect(group.matches(method, path), `${method} ${path}`).toBe(false);
    }
    expect({ fallback: group.fallback, body: group.body, context: group.context, prepare: group.prepare, runsToEnd: group.runsToEnd, always: group.always })
      .toEqual({ fallback: true, body: "none", context: undefined, prepare: undefined, runsToEnd: undefined, always: undefined });
    expect(activeGroups([]).groups.map((one) => one.name)).toEqual(["python-health"]);
    expect(activeGroups(["records"]).groups.map((one) => one.name)).not.toContain(AUTOMATION_READ_GROUP);
    expect(activeGroups([AUTOMATION_READ_GROUP]).groups.map((one) => one.name)).toEqual(["python-health", AUTOMATION_READ_GROUP]);
  });
});

const DAILY = { type: "daily" as const, time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] };
const AT = 1_790_000_000_000;
const FILE = {
  version: 1,
  routines: [
    { id: "r-1", name: "Shared", prompt: "Check", target: "bot", botId: "b-1", runOn: "maus", enabled: true, schedule: DAILY, durationMinutes: 30,
      nextRunAt: AT + 3_600_000, createdAt: AT, updatedAt: AT, resultsThreadId: "hidden-results", sourceThreadId: "t-open" },
    { id: "r-2", name: "Someone's own", prompt: "Check", target: "bot", botId: "b-1", runOn: "maus", enabled: true, schedule: DAILY, durationMinutes: 30,
      nextRunAt: AT + 3_600_000, createdAt: AT, updatedAt: AT },
    { id: "r-3", name: "Private bot", prompt: "Check", target: "room-goal", groupId: "g-private", botId: "b-private", runOn: "maus", enabled: false,
      schedule: DAILY, durationMinutes: 30, nextRunAt: null, createdAt: AT, updatedAt: AT },
  ],
  runs: [
    { id: "run-1", routineId: "r-1", routineName: "Shared", target: "bot", botId: "b-1", runOn: "maus", scheduledFor: AT, status: "completed", manual: false,
      createdAt: AT, finishedAt: AT, threadId: "hidden-run" },
    { id: "run-2", routineId: "r-3", routineName: "Private bot", target: "bot", botId: "b-private", runOn: "maus", scheduledFor: AT, status: "failed",
      manual: false, createdAt: AT, finishedAt: AT, threadId: "t-open" },
  ],
  routineRequestReceipts: [], webhookRunReceipts: [],
};

describe("the automation state the host gives", () => {
  it("is the manager's own state for the path the request reads, with the reader's view of it from the same read", () => {
    const dir = folder();
    writeFileSync(join(dir, "routines.json"), JSON.stringify(FILE));
    const sources = sourcesOf(dir);
    expect(sources.routines.stampInstalledPackage("r-1", STAMP)).toBe(true);
    for (const auth of [owner, member]) {
      const visible = sources.visible(auth);
      const state = automationState(sources, "/api/routines", auth) as ReturnType<RoutineManager["readState"]> & { platform: string; seen: Record<string, unknown> };
      expect(state.now).toBe(AT);
      expect(state.platform).toBe(process.platform);
      expect(state.routines.map((one) => one.id)).toEqual(["r-1", "r-2", "r-3"]);
      expect(state.runs.map((one) => one.id)).toEqual(["run-1", "run-2"]);
      expect(state.routines[0]).not.toHaveProperty("installedPackage");
      expect(state.seen).toEqual({
        filtersThreads: auth === member, hiddenThreads: auth === member ? ["hidden-results", "hidden-run"] : [],
        routines: state.routines.map((routine) => routineVisible(routine, visible)), runs: state.runs.map((run) => routineVisible(run, visible)),
      });
      expect(state.seen.routines).toEqual(auth === member ? [true, false, false] : [true, true, true]);
    }
    expect(automationState(sources, "/api/routines/wake", owner)).toEqual({ frozen: false, ...sources.routines.wakeState() });
    expect(automationState(sourcesOf(folder(), true), "/api/routines/wake", owner)).toEqual({ frozen: true });
    expect(automationState(sources, "/api/routines/x", owner)).toBeNull();
  });

  it("gives the webhooks' public list with the reader's view of each", () => {
    const sources = sourcesOf(folder());
    for (const [index, botId] of ["b-1", "b-private"].entries()) sources.webhooks.create({ name: `Hook ${index}`, prompt: "Summarize", botId });
    const ingress = { available: true, baseUrl: "http://127.0.0.1:8800" };
    const hooks = sources.webhooks.list();
    expect(automationState(sources, "/api/webhooks", owner)).toEqual({ webhooks: hooks, attempts: [], ingress, seen: { everything: true, webhooks: [true, true] } });
    const shown = hooks.map((hook) => hook.botId === "b-1");
    expect(shown.filter(Boolean)).toHaveLength(1);
    expect(hooks.map((hook) => webhookVisible(hook, seeing("member")))).toEqual(shown);
    expect(automationState(sources, "/api/webhooks", member)).toMatchObject({ seen: { everything: false, webhooks: shown } });
  });
});

describe("the host's automation question", () => {
  it("answers only a request of the group, with the state its path reads and its own reader's view", async () => {
    const dir = folder();
    writeFileSync(join(dir, "routines.json"), JSON.stringify(FILE));
    const sources = sourcesOf(dir);
    const { ask } = await hostFor(sources);
    const routines = await ask("rid-routines", "/v1/auto-state", {});
    expect(routines.status).toBe(200);
    expect(routines.text).toBe(JSON.stringify(automationState(sources, "/api/routines", member)));
    expect((await ask("rid-wake", "/v1/auto-state", {})).body).toEqual(automationState(sources, "/api/routines/wake", owner));
    expect((await ask("rid-webhooks", "/v1/auto-state", {})).body).toEqual(automationState(sources, "/api/webhooks", member));
  });

  it("refuses other groups, a chosen state, other questions and bad shapes", async () => {
    const { ask } = await hostFor(sourcesOf(folder()));
    const statusOf = async (rid: string, path: string, question: unknown) => (await ask(rid, path, question)).status;
    expect(await statusOf("rid-records", "/v1/auto-state", {})).toBe(403);
    expect(await statusOf("rid-routines", "/v1/auto-state", { path: "/api/webhooks" })).toBe(400);
    expect(await statusOf("rid-routines", "/v1/auto-state", null)).toBe(400);
    expect(await statusOf("rid-routines", "/v1/auto-state", [])).toBe(400);
    expect(await statusOf("rid-routines", "/v1/auto-visibility", { threads: [], refs: [], hooks: [] })).toBe(404);
    expect(await statusOf("rid-records", "/v1/auto-visibility", {})).toBe(403);
    expect(await statusOf("rid-gone", "/v1/auto-state", {})).toBe(401);
  });

  it("fails when the server gave the app no automations", async () => {
    const { ask } = await hostFor(undefined);
    expect(await ask("rid-routines", "/v1/auto-state", {})).toMatchObject({ status: 500, body: { error: "host: this server gave the app no automations" } });
  });

  it("never hands over a webhook's secret, its hash or seal, the webhook key, or a routine's installed package", async () => {
    const dir = folder();
    const sources = sourcesOf(dir);
    const made = ["Lab results", "Bed board", "Pharmacy"].map((name, index) => sources.webhooks.create({ name, prompt: "Summarize the event", botId: `b-${index}` }));
    const rotated = sources.webhooks.rotateSecret(made[0]!.webhook.id)!;
    expect(sources.webhooks.recordUnauthorized(made[1]!.webhook.endpointId, { deliveryId: "d-1" })).not.toBeNull();
    sources.webhooks.test(made[2]!.webhook.id);
    const routine = sources.routines.create({ name: "Daily", prompt: "Check", botId: "b-1", schedule: DAILY });
    expect(sources.routines.stampInstalledPackage(routine.id, STAMP)).toBe(true);
    const stored = JSON.parse(readFileSync(join(dir, "webhooks.json"), "utf8")) as { webhooks: Array<{ secretHash: string; sealedSecret?: string }> };
    const sealKey = readFileSync(join(dir, "webhook-key"), "utf8").trim();
    const secrets = [...made.map((one) => one.secret), rotated.secret];
    const forbidden = [...secrets, ...secrets.map((secret) => createHash("sha256").update(secret).digest("hex")),
      ...stored.webhooks.flatMap((hook) => [hook.secretHash, hook.sealedSecret ?? ""]).filter(Boolean), sealKey, "secretHash", "sealedSecret",
      STAMP.installId, STAMP.key, PART.r, PART.w];
    expect(stored.webhooks.every((hook) => hook.sealedSecret)).toBe(true);
    const { ask } = await hostFor(sources);
    const answers = [(await ask("rid-webhooks", "/v1/auto-state", {})).text, (await ask("rid-routines", "/v1/auto-state", {})).text, (await ask("rid-wake", "/v1/auto-state", {})).text];
    expect(JSON.parse(answers[0]!).webhooks).toHaveLength(3);
    expect(JSON.parse(answers[0]!).attempts.length).toBeGreaterThanOrEqual(2);
    for (const text of answers) for (const value of forbidden) expect(text, value).not.toContain(value);
  });
});

describe("the hidden threads of the automation state", () => {
  it("include a run's source thread that no routine names", () => {
    const dir = folder();
    writeFileSync(join(dir, "routines.json"), JSON.stringify({ ...FILE, runs: [{ ...FILE.runs[0], threadId: "t-open", sourceThreadId: "hidden-source" }] }));
    expect(automationState(sourcesOf(dir), "/api/routines", member)).toMatchObject({ seen: { hiddenThreads: ["hidden-results", "hidden-source"] } });
  });
});

describe("hand edits the automation state carries to the app", () => {
  it("writes an infinity as a number past the double range, not as null", async () => {
    const dir = folder();
    const text = JSON.stringify({ ...FILE, runs: [{ ...FILE.runs[0], scheduledFor: 111_111_111, finishedAt: 222_222_222, output: "Infinity" }] });
    writeFileSync(join(dir, "routines.json"), text.replace("111111111", "1e400").replace("222222222", "-1e400"));
    const { ask } = await hostFor(sourcesOf(dir));
    const answer = await ask("rid-routines", "/v1/auto-state", {});
    expect(answer.text).toContain('"scheduledFor":1e400');
    expect(answer.text).toContain('"finishedAt":-1e400');
    expect((answer.body.runs as unknown[])[0]).toMatchObject({ scheduledFor: Infinity, finishedAt: -Infinity, output: "Infinity" });
  });

  it("names the runs listRuns cannot copy, with what it throws, instead of failing", () => {
    const dir = folder();
    writeFileSync(join(dir, "routines.json"), JSON.stringify({ ...FILE, runs: [FILE.runs[0], { ...FILE.runs[1], denials: 5 }] }));
    const sources = sourcesOf(dir);
    let thrown = "";
    try { sources.routines.listRuns(); } catch (error) { thrown = (error as Error).message; }
    expect(thrown).not.toBe("");
    const state = sources.routines.readState();
    expect(state.uncloned).toEqual({ 1: thrown });
    expect(state.runs.map((run) => run.id)).toEqual(["run-1", "run-2"]);
  });
});
