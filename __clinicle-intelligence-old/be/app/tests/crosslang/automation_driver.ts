// The Node server's own routine and webhook reads, with python-app/host.ts on a Unix socket, for the Python endpoint's
// parity test. One JSON line in, one out: `run` walks seeded and hand-edited states; at each snapshot it prints the
// asks and the TypeScript answers (with everything the host would say of one snapshot in `record`), registers the asks
// in flight and waits for `next`. Synthetic data only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { routineForViewer, routineRunVisible, routineVisible, type RoutineRef, type VisibleSet } from "../../../ai/server/bot-visibility.ts";
import { AUTOMATION_READ_GROUP } from "../../../ai/server/python-app/groups.ts";
import { automationState, automationStateJson, startPythonHost, type AutomationReadSources, type InflightRequests } from "../../../ai/server/python-app/host.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { routineRunsFor } from "../../../ai/server/routine-run-window.ts";
import { RoutineManager } from "../../../ai/server/routines.ts";
import { createWebhookRoutes } from "../../../ai/server/routes/webhooks.ts";
import type { RouteContext } from "../../../ai/server/routes/table.ts";
import type { WebhookManager } from "../../../ai/server/webhooks.ts";
import { runState } from "./tick_states.ts";

const [socketPath, keyHex] = process.argv.slice(2) as [string, string];
const HOUR = 3_600_000, DAY = 24 * HOUR;
const VIEWERS = ["all", "member", "team"] as const;
type Viewer = (typeof VIEWERS)[number];

function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
type Gen = ReturnType<typeof generator>;

const hash = (text: string) => {
  let value = 2166136261;
  for (let index = 0; index < text.length; index += 1) value = Math.imul(value ^ text.charCodeAt(index), 16777619);
  return value >>> 0;
};

function viewerSet(kind: Viewer, salt: number): VisibleSet {
  const all = kind === "all";
  const key = (value: unknown) => JSON.stringify(value ?? null);
  return {
    everything: all,
    filtersThreads: kind === "team",
    member: !all,
    bot: (id: string) => all || hash(`${salt}b${key(id)}`) % 4 !== 0,
    group: (id: string) => all || hash(`${salt}g${key(id)}`) % 3 !== 0,
    hides: (threadId: string) => !all && hash(`${salt}t${key(threadId)}`) % 5 === 0,
    routineShown: (ref: RoutineRef) => kind !== "team" || hash(`${salt}r${key([ref.botId, ref.name, ref.sourceThreadId, ref.resultsThreadId])}`) % 4 !== 0,
  } as unknown as VisibleSet;
}

interface Hooks { list(): unknown[]; listAttempts(): unknown[] }
interface Current { manager: RoutineManager; hooks: Hooks; ingress: { available: boolean; baseUrl: string; error?: string }; frozen: boolean; salt: number }
let current: Current | null = null;
const viewers = () => Object.fromEntries(VIEWERS.map((kind) => [kind, viewerSet(kind, current!.salt)])) as Record<Viewer, VisibleSet>;

const BOTS = ["bot-a", "bot-b", "bot-c"];
function hooksOf(g: Gen): Hooks {
  const hooks = Array.from({ length: g.int(0, 7) }, (_, index) => {
    const hook: Record<string, unknown> = { id: g.chance(0.95) ? `wh-${index}` : g.pick([index, null]), endpointId: `wh_end${index}`, name: `Synthetic hook ${index}`,
      botId: g.chance(0.95) ? g.pick(BOTS) : g.pick([7, null]), enabled: g.chance(0.8), maxPendingRuns: 3, createdAt: 1_700_000_000_000 + index, updatedAt: 1_700_000_000_500 };
    if (g.chance(0.4)) hook.groupId = g.pick(["group-1", "group-2", "", 4]);
    if (g.chance(0.3)) hook.resultsThreadId = `results-${g.int(1, 3)}`;
    return hook;
  });
  const attempts = Array.from({ length: g.int(0, 9) }, (_, index) => ({
    id: `att-${index}`, webhookId: g.chance(0.9) ? `wh-${g.int(0, 8)}` : g.pick([1, null, "wh-missing"]), deliveryId: `d-${index}`,
    receivedAt: 1_700_000_100_000 + index, outcome: g.pick(["accepted", "duplicate", "rejected", "ignored"]), status: 202, preview: `Synthetic payload ${index}`,
  }));
  return { list: () => structuredClone(hooks), listAttempts: () => structuredClone(attempts) };
}

const QUERIES = ["", "since=0", "since=1700000000000", "from=0&to=99999999999999", "from=1e12", "to=-1", "since=abc", "since=", "thread=",
  "thread=thread-r1", "thread=thread-f3", "thread=thread-q2", "thread=%74hread-r2", "since=0x10", "since=+5", "from=Infinity", "since=1&since=2",
  "from=1767225600000&to=1798761600000", "since=1767225600000&thread=thread-r1", "to=1767225600000", "thread=5", "thread=null", `since=${Date.UTC(2026, 10, 17)}`,
  `from=${Date.UTC(2026, 10, 15)}&to=${Date.UTC(2026, 10, 19)}`];

type Ask = { rid: string; path: string; query: string; viewer: Viewer };
type Answer = { status: number; body: string };

function tsRoutines(manager: RoutineManager, visible: VisibleSet, query: string): Answer {
  try {
    const url = new URL(`http://x/api/routines${query ? `?${query}` : ""}`);
    return { status: 200, body: JSON.stringify({
      routines: manager.listRoutines().filter((routine) => routineVisible(routine, visible)).map((routine) => routineForViewer(routine, visible)),
      runs: routineRunsFor((from, to) => manager.listRuns(from, to), url.searchParams).filter((run) => routineRunVisible(run, visible)),
    }) };
  } catch (error) {
    return { status: 500, body: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) };
  }
}

async function tsWebhooks(state: Current, visible: VisibleSet): Promise<Answer> {
  const route = createWebhookRoutes({ webhooks: state.hooks as unknown as WebhookManager, ingress: () => state.ingress, visible: () => visible });
  let reply: Answer = { status: 0, body: "" };
  await route({
    req: {}, res: {}, url: new URL("http://x/api/webhooks"), path: "/api/webhooks", method: "GET", auth: {},
    json: (_res: unknown, status: number, body: unknown) => { reply = { status, body: JSON.stringify(body) }; },
    readBody: async () => ({}),
  } as unknown as RouteContext);
  return reply;
}

async function tsAnswer(state: Current, ask: Ask): Promise<Answer> {
  const visible = viewers()[ask.viewer];
  if (ask.path === "/api/routines/wake") return { status: 200, body: JSON.stringify(state.frozen ? { hold: false } : state.manager.wakeHold()) };
  if (ask.path === "/api/webhooks") return tsWebhooks(state, visible);
  return tsRoutines(state.manager, visible, ask.query);
}

const sourcesOf = (state: Current): AutomationReadSources => ({
  routines: state.manager, webhooks: state.hooks as unknown as WebhookManager, ingress: () => state.ingress, frozen: () => state.frozen,
  visible: (auth: RequestAuth) => viewers()[(auth as unknown as { viewer: Viewer }).viewer],
});

function recorded(state: Current) {
  const sources = sourcesOf(state);
  return Object.fromEntries(VIEWERS.map((viewer) => [viewer, Object.fromEntries(["/api/routines", "/api/routines/wake", "/api/webhooks"]
    .map((path) => [path, automationStateJson(automationState(sources, path, { viewer } as unknown as RequestAuth)!)]))]));
}

const inflight: InflightRequests = new Map();
const host = await startPythonHost({
  socketPath, key: () => Buffer.from(keyHex, "hex"), inflight,
  handlers: {
    visibility: () => { throw new Error("not asked"); }, scrubHeld: (texts) => texts, usageFacts: () => ({}),
    threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
    knowledge: () => { throw new Error("not asked"); },
    automation: () => sourcesOf(current!),
  },
});

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
const nextLine = async (): Promise<{ op: string } & Record<string, unknown>> => {
  const { value, done } = await lines.next();
  if (done) throw new Error("stdin closed");
  return JSON.parse(value as string) as { op: string };
};
const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

let snapshots = 0;
let recordEvery = 0;
async function snapshot(manager: RoutineManager, g: Gen, every: boolean, edge?: readonly string[]): Promise<void> {
  current = { manager, hooks: hooksOf(g), ingress: g.chance(0.8) ? { available: true, baseUrl: "http://127.0.0.1:8800" } : { available: false, baseUrl: "http://127.0.0.1:8800", error: "listen EADDRINUSE" },
    frozen: g.chance(0.2), salt: g.int(0, 1e6) };
  const asks: Ask[] = [];
  const add = (path: string, viewer: Viewer, query = "") => asks.push({ rid: `rid-${snapshots}-${asks.length}`, path, query, viewer });
  if (every) {
    for (const viewer of VIEWERS) for (const query of [...QUERIES, ...(edge ?? [])]) add("/api/routines", viewer, query);
    for (const viewer of VIEWERS) add("/api/webhooks", viewer);
  } else {
    for (let index = 0; index < 3; index += 1) add("/api/routines", g.pick(VIEWERS), g.pick(QUERIES));
    add("/api/webhooks", g.pick(VIEWERS));
  }
  add("/api/routines/wake", "all");
  const ts = [];
  for (const ask of asks) ts.push(await tsAnswer(current, ask));
  for (const ask of asks) inflight.set(ask.rid, { auth: { viewer: ask.viewer } as unknown as RequestAuth, path: ask.path, group: AUTOMATION_READ_GROUP });
  const record = recordEvery > 0 && (edge !== undefined || snapshots % recordEvery === 0) && manager.readState().runs.length <= 300 ? recorded(current) : undefined;
  out({ op: "snapshot", id: snapshots, asks, ts, ...(record ? { record } : {}) });
  snapshots += 1;
  const reply = await nextLine();
  inflight.clear();
  if (reply.op !== "next") throw new Error(`expected next, got ${reply.op}`);
}

const WEIRD_TIMES: readonly unknown[] = ["1700000000000", "abc", null, true, [1_700_000_000_000], [[1]], {}, { toString: "x" }, -1, 1e300, 0.5, ""];
const WEIRD_IDS: readonly unknown[] = [7, 7.0, null, true, "7", {}, [], "routine-x"];
const FOREIGN = ["C:\\Users\\nurse\\notes.txt", "\\\\ward-share\\files\\list.csv.", "/Users/doc/Desktop/a b.pdf", "/home/clinic/x;", "/Volumes/Backup/2026/,",
  "D:/reports/q1.xlsx:", "see /home/a and /home/a and /home/b", "C:\\a\\1 D:\\b\\2 /home/e/5 /Users/f/6 E:\\c\\3", "x/home/no", "~/Users/no", "file:///Users/no", "C:\\\\double", "\u00a0/home/space\u2028", "/Users/" + "x".repeat(40)];

function customState(index: number): { routines: unknown[]; runs: unknown[]; now: number } {
  const g = generator(9_001 + index);
  const now = Date.UTC(2026, 10, 20, 12, 0) + g.int(0, 3 * DAY);
  const routines = Array.from({ length: g.int(0, 6) }, (_, at) => {
    const routine: Record<string, unknown> = {
      id: g.chance(0.85) ? `routine-${at}` : g.pick(WEIRD_IDS), name: g.chance(0.9) ? `Hand-edited ${at}` : g.pick([5, null]),
      prompt: g.chance(0.97) ? `${g.chance(0.5) ? g.pick(FOREIGN) : "Synthetic"} task ${at}` : g.pick([5, null, undefined, {}, ["a"]]),
      target: "bot", botId: g.chance(0.9) ? g.pick(BOTS) : g.pick(WEIRD_IDS), runOn: g.pick(["maus", "cloud", undefined]), enabled: g.chance(0.7),
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: now + g.int(1, 48) * HOUR,
      createdAt: now - 40 * DAY, updatedAt: now - 2 * DAY,
    };
    if (g.chance(0.3)) routine.attachments = [{ id: `a${at}`, kind: "file", name: "list.csv", path: g.pick(FOREIGN), size: 10 }];
    if (g.chance(0.15)) routine.warning = "a stored warning";
    if (g.chance(0.15)) routine.weekRuns = { ok: 9, total: 9 };
    if (g.chance(0.1)) routine["1"] = "an index-like key";
    if (g.chance(0.3)) routine.resultsThreadId = g.pick(["results-1", "results-2", "thread-r1"]);
    if (g.chance(0.2)) routine.sourceThreadId = g.pick(["source-1", "thread-f3"]);
    if (g.chance(0.1)) routine.installedPackage = { installId: "i", key: "k", parts: {} };
    return routine;
  });
  const ids = routines.map((routine) => routine.id);
  const runs = Array.from({ length: g.chance(0.05) ? g.int(150, 400) : g.int(0, 40) }, (_, at) => {
    const createdAt = now - g.int(0, 10 * 24) * HOUR;
    const run: Record<string, unknown> = {
      id: g.chance(0.95) ? `run-${at}` : g.pick([undefined, null, 3]), routineId: g.chance(0.85) && ids.length ? g.pick(ids) : g.pick(WEIRD_IDS),
      routineName: "Hand-edited", target: "bot", botId: g.chance(0.9) ? g.pick(BOTS) : g.pick(WEIRD_IDS), runOn: "maus",
      scheduledFor: g.chance(0.97) ? createdAt + g.int(-2, 2) * 60_000 : g.pick(WEIRD_TIMES),
      status: g.pick(["completed", "completed", "failed", "missed", "cancelled", "queued", "skipped", 3, null]), manual: false,
      createdAt: g.chance(0.97) ? createdAt : g.pick(WEIRD_TIMES),
    };
    if (g.chance(0.8)) run.finishedAt = g.chance(0.95) ? createdAt + g.int(0, 90) * 60_000 : g.pick(WEIRD_TIMES);
    if (g.chance(0.3)) run.finishedAt = createdAt;
    if (g.chance(0.1)) run.finishedAt = now - 7 * DAY + g.int(-1, 1);
    if (g.chance(0.4)) run.threadId = g.chance(0.9) ? g.pick(["thread-r1", "thread-r2", "thread-f3", "thread-q2", ""]) : g.pick([5, null]);
    if (g.chance(0.2)) run.resultsThreadId = g.pick(["results-1", "results-2"]);
    if (g.chance(0.3)) run.seenAt = g.pick([now - HOUR, 0, null]);
    if (g.chance(0.1)) run.groupId = g.pick(["group-1", ""]);
    return run;
  });
  for (const routine of routines) {
    if (!g.chance(0.4)) continue;
    const at = now - g.int(0, 3) * HOUR;
    for (const status of g.chance(0.5) ? ["completed", "failed"] : ["failed", "completed"]) {
      runs.push({ id: `tie-${runs.length}`, routineId: routine.id, routineName: "Hand-edited", target: "bot", botId: routine.botId, runOn: "maus",
        scheduledFor: at, status, manual: false, createdAt: at, finishedAt: at });
    }
  }
  return { routines, runs, now };
}

async function runCustom(index: number): Promise<void> {
  const state = customState(index);
  const dir = mkdtempSync(join(tmpdir(), "omb-auto-"));
  try {
    const file = join(dir, "routines.json");
    writeFileSync(file, JSON.stringify({ version: 1, routines: state.routines, runs: state.runs, routineRequestReceipts: [], webhookRunReceipts: [] }));
    const manager = new RoutineManager({ file, now: () => state.now, botState: () => "ready", createTask: () => null, startTurn: async () => {} });
    await snapshot(manager, generator(77 + index), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EDGE_NOW = Date.UTC(2026, 10, 20, 12, 0);
/** Numbers JSON.stringify cannot write: each stands in the file's text for the literal beside it. */
const UP = 111_111_111, DOWN = 222_222_222;
/** The window holds only the last day's runs. */
const EDGE_QUERIES = [`from=${EDGE_NOW - DAY}`, `from=${EDGE_NOW - DAY}&to=${EDGE_NOW}`, `to=${EDGE_NOW - 20 * DAY}`, `since=${EDGE_NOW - DAY}`];

/** Hand edits the random states cannot hold: infinities (1e400), and denials listRuns cannot copy, inside and outside
 * the window asked for. */
function edgeStates(): Array<{ routine?: Record<string, unknown>; runs: Array<Record<string, unknown>> }> {
  const run = (index: number, hoursAgo: number, over: Record<string, unknown> = {}) => ({
    id: `edge-${index}`, routineId: "routine-0", routineName: "Edge", target: "bot", botId: "bot-a", runOn: "maus",
    scheduledFor: EDGE_NOW - hoursAgo * HOUR, status: "completed", manual: false, createdAt: EDGE_NOW - hoursAgo * HOUR,
    finishedAt: EDGE_NOW - hoursAgo * HOUR + 60_000, ...over,
  });
  const old = 30 * 24;
  return [
    { runs: [run(1, 1), run(2, 2, { scheduledFor: UP }), run(3, 3), run(4, 4, { scheduledFor: DOWN }), run(5, 5, { scheduledFor: UP })] },
    { runs: [run(1, 1), run(2, old, { status: "failed", finishedAt: UP })] },
    { runs: [run(1, 1, { status: "failed" }), run(2, 2, { createdAt: DOWN, finishedAt: null }), run(3, 3, { finishedAt: DOWN, status: "failed" })] },
    { runs: [run(1, 1, { status: "queued", retryAt: UP })] },
    { runs: [run(1, 1, { status: "queued", retryAt: DOWN })] },
    { routine: { nextRunAt: DOWN }, runs: [] },
    { runs: [run(1, 1), run(2, old, { denials: {} })] },
    { runs: [run(1, 1, { denials: 5, threadId: "thread-r1" }), run(2, 2)] },
    { runs: [run(1, 1), run(2, old, { denials: true }), run(3, old + 1, { denials: { length: 1 } })] },
    { runs: [run(1, 2, { denials: 5 }), run(2, 1, { denials: true }), run(3, old, { denials: {} })] },
    { runs: [run(1, 1, { denials: "ab" }), run(2, 2, { denials: 0 }), run(3, 3, { denials: false, scheduledFor: UP })] },
  ];
}

async function runEdges(): Promise<void> {
  for (const [index, edge] of edgeStates().entries()) {
    const routine = { id: "routine-0", name: "Edge", prompt: "Synthetic", target: "bot", botId: "bot-a", runOn: "maus", enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, durationMinutes: 30, nextRunAt: EDGE_NOW + 48 * HOUR,
      createdAt: EDGE_NOW - 40 * DAY, updatedAt: EDGE_NOW - 2 * DAY, ...edge.routine };
    const text = JSON.stringify({ version: 1, routines: [routine], runs: edge.runs, routineRequestReceipts: [], webhookRunReceipts: [] })
      .replaceAll(String(UP), "1e400").replaceAll(String(DOWN), "-1e400");
    const dir = mkdtempSync(join(tmpdir(), "omb-auto-"));
    try {
      const file = join(dir, "routines.json");
      writeFileSync(file, text);
      const manager = new RoutineManager({ file, now: () => EDGE_NOW, botState: () => "ready", createTask: () => null, startTurn: async () => {} });
      await snapshot(manager, generator(501 + index), true, EDGE_QUERIES);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

out({ ready: true });
for (;;) {
  const ask = await nextLine();
  if (ask.op === "end") break;
  if (ask.op !== "run") continue;
  const { seed, first, count, zones, customFirst, customCount, record } = ask as unknown as { seed: number; first: number; count: number; zones: string[]; customFirst: number; customCount: number; record?: number };
  recordEvery = record ?? 0;
  let moving = 0;
  for (let index = first; index < first + count; index += 1) {
    const g = generator(seed * 31 + index);
    const { moving: moved } = await runState({ seed, zones }, index, null, async (manager, isMoving) => {
      if (!isMoving && manager) await snapshot(manager, g, false);
    });
    if (moved) moving += 1;
  }
  for (let index = customFirst; index < customFirst + customCount; index += 1) await runCustom(index);
  if (customFirst === 0) await runEdges();
  out({ op: "done", snapshots, moving });
}
await host.close();
