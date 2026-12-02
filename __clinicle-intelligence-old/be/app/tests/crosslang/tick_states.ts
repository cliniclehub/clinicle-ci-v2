// Seeded scheduling states for the Node server's own RoutineManager (be/ai/server/routines.ts), shared by
// test_tick_parity.py's driver (tick_driver.ts) and the contract driver (../contract/tick_shadow_driver.ts). Synthetic
// data only.
//
// A state is a routines.json (routines of every schedule type, overlap mode, target and option; runs queued, running,
// waiting on a person or a hand-off, retried, deferred, finished in every way, near and past MAX_RUNS), stub options
// whose answers come from a seeded generator (a bot's state, a paused bot, a task, a joined conversation, a results
// chat, a hand-off, an engine's reset, checks, a start that fails, an interrupt that changes things while the tick
// waits, a callback that throws), a time zone and a clock: injected, fixed between steps, or (`moving`) a millisecond on
// at every read. Then steps: the clock moves (by a minute, to a routine's due instant, 12 h after it to the millisecond,
// days), events arrive, people run, cancel, pause and resume, and the scheduler ticks. `runState` sets the given shadow
// hook for the state's life and calls `after` after the manager is built, after it starts, and after each tick. Every
// start and interrupt also logs a few microtasks after it, so a transcript shows where the tick went on between them.
// TARGETED are fixed states the generator rarely reaches: a routine turned off by its computer not starting (and the
// near misses), threadless waits behind a due routine, startup runs at an interval's end, results chats, many routines
// due at once under both overlap modes.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RoutineManager, nextOccurrence, type Routine, type RoutineManagerOptions, type RoutineRun, type RoutineSchedule } from "../../../ai/server/routines.ts";
import { setShadowHook, type ShadowHook } from "../../../ai/server/shadow-hook.ts";

export interface StateRequest { seed: number; zones: readonly string[] }

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const CATCH_UP = 12 * HOUR;
const BASES = [Date.UTC(2026, 2, 8, 6, 30), Date.UTC(2026, 2, 29, 0, 45), Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2026, 10, 1, 5, 50),
  Date.UTC(2026, 10, 24, 8, 0), Date.UTC(2025, 5, 15, 12, 0), Date.UTC(2027, 0, 10, 23, 59), Date.UTC(2028, 1, 29, 3, 0)];
const BOTS = ["bot-a", "bot-b", "bot-c"];
const CRONS = ["0 9 * * *", "*/15 * * * *", "30 8 * * 1-5", "0 0 1 * *", "0 12 * * 0", "45 1 * * *"];
const CRON_ZONES = ["UTC", "America/New_York", "Europe/London", "Asia/Kolkata", "Australia/Lord_Howe"];
const ERRORS = ["Clinicle Intelligence restarted while this routine was running", "Stopped after reaching the 30-minute run limit",
  "The assigned bot no longer exists", "Synthetic failure", "Alpha's cloud desktop didn't start.", "Beta's cloud desktop didn't start.",
  "This computer was offline for more than 12 hours after the scheduled time", "Skipped because the previous run of this routine is still waiting", ""];
const STEPS = [0, 1_000, 59_000, 10 * MIN, 31 * MIN, HOUR, CATCH_UP - 1, CATCH_UP, CATCH_UP + 1, 13 * HOUR, 2 * DAY, 8 * DAY];
const NO_STARTS = ["Alpha's cloud desktop didn't start.", "Beta's cloud desktop didn't start."];
const THROWERS = ["emit", "onRunChanged", "onRunFailed", "onRunCut", "botState"] as const;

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

const minuteOf = (at: number) => Math.floor(at / MIN) * MIN;
const days = (g: Gen, low: number) => [...new Set(Array.from({ length: g.int(low, 6) }, () => g.int(0, 6)))].sort((a, b) => a - b);

function schedule(g: Gen, now: number): RoutineSchedule {
  const kind = g.pick(["once", "daily", "daily", "interval", "interval", "interval", "cron", "limit_reset"] as const);
  if (kind === "once") return { type: "once", at: minuteOf(now + g.int(-40, 40) * HOUR / 2) + (g.chance(0.2) ? 0 : g.int(0, 59) * 1000) };
  if (kind === "daily") {
    const time = `${String(g.int(0, 23)).padStart(2, "0")}:${String(g.pick([0, 15, 30, 45, 59])).padStart(2, "0")}`;
    return { type: "daily", time, weekdays: g.chance(0.5) ? [0, 1, 2, 3, 4, 5, 6] : days(g, 1) };
  }
  if (kind === "interval") {
    const everyMinutes = g.pick([5, 15, 30, 60, 90, 240, 1440]);
    const anchorAt = minuteOf(now - g.int(0, 10 * 24) * HOUR - g.int(0, 59) * MIN);
    const out: RoutineSchedule = { type: "interval", everyMinutes, anchorAt };
    if (g.chance(0.4)) { const picked = days(g, 1); if (picked.length < 7) out.weekdays = picked; }
    if (g.chance(0.35)) {
      const start = g.int(0, 20 * 60 - everyMinutes), end = Math.min(24 * 60 - 1, start + everyMinutes + g.int(0, 6 * 60));
      if (end - start >= everyMinutes) out.window = { start: `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`, end: `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}` };
    }
    if (g.chance(0.25)) out.endsAt = Math.max(anchorAt, now + g.int(-3 * 24, 3 * 24) * HOUR);
    return out;
  }
  if (kind === "cron") return { type: "cron", expression: g.pick(CRONS), timeZone: g.pick(CRON_ZONES) } as RoutineSchedule;
  return { type: "limit_reset", engine: g.pick(["claude", "codex"]), repeat: g.pick(["once", "every_reset"] as const),
    at: g.chance(0.85) ? minuteOf(now + g.int(-16, 6) * HOUR) + 60_000 : null };
}

/** When the routine next runs, as the manager would have left it, or a boundary of lateness from now. */
function nextRunOf(g: Gen, sched: RoutineSchedule, now: number, enabled: boolean): number | null {
  if (!enabled && g.chance(0.85)) return null;
  if (sched.type === "once" || sched.type === "limit_reset") return sched.at;
  const late = g.pick([0, 0, 1, 59_000, 11 * HOUR + 59 * MIN, CATCH_UP - 1, CATCH_UP, CATCH_UP + 1, 13 * HOUR, 3 * DAY, -HOUR, -2 * MIN]);
  if (g.chance(0.4)) return now - late;
  try { return nextOccurrence(sched, now - g.pick([0, HOUR, 6 * HOUR, CATCH_UP + MIN, 2 * DAY])); } catch { return null; }
}

/** Logs `name` at each of the next few microtasks. */
function ruler(log: (...parts: unknown[]) => void, name: string): void {
  let depth = 0;
  const step = () => { log("microtask", name, depth); if (++depth < 6) queueMicrotask(step); };
  queueMicrotask(step);
}

/** A routine's last runs failed because its cloud computer did not start (1 to 3 of them, alike or not, one maybe from
 * before its last change), and a run of it is queued: the paused bot fails it the same way. */
function noStartStreak(g: Gen, now: number, owners: Routine[], fileRuns: RoutineRun[]): { botId: string; error: string } | null {
  const routine = owners.find((one) => one.target === "bot" && one.enabled && !one.checks);
  if (!routine) return null;
  const error = g.pick(NO_STARTS);
  routine.updatedAt = Math.min(routine.updatedAt, now - 10 * HOUR);
  const count = g.pick([1, 2, 2, 3]);
  for (let index = 0; index < count; index += 1) {
    const createdAt = g.chance(0.1) ? routine.updatedAt - g.pick([0, 1]) : now - (index + 1) * HOUR;
    fileRuns.push({ id: `streak-${index}-${g.int(0, 1e9)}`, routineId: routine.id, routineName: routine.name, target: "bot", botId: routine.botId,
      runOn: "cloud", scheduledFor: createdAt, status: g.chance(0.9) ? "failed" : "completed", manual: false, triggerSource: "schedule", createdAt,
      finishedAt: now - index * MIN - 1, error: g.chance(0.85) ? error : g.pick(NO_STARTS) });
  }
  fileRuns.push({ id: `streak-q-${g.int(0, 1e9)}`, routineId: routine.id, routineName: routine.name, prompt: "Synthetic prompt", target: "bot",
    botId: routine.botId, runOn: "cloud", scheduledFor: now - MIN, status: "queued", manual: true, triggerSource: "manual", createdAt: now - MIN });
  return { botId: routine.botId, error };
}

let threadCounter = 0;
function routines(g: Gen, now: number): Routine[] {
  return Array.from({ length: g.int(1, 8) }, (_, index) => {
    const target = g.chance(0.85) ? "bot" as const : "room-goal" as const;
    const sched = schedule(g, now);
    const enabled = g.chance(0.8);
    const routine: Routine = {
      id: `routine-${index}-${g.int(0, 1e9)}`, name: `Synthetic routine ${index}`, prompt: g.chance(0.95) ? `Check the synthetic queue ${index}` : "",
      target, botId: g.pick(BOTS), runOn: g.pick(["maus", "cloud"] as const), enabled, schedule: sched, durationMinutes: 30,
      nextRunAt: nextRunOf(g, sched, now, enabled), createdAt: now - 30 * DAY, updatedAt: now - g.int(0, 40) * DAY - g.int(0, 3600_000),
    };
    if (target === "room-goal" && g.chance(0.7)) routine.groupId = `group-${g.int(1, 3)}`;
    if (g.chance(0.3)) routine.overlap = "queue";
    if (g.chance(0.25)) routine.runOnStartup = true;
    if (g.chance(0.3)) routine.timeoutMinutes = g.pick([5, 30, 120, 240]);
    if (target === "bot" && g.chance(0.18)) {
      routine.checks = g.chance(0.5) ? ["mail"] : ["calendar", "runs"];
      if (g.chance(0.5)) routine.wakeAt = now + g.int(-3, 3) * HOUR;
      if (g.chance(0.5)) routine.checkedAt = now - g.int(0, 5) * HOUR;
    }
    if (g.chance(0.2)) { routine.skippedRuns = g.int(1, 9); routine.lastSkippedAt = now - g.int(0, 48) * HOUR; }
    if (!enabled && g.chance(0.3)) routine.heldFor = g.pick(["plan_cancelled", "no_engine", "no_connections"] as const);
    if (target === "bot" && g.chance(0.4)) routine.resultsThreadId = `results-${g.int(1, 3)}`;
    if (g.chance(0.2)) routine.sourceThreadId = `source-${g.int(1, 3)}`;
    return routine;
  });
}

function runs(g: Gen, now: number, owners: Routine[], many: boolean): RoutineRun[] {
  const count = many ? g.int(1_990, 2_010) : g.int(0, 30);
  // A checked routine near its day's cap of AI runs (routine-check-pacing.ts): 22 to 26 runs of found items today.
  const checked = owners.find((routine) => routine.checks);
  const capped = checked && g.chance(0.3) ? Array.from({ length: g.int(22, 26) }, (_, index): RoutineRun => ({
    id: `capped-${index}-${g.int(0, 1e9)}`, routineId: checked.id, routineName: checked.name, target: "bot", botId: checked.botId, runOn: "maus",
    scheduledFor: now - index * HOUR / 2, status: g.pick(["completed", "failed"] as const), manual: false, triggerSource: "schedule",
    createdAt: now - index * HOUR / 2 - g.int(0, 2) * MIN, finishedAt: now - index * HOUR / 2, checkKey: `cap-${index}`,
  })) : [];
  return [...capped, ...Array.from({ length: count }, (_, index) => {
    const routine = g.chance(0.9) ? g.pick(owners) : undefined;
    const status = many && g.chance(0.97) ? g.pick(["completed", "failed", "missed", "cancelled"] as const)
      : g.pick(["queued", "queued", "running", "waiting", "waiting", "completed", "failed", "failed", "missed", "cancelled"] as const);
    const trigger = routine ? g.pick(["schedule", "schedule", "manual", "startup", undefined] as const) : "webhook" as const;
    const target = routine?.target ?? "bot";
    const createdAt = now - g.int(0, 3 * 24) * HOUR - g.int(0, 3600_000);
    const run: RoutineRun = {
      id: `run-${index}-${g.int(0, 1e9)}`, routineId: routine?.id ?? g.pick(["wh_synthetic1", "routine-gone"]), routineName: routine?.name ?? "Synthetic event",
      target, botId: routine?.botId ?? g.pick(BOTS), runOn: g.pick(["maus", "cloud"] as const), scheduledFor: createdAt + g.int(-2, 2) * MIN,
      status, manual: trigger === "manual" || (trigger === undefined && g.chance(0.3)), createdAt,
    };
    if (trigger) run.triggerSource = trigger;
    if (routine?.groupId) run.groupId = routine.groupId;
    if (g.chance(0.85)) run.prompt = g.chance(0.95) ? "Synthetic prompt" : "";
    if (g.chance(0.4)) run.timeoutMinutes = g.pick([5, 30, 120]);
    if (trigger === "webhook") { run.webhookId = "wh_synthetic1"; run.deliveryId = `delivery-${index}`; if (g.chance(0.3)) run.sameConversation = true; }
    if (g.chance(0.15)) run.retried = g.pick(["restarted", "failed", "rate_limited"] as const);
    if (status === "queued") {
      if (g.chance(0.4)) run.retryAt = now + g.int(-90, 90) * 1000 * (g.chance(0.5) ? 1 : 60);
      if (g.chance(0.3)) { run.deferredAt = now - g.pick([0, 10 * MIN, 30 * MIN - 1, 30 * MIN, 2 * HOUR]); if (g.chance(0.3)) run.deferredNoticeAt = run.deferredAt + 30 * MIN; }
      if (g.chance(0.15)) run.checkKey = `chk-${index}`;
      if (g.chance(0.1)) run.threadId = `thread-q${index}`;
    }
    if (status === "running" || status === "waiting") {
      run.startedAt = now - g.pick([0, 4 * MIN, 5 * MIN, 31 * MIN, 2 * HOUR, 5 * HOUR]);
      if (g.chance(0.9)) run.threadId = `thread-r${index}`;
      if (g.chance(0.3)) run.waitedMs = g.int(0, 40) * MIN;
    }
    if (status === "waiting") {
      run.waitingSince = now - g.pick([0, 10 * MIN, 29 * MIN, 30 * MIN, 31 * MIN, 3 * HOUR, 14 * HOUR]);
      if (g.chance(0.6)) run.asked = { approval: g.chance(0.5), subject: "to use a synthetic tool", since: run.waitingSince + g.int(0, 5) * MIN };
      run.attention = g.chance(0.5) ? "Waiting for your approval to use a synthetic tool" : "Waiting for work it handed on to finish";
    }
    if (["completed", "failed", "missed", "cancelled"].includes(status)) {
      run.finishedAt = createdAt + g.int(0, 90) * MIN;
      if (status !== "completed") run.error = g.pick(ERRORS);
      if (g.chance(0.3)) run.threadId = `thread-f${index}`;
      if (routine?.checks && g.chance(0.6)) run.checkKey = `chk-${index}`;
    }
    if (target === "room-goal" && g.chance(0.3)) run.goalStatus = g.pick(["needs-input", "paused", "completed", "failed"] as const);
    return run;
  })];
}

interface Transcript { lines: string[] }

/** One state, start to end. Returns the decisions it showed and its transcript. */
export async function runState(request: StateRequest, index: number, hook: ShadowHook | null, after: (manager: RoutineManager, moving: boolean) => Promise<void> = async () => {}): Promise<{ transcript: string[]; moving: boolean }> {
  const g = generator(request.seed * 1_000_003 + index);
  const more = generator(request.seed * 7_919 + index);
  threadCounter = 0;
  const zone = g.pick(request.zones);
  process.env.TZ = zone;
  const base = g.pick(BASES) + g.int(-3 * 24, 3 * 24) * HOUR + g.int(0, 59) * MIN + (g.chance(0.2) ? g.int(0, 59_999) : 0);
  const moving = g.chance(0.15);
  let now = base;
  const clock = () => (moving ? now++ : now);
  const owners = routines(g, base);
  const many = g.chance(0.025);
  const fileRuns = runs(g, base, owners, many);
  const streak = more.chance(0.2) ? noStartStreak(more, base, owners, fileRuns) : null;
  const launchId = g.chance(0.3) ? `launch-${g.int(1, 2)}` : undefined;
  const dir = mkdtempSync(join(tmpdir(), "omb-tick-"));
  const file = join(dir, "routines.json");
  writeFileSync(file, JSON.stringify({ version: 1, routines: owners, runs: fileRuns, routineRequestReceipts: [], webhookRunReceipts: [],
    ...(g.chance(0.3) ? { startupLaunchId: `launch-${g.int(1, 2)}` } : {}) }));
  const transcript: Transcript = { lines: [] };
  const log = (...parts: unknown[]) => transcript.lines.push(JSON.stringify(parts));
  const botStates = Object.fromEntries(BOTS.map((bot) => [bot, g.pick(["ready", "ready", "busy", "missing"] as const)]));
  if (streak) botStates[streak.botId] = "ready";
  const present = (p: number) => g.chance(p);
  const thrower = more.chance(0.03) ? { name: more.pick(THROWERS), at: more.int(1, 12) } : null;
  let thrown = 0;
  /** Throws, synchronously, at the thrower's chosen call of `name`. */
  const maybeThrow = (name: (typeof THROWERS)[number]) => {
    if (thrower?.name === name && ++thrown === thrower.at) throw new Error(`Synthetic ${name} failure`);
  };
  let manager: RoutineManager | null = null;
  const base0 = { eventId: "e", provider: "claude", createdAt: "2026-01-01T00:00:00.000Z" };
  const event = (threadId: string, rest: Record<string, unknown>) => manager?.handleRuntimeEvent({ ...base0, threadId, ...rest } as never);
  const options: RoutineManagerOptions = {
    file, now: clock,
    botState: (botId) => { maybeThrow("botState"); const state = g.chance(0.1) ? g.pick(["ready", "busy", "missing"] as const) : botStates[botId] ?? "missing"; log("botState", botId, state); return state; },
    createTask: (botId, _title, run) => { const task = g.chance(0.9) ? { threadId: g.chance(0.97) ? `task-${++threadCounter}` : "" } : null; log("createTask", botId, run?.id, task); return task; },
    startTurn: async (botId, threadId, _prompt, runOn, trigger) => {
      log("startTurn", botId, threadId, runOn, trigger);
      ruler(log, "startTurn");
      const roll = g.next();
      if (roll < 0.08) throw Object.assign(new Error("Synthetic thread busy"), { code: "thread_busy" });
      if (roll < 0.12) throw new Error("Synthetic engine did not start");
      if (roll < 0.3) event(threadId, { type: "turn.started" });
      if (roll > 0.95) manager?.close();
    },
  };
  if (present(0.8)) options.goalState = (_groupId, botId) => { const state = g.pick(["ready", "ready", "busy", "missing"] as const); log("goalState", botId, state); return state; };
  if (present(0.5)) options.pausedText = (botId) => { const text = g.chance(0.85) ? null : g.pick(["Starter Cloud keeps this bot asleep", "Alpha's cloud desktop didn't start."]); log("pausedText", botId, text); return text; };
  if (streak) {
    const otherwise = options.pausedText;
    options.pausedText = (botId) => {
      if (botId !== streak.botId || more.chance(0.1)) return otherwise?.(botId) ?? null;
      log("pausedText", botId, streak.error);
      return streak.error;
    };
  }
  if (present(0.5)) options.joinConversation = (run) => { const joined = g.chance(0.7) ? null : `joined-${g.int(1, 3)}`; log("join", run.id, joined); return joined; };
  if (present(0.7)) options.createGoalTask = (groupId) => { const task = g.chance(0.85) ? { threadId: `goal-${++threadCounter}` } : null; log("createGoalTask", groupId, task); return task; };
  if (present(0.6)) options.resolveResultsThread = (routine) => { const out = g.chance(0.2) ? undefined : { threadId: `results-${g.int(1, 3)}`, ...(g.chance(0.3) ? { main: true as const } : {}) }; log("resolve", routine.id, out); return out; };
  if (present(0.6)) options.handedOffWorkLive = (threadId) => { const live = g.chance(0.4); log("handedOff", threadId, live); return live; };
  if (present(0.6)) options.hasPendingDelegations = (threadId) => { const pending = g.chance(0.4); log("pending", threadId, pending); return pending; };
  if (present(0.7)) options.limitResetAt = (engine) => { const at = g.chance(0.2) ? null : minuteOf(now + g.int(-14, 8) * HOUR); log("limitResetAt", engine, at); return at; };
  if (present(0.9)) options.emit = (payload) => { maybeThrow("emit"); log("emit", payload.kind, (payload.run as RoutineRun | undefined)?.status ?? (payload.routine as Routine | undefined)?.nextRunAt); };
  if (present(0.9)) options.onRunChanged = (run) => { maybeThrow("onRunChanged"); log("changed", run.id, run.status); };
  if (present(0.9)) options.onRunFailed = (run, alert) => { maybeThrow("onRunFailed"); log("failed", run.id, run.status, alert === undefined ? "no alert" : alert); };
  if (present(0.9)) options.onRunDeferred = (run, alert) => log("deferred", run.id, alert === undefined ? "no alert" : alert);
  if (present(0.9)) options.onRunCut = (run) => { maybeThrow("onRunCut"); log("cut", run.id); };
  if (present(0.7)) options.startGoal = async (_groupId, threadId, _prompt, botId, runId) => { log("startGoal", threadId, botId, runId); ruler(log, "startGoal"); if (g.chance(0.1)) throw new Error("Synthetic room refused"); };
  options.interruptTurn = async (botId, threadId) => {
    log("interruptTurn", botId, threadId);
    ruler(log, "interruptTurn");
    if (g.chance(0.1)) event(threadId, { type: "turn.completed", ok: g.chance(0.5) });
    if (g.chance(0.03)) manager?.removeForBot("bot-c");
  };
  if (present(0.8)) options.interruptGoal = async (_groupId, threadId, outcome) => { log("interruptGoal", threadId, outcome?.status); ruler(log, "interruptGoal"); };
  if (present(0.6)) {
    let checkCounter = 0;
    options.checks = {
      check: (routine, context) => {
        log("check", routine.id, context.manual, context.hold);
        const roll = g.next();
        return Promise.resolve(roll < 0.4 ? {} : roll < 0.7 && !context.hold ? { run: { prompt: "Synthetic items", key: `found-${++checkCounter}` } }
          : roll < 0.85 ? { trouble: "Synthetic mail is not connected" } : { wakeAt: now + g.int(1, 6) * HOUR });
      },
      release: (key) => log("release", key),
      settled: (run) => log("settled", run.id, run.status),
    };
  }
  if (launchId !== undefined) options.launchId = launchId;
  if (g.chance(0.1)) options.skipStartupRuns = true;

  setShadowHook(hook);
  const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const disk = () => { try { log("file", readFileSync(file, "utf8")); } catch { log("file", null); } };
  try {
    manager = new RoutineManager(options);
    await after(manager, moving);
    disk();
    if (g.chance(0.5)) { manager.start(); manager.stop(); await settle(); await after(manager, moving); disk(); }
    const steps = g.int(3, 7);
    for (let step = 0; step < steps; step += 1) {
      const list = manager.listRoutines(), active = manager.listRuns().filter((run) => ["queued", "running", "waiting"].includes(run.status));
      const roll = g.next();
      if (roll < 0.35 && list.length) {
        const routine = g.pick(list);
        const due = routine.nextRunAt ?? now;
        now = due + g.pick([0, 0, 1, -1, CATCH_UP, CATCH_UP + 1, CATCH_UP - 1, 30 * MIN, 59_000]);
      } else {
        now += g.pick(STEPS);
      }
      for (const bot of BOTS) if (g.chance(0.2)) botStates[bot] = g.pick(["ready", "busy", "missing"] as const);
      const action = g.next();
      try {
        if (action < 0.15 && list.length) manager.runNow(g.pick(list).id);
        else if (action < 0.25 && active.length) await manager.cancelRun(g.pick(active).id, g.chance(0.5) ? "Synthetic stop" : undefined);
        else if (action < 0.45) {
          const working = active.filter((run) => run.threadId && run.status !== "queued");
          if (working.length) {
            const run = g.pick(working);
            const kind = g.pick(["turn.started", "turn.completed", "request.opened", "request.resolved"] as const);
            if (kind === "turn.completed") event(run.threadId!, { type: kind, ok: g.chance(0.7), ...(g.chance(0.2) ? { stopReason: "cancelled" } : {}) });
            else if (kind === "request.opened") event(run.threadId!, { type: kind, requestType: "permission", tool: "synthetic", summary: "a synthetic step" });
            else if (kind === "request.resolved") event(run.threadId!, { type: kind, behavior: "allow", source: g.pick(["user", "timeout"] as const) });
            else event(run.threadId!, { type: kind });
          }
        } else if (action < 0.52) manager.enqueueWebhook({ webhookId: "wh_synthetic1", webhookName: "Synthetic hook", prompt: "Synthetic event", botId: g.pick(BOTS), runOn: "maus", deliveryId: `d-${step}-${g.int(0, 3)}`, receivedAt: now });
        else if (action < 0.6 && list.length) { const routine = g.pick(list); manager.update(routine.id, { enabled: !routine.enabled }); }
        else if (action < 0.64) manager.holdFor(g.chance(0.5) ? [] : [g.pick(["plan_cancelled", "no_engine", "no_connections"] as const)]);
        else if (action < 0.68) manager.retimeLimitResets();
      } catch (error) {
        log("threw", (error as Error).message);
      }
      await settle();
      await manager.tick();
      await settle();
      await after(manager, moving);
      disk();
    }
    manager.close();
    await settle();
  } catch (error) {
    log("state threw", (error as Error).message);
  } finally {
    setShadowHook(null);
    rmSync(dir, { recursive: true, force: true });
  }
  await settle();
  return { transcript: transcript.lines, moving };
}

/** Ids numbered by first appearance, so two runs of one state compare whatever ids randomUUID gave. */
export function numbered(lines: string[]): string {
  const ids = new Map<string, number>();
  return lines.join("\n").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return `#${ids.get(id)}`;
  });
}

interface Targeted { name: string; routines: Routine[]; runs: RoutineRun[]; options?: Partial<RoutineManagerOptions>; start?: boolean; steps?: number[] }

const AT = Date.UTC(2026, 10, 24, 8, 0);
const DAILY: RoutineSchedule = { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] };
const fixedRoutine = (id: string, more: Partial<Routine> = {}): Routine => ({
  id, name: "Synthetic routine", prompt: "Check the synthetic queue", target: "bot", botId: "bot-a", runOn: "cloud", enabled: true, durationMinutes: 30,
  createdAt: AT - 10 * DAY, updatedAt: AT - 5 * DAY, schedule: DAILY, nextRunAt: AT, ...more,
});
const fixedRun = (id: string, routineId: string, status: RoutineRun["status"], more: Partial<RoutineRun> = {}): RoutineRun => ({
  id, routineId, routineName: "Synthetic routine", prompt: "Synthetic prompt", target: "bot", botId: "bot-a", runOn: "cloud", scheduledFor: AT - DAY,
  status, manual: false, triggerSource: "schedule", createdAt: AT - DAY, ...more,
});

export const TARGETED: readonly Targeted[] = [
  ...([
    ["two earlier alike", [NO_STARTS[0]!, NO_STARTS[0]!], 0], ["three earlier alike", [NO_STARTS[0]!, NO_STARTS[0]!, NO_STARTS[0]!], 0],
    ["earlier differ", [NO_STARTS[0]!, NO_STARTS[1]!], 0], ["one earlier", [NO_STARTS[0]!], 0],
    ["earlier before the last change", [NO_STARTS[0]!, NO_STARTS[0]!], -6 * DAY], ["earlier at the last change", [NO_STARTS[0]!, NO_STARTS[0]!], null],
  ] as const).map(([label, errors, shift]): Targeted => ({
    name: `no start: ${label}`,
    routines: [fixedRoutine("r1", { nextRunAt: AT - MIN })],
    runs: errors.map((error, index) => fixedRun(`f${index}`, "r1", "failed", {
      createdAt: shift === null ? AT - 5 * DAY : AT - (index + 1) * HOUR + shift, finishedAt: AT - (index + 1) * HOUR + 1_000, error })),
    options: { pausedText: () => NO_STARTS[0]! },
  })),
  ...[31 * MIN, 30 * MIN, 29 * MIN].map((since): Targeted => ({
    name: `threadless wait ${since / MIN} min`,
    routines: [fixedRoutine("r1", { schedule: { type: "interval", everyMinutes: 60, anchorAt: AT - DAY }, nextRunAt: AT })],
    runs: [fixedRun("w1", "r1", "waiting", { startedAt: AT - HOUR, waitingSince: AT - since, attention: "Waiting for your answer" })],
    options: { handedOffWorkLive: () => true },
  })),
  ...[-1, 0, 1].map((shift): Targeted => ({
    name: `startup at an interval's end ${shift}`, start: true,
    routines: [fixedRoutine("r1", { runOnStartup: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: AT - DAY, endsAt: AT + shift }, nextRunAt: AT + HOUR })],
    runs: [],
  })),
  ...([
    ["empty to empty", "", { threadId: "" }], ["one to main", "x", { threadId: "x", main: true }], ["empty to one", "", { threadId: "y" }],
    ["none to empty", undefined, { threadId: "" }], ["one to none", "x", undefined],
  ] as const).map(([label, current, answer]): Targeted => ({
    name: `results chat ${label}`,
    routines: [fixedRoutine("r1", { ...(current === undefined ? {} : { resultsThreadId: current }), nextRunAt: AT - MIN })], runs: [],
    options: { resolveResultsThread: () => answer },
  })),
  {
    name: "many due under queue and skip, manual and startup runs queued", steps: [0, MIN, 13 * HOUR],
    routines: Array.from({ length: 40 }, (_, index) => fixedRoutine(`r${index}`, { overlap: index % 2 ? "queue" : "skip", nextRunAt: AT - index * MIN })),
    runs: Array.from({ length: 60 }, (_, index) => fixedRun(`q${index}`, `r${index % 40}`, index % 3 ? "queued" : "running", {
      manual: index % 2 === 0, triggerSource: ([undefined, "manual", "startup", "schedule"] as const)[index % 4],
      ...(index % 5 === 0 ? { retryAt: AT } : {}), ...(index % 3 ? {} : { startedAt: AT - 10 * MIN, threadId: `t${index}` }) })),
  },
  { name: "a routine with no runOn", routines: [{ ...fixedRoutine("r1", { nextRunAt: AT - MIN }), runOn: undefined } as unknown as Routine], runs: [] },
];

/** One of TARGETED, start to end, in UTC with a fixed clock. */
export async function runTargeted(index: number, hook: ShadowHook | null, after: () => Promise<void> = async () => {}): Promise<{ transcript: string[] }> {
  const state = TARGETED[index]!;
  process.env.TZ = "UTC";
  const dir = mkdtempSync(join(tmpdir(), "omb-tick-"));
  const file = join(dir, "routines.json");
  writeFileSync(file, JSON.stringify({ version: 1, routineRequestReceipts: [], webhookRunReceipts: [], routines: state.routines, runs: state.runs }));
  const lines: string[] = [];
  const log = (...parts: unknown[]) => lines.push(JSON.stringify(parts));
  let now = AT, threads = 0;
  setShadowHook(hook);
  try {
    const manager = new RoutineManager({
      file, now: () => now, botState: (botId) => { log("botState", botId); return "ready"; },
      createTask: (botId) => { log("createTask", botId); return { threadId: `task-${++threads}` }; },
      startTurn: async (botId, threadId, _prompt, runOn, trigger) => { log("startTurn", botId, threadId, runOn, trigger); ruler(log, "startTurn"); },
      interruptTurn: async (botId, threadId) => { log("interruptTurn", botId, threadId); ruler(log, "interruptTurn"); },
      emit: (payload) => log("emit", payload.kind, (payload.run as RoutineRun | undefined)?.status ?? (payload.routine as Routine | undefined)?.enabled),
      onRunChanged: (run) => log("changed", run.id, run.status),
      onRunFailed: (run, alert) => log("failed", run.id, run.status, run.error, alert === undefined ? "no alert" : alert),
      onRunCut: (run) => log("cut", run.id),
      ...state.options,
    });
    const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
    await after();
    if (state.start) { manager.start(); manager.stop(); await settle(); await after(); }
    for (const step of state.steps ?? [0]) {
      now = AT + step;
      await manager.tick();
      await settle();
      await after();
      log("file", readFileSync(file, "utf8"));
    }
    manager.close();
  } catch (error) {
    log("state threw", (error as Error).message);
  } finally {
    setShadowHook(null);
    rmSync(dir, { recursive: true, force: true });
  }
  return { transcript: lines };
}

