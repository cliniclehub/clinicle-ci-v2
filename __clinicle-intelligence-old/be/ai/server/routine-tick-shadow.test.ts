// The routine scheduler's decisions in shadow: with the tick shadow on, every decision is the same as with it off, to
// the microtask; what is shown holds no name, prompt, error text or thread id; and a decision the shadow cannot carry,
// or whose recorder fails, is counted skipped while the manager carries on as before.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TickShow } from "./routine-tick-shadow.ts";
import { RoutineManager, type RoutineManagerOptions, type RoutineRun } from "./routines.ts";
import { setShadowHook, type ShadowHook, type ShadowLibrary } from "./shadow-hook.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  setShadowHook(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const start = Date.parse("2026-11-24T08:00:00Z");
const NAME = "Synthetic name 7Q", PROMPT = "Synthetic prompt 9Z", ERROR = "Synthetic error text 4K";
const NO_START = "Alpha's cloud desktop didn't start.", NO_BOT = "The assigned bot no longer exists";

function watching() {
  const shows: Array<{ input: Record<string, unknown>; output: Record<string, unknown> }> = [];
  const skipped: string[] = [];
  const hook: ShadowHook = (library, input, output) => {
    if (library === "tick") shows.push({ input: structuredClone(input) as Record<string, unknown>, output: structuredClone(output) as Record<string, unknown> });
  };
  hook.wants = (library) => library === "tick";
  hook.skipped = (library, reason) => { if (library === "tick") skipped.push(reason ?? "held"); };
  setShadowHook(hook);
  return { shows, skipped };
}

/** Logs `name` at each of the next few microtasks, so a transcript shows where a decision went on between them. */
function ruler(calls: unknown[], name: string) {
  let depth = 0;
  const step = () => { calls.push(["microtask", name, depth]); if (++depth < 6) queueMicrotask(step); };
  queueMicrotask(step);
}

/** A manager over a routines.json holding a daily routine 13 h late (missed), an interval one 2 h late, a once one at
 * its instant, runs running past their limit, waiting, queued and failed, and two routines whose next failure repeats
 * their last (one the third in a row whose cloud computer did not start); and its transcript. */
function scenario(extra: Partial<RoutineManagerOptions> = {}, { frozen = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-tick-shadow-"));
  dirs.push(dir);
  const file = join(dir, "routines.json");
  const routine = (id: string, schedule: unknown, nextRunAt: number | null, more: Record<string, unknown> = {}) => ({
    id, name: NAME, prompt: PROMPT, target: "bot", botId: "bot-secretly-named", runOn: "maus", enabled: true, schedule, durationMinutes: 30,
    nextRunAt, createdAt: start - 30 * 24 * HOUR, updatedAt: start - 24 * HOUR, resultsThreadId: "thread-results-private", ...more,
  });
  const run = (id: string, routineId: string, status: string, more: Record<string, unknown> = {}): Partial<RoutineRun> => ({
    id, routineId, routineName: NAME, prompt: PROMPT, target: "bot", botId: "bot-secretly-named", runOn: "maus", scheduledFor: start - 2 * HOUR,
    status: status as RoutineRun["status"], manual: false, triggerSource: "schedule", createdAt: start - 2 * HOUR, ...more,
  });
  writeFileSync(file, JSON.stringify({
    version: 1,
    routines: [
      routine("daily-late", { type: "daily", time: "19:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, start - 13 * HOUR),
      routine("interval-late", { type: "interval", everyMinutes: 60, anchorAt: start - 48 * HOUR }, start - 2 * HOUR, { overlap: "queue" }),
      routine("once-now", { type: "once", at: start }, start),
      routine("no-start", { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, start - 60_000, { botId: "bot-asleep", runOn: "cloud" }),
      routine("bot-gone", { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, null, { botId: "bot-gone" }),
    ],
    runs: [
      run("running-long", "interval-late", "running", { startedAt: start - 3 * HOUR, timeoutMinutes: 30, threadId: "thread-private-1" }),
      run("waiting", "interval-late", "waiting", { startedAt: start - HOUR, waitingSince: start - HOUR, threadId: "thread-private-2", attention: "Waiting for your answer" }),
      run("failed", "daily-late", "failed", { finishedAt: start - HOUR, error: ERROR, threadId: "thread-private-3" }),
      run("queued", "once-now", "queued", { scheduledFor: start - HOUR }),
      run("no-start-1", "no-start", "failed", { botId: "bot-asleep", createdAt: start - 2 * HOUR, finishedAt: start - 2 * HOUR + 1_000, error: NO_START }),
      run("no-start-2", "no-start", "failed", { botId: "bot-asleep", createdAt: start - HOUR, finishedAt: start - HOUR + 1_000, error: NO_START }),
      run("bot-gone-1", "bot-gone", "failed", { botId: "bot-gone", finishedAt: start - HOUR, error: NO_BOT }),
      run("bot-gone-2", "bot-gone", "queued", { botId: "bot-gone", manual: true, triggerSource: "manual", createdAt: start - 60_000 }),
    ],
    routineRequestReceipts: [], webhookRunReceipts: [],
  }));
  const calls: unknown[] = [];
  let now = start;
  let task = 0;
  const options: RoutineManagerOptions = {
    file, now: () => now,
    botState: (botId) => { calls.push(["botState", botId]); return botId === "bot-gone" ? "missing" : "ready"; },
    pausedText: (botId) => (botId === "bot-asleep" ? NO_START : null),
    createTask: () => ({ threadId: `thread-made-${++task}` }),
    startTurn: async (botId, threadId, _prompt, runOn, trigger) => { calls.push(["start", botId, threadId, runOn, trigger]); ruler(calls, "start"); },
    interruptTurn: async (botId, threadId) => { calls.push(["interrupt", botId, threadId]); ruler(calls, "interrupt"); },
    emit: (payload) => calls.push(["emit", payload.kind, (payload.run as RoutineRun | undefined)?.status]),
    onRunFailed: (failed, alert) => calls.push(["failed", failed.status, failed.error, alert === undefined ? "no alert" : alert]),
    onRunChanged: (changed) => calls.push(["changed", changed.status]),
    hasPendingDelegations: () => false,
    ...extra,
  };
  const manager = new RoutineManager(frozen ? Object.freeze(options) : options);
  return { manager, file, calls, options, setNow: (at: number) => { now = at; } };
}

async function transcript(make: () => ReturnType<typeof scenario>) {
  const { manager, file, calls, setNow } = make();
  const files: string[] = [readFileSync(file, "utf8")];
  for (const at of [start, start + 15_000, start + HOUR, start + 13 * HOUR]) {
    setNow(at);
    await manager.tick();
    files.push(readFileSync(file, "utf8"));
  }
  manager.close();
  // Run ids come from randomUUID: numbered by first appearance.
  const ids = new Map<string, number>();
  return JSON.stringify({ calls, files }).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return `#${ids.get(id)}`;
  });
}

describe("the tick shadow", () => {
  it("decides exactly as without it, and shows the recovery, each tick and its segments", async () => {
    const alone = await transcript(() => scenario());
    const { shows, skipped } = watching();
    expect(await transcript(() => scenario())).toBe(alone);
    expect(skipped).toEqual([]);
    expect(shows.map(({ input }) => input.fn)).toEqual(["recover", "tick", "tick", "tick", "tick"]);
    const [recover, first] = shows;
    // At the restart the running and waiting runs start again once, after 15 s.
    const recovered = (recover!.output.segments as Array<{ runs: { rows: Array<Record<string, unknown>> } }>)[0]!.runs.rows;
    expect(recovered.filter((row) => row.retried === "restarted" && row.status === "queued")).toHaveLength(2);
    // The first tick's segments: the limits pass finds nothing running any more, the late daily routine is missed
    // (offline), and a run starts: the start is a pause, and the dispatch pass goes on after it to its end.
    const segments = first!.output.segments as Array<{ calls: unknown[][]; pause: Record<string, unknown> | null }>;
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(segments[0]!.pause).toMatchObject({ why: "turn", next: { phase: "dispatch" } });
    expect(segments.at(-1)!.pause).toBeNull();
    expect(segments[0]!.calls.some((call) => call[0] === "save")).toBe(true);
    const made = (first!.output.segments as Array<{ runs: { rows: Array<Record<string, unknown>> } }>)[0]!.runs.rows;
    expect(made.some((row) => row.status === "missed" && row.error === "offline")).toBe(true);
  });

  it("shows no name, prompt, error text, bot or thread id", async () => {
    const { shows } = watching();
    await transcript(() => scenario());
    const text = JSON.stringify(shows);
    for (const secret of [NAME, PROMPT, ERROR, "bot-secretly-named", "thread-private", "thread-results-private", "thread-made", "Waiting for your answer"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('"error":"#0"'); // an unlabelled text is a number the same text keeps
  });

  it("costs one check when off, and never records outside a decision", async () => {
    let asked = 0;
    const hook: ShadowHook = () => {};
    hook.wants = (library) => { if (library === "tick") asked += 1; return false; };
    setShadowHook(hook);
    const { manager, options } = scenario();
    expect(asked).toBe(1); // the recovery's decision
    await manager.tick();
    expect(asked).toBe(2);
    // The manager keeps its own options: nothing is wrapped.
    expect((manager as unknown as { options: RoutineManagerOptions }).options).toBe(options);
    manager.close();
  });

  it("counts a decision JSON cannot carry as skipped, and carries on", async () => {
    const { shows, skipped } = watching();
    const { manager, setNow } = scenario({ limitResetAt: () => null });
    (manager as unknown as { routines: Array<Record<string, unknown>> }).routines[0]!.updatedAt = Number.NaN;
    setNow(start);
    await manager.tick();
    expect(skipped).toEqual(["held"]); // the shadow's count for what it could not show
    expect(shows.map(({ input }) => input.fn)).toEqual(["recover"]);
    manager.close();
  });

  it("counts a decision whose recorder failed as skipped; the manager gets its own options back", async () => {
    const alone = await transcript(() => scenario());
    const { shows, skipped } = watching();
    let reads = 0;
    const odd = await transcript(() => scenario({
      // A task whose threadId throws the first time it is read: only the recorder reads it first.
      createTask: () => ({ get threadId() { reads += 1; if (reads === 1) throw new Error("synthetic recorder fault"); return `thread-made-${reads}`; } }),
    }));
    expect(skipped).toContain("held");
    expect(shows.length).toBeGreaterThan(0);
    // The decision itself went on with the same answers (the task's ids differ only in their number).
    expect(odd.replace(/thread-made-\d+/g, "T")).toBe(alone.replace(/thread-made-\d+/g, "T"));
  });

  it("leaves the limit clock's seam text in routines.ts once (testing/limit-clock-hooks.mjs)", () => {
    const source = readFileSync(new URL("./routines.ts", import.meta.url), "utf8");
    expect(source.split("startDueTimer({ run: () => this.tick(),")).toHaveLength(2);
  });

  it("passes on and shows a failure's alert: a routine switched off, and a failure like the last", async () => {
    const alone = await transcript(() => scenario());
    expect(alone).toContain(`"failed","failed","${NO_START}",{"detail":"${NO_START} It was turned off after 3 runs`);
    expect(alone).toContain(`"failed","failed","${NO_BOT}",null]`);
    const { shows } = watching();
    expect(await transcript(() => scenario())).toBe(alone);
    const told = shows.flatMap(({ output }) => (output.segments as Array<{ calls: unknown[][] }>).flatMap((segment) => segment.calls))
      .filter((call) => call[0] === "failed");
    expect(told.map((call) => call.slice(2))).toEqual(expect.arrayContaining([["off"], [null], []]));
  });

  it("gives the manager its own options back after every decision", async () => {
    watching();
    const { manager, options, setNow } = scenario();
    const own = () => (manager as unknown as { options: RoutineManagerOptions }).options;
    expect(own()).toBe(options);
    for (const at of [start, start + 15_000, start + HOUR]) {
      setNow(at);
      const ticking = manager.tick();
      expect(own()).toBe(options); // the tick awaits a start: between its segments too
      await ticking;
      expect(own()).toBe(options);
    }
    manager.start();
    manager.stop();
    expect(own()).toBe(options);
    manager.close();
  });

  it("lets a callback's synchronous throw out of a decision exactly as without it", async () => {
    for (const name of ["onRunCut", "onRunChanged", "emit", "onRunFailed", "botState", "startTurn"] as const) {
      const outcome = async (on: boolean) => {
        setShadowHook(null);
        const seen = on ? watching() : null;
        const calls: string[] = [];
        try {
          const { manager, setNow } = scenario({ [name]: () => { calls.push(name); throw new Error(`synthetic ${name} failure`); } });
          setNow(start);
          await manager.tick();
          manager.close();
          calls.push("no throw");
        } catch (error) {
          calls.push((error as Error).message);
        }
        if (seen) expect(seen.shows.length + seen.skipped.length).toBeGreaterThan(0);
        return calls;
      };
      expect(await outcome(true)).toEqual(await outcome(false));
    }
  });

  it("keeps the due timer as without it: a poke while a segment runs still brings the next tick forward", async () => {
    const ticks = async (on: boolean) => {
      vi.useFakeTimers({ now: start });
      try {
        setShadowHook(null);
        if (on) watching();
        let asked = 0;
        const { manager } = scenario({ now: () => Date.now(), botState: () => { asked += 1; return "busy"; } });
        manager.start();
        await vi.advanceTimersByTimeAsync(5_000);
        const early = asked;
        await vi.advanceTimersByTimeAsync(60_000);
        manager.close();
        return [early, asked];
      } finally {
        vi.useRealTimers();
      }
    };
    const alone = await ticks(false);
    expect(alone[0]).toBeGreaterThan(0);
    expect(await ticks(true)).toEqual(alone);
  });

  it("works over frozen options as without it", async () => {
    const alone = await transcript(() => scenario({}, { frozen: true }));
    const { shows, skipped } = watching();
    expect(await transcript(() => scenario({}, { frozen: true }))).toBe(alone);
    expect(skipped).toEqual([]);
    expect(shows.map(({ input }) => input.fn)).toEqual(["recover", "tick", "tick", "tick", "tick"]);
  });

  it("never reads the manager's clock, and shows the span of the manager's own reads", async () => {
    const reading = async (on: boolean) => {
      setShadowHook(null);
      const seen = on ? watching() : null;
      let reads = 0, at = start;
      const { manager } = scenario({ now: () => { reads += 1; return at++; } });
      await manager.tick();
      at += HOUR;
      await manager.tick();
      manager.close();
      return { reads, shows: seen?.shows ?? [] };
    };
    const alone = await reading(false);
    const shadowed = await reading(true);
    expect(shadowed.reads).toBe(alone.reads);
    const clocks = shadowed.shows.flatMap(({ input }) => (input.segments as Array<{ clock: [number, number] | null }>).map((segment) => segment.clock));
    expect(clocks.some((clock) => clock !== null && clock[1] > clock[0])).toBe(true);
  });

  it("counts a decision begun inside another's segment as skipped, and shows the inner one", async () => {
    const run = async (on: boolean) => {
      setShadowHook(null);
      const seen = on ? watching() : null;
      let reentered = false;
      let manager: RoutineManager | null = null;
      const made = scenario({
        launchId: "launch-synthetic",
        emit: (payload) => { if (!reentered && payload.kind === "routine.run" && manager) { reentered = true; void manager.tick(); } },
      });
      manager = made.manager;
      // Its startup run is published inside the startup decision's segment, and the callback starts a tick there.
      (manager as unknown as { routines: Array<{ id: string; runOnStartup?: boolean }> }).routines.find((one) => one.id === "daily-late")!.runOnStartup = true;
      manager.start();
      manager.stop();
      for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      const own = (manager as unknown as { options: RoutineManagerOptions }).options === made.options;
      manager.close();
      return { reentered, own, calls: JSON.stringify(made.calls).replace(/[0-9a-f-]{36}/g, "ID"), seen };
    };
    const alone = await run(false);
    const shadowed = await run(true);
    expect(alone.reentered).toBe(true);
    expect(shadowed.calls).toBe(alone.calls);
    expect(shadowed.own).toBe(true);
    expect(shadowed.seen!.skipped).toContain("held");
    expect(shadowed.seen!.shows.map(({ input }) => input.fn)).toContain("tick");
  });

  it("shows nothing it has no room for, and records nothing for it", async () => {
    let asked = 0;
    const libraries: ShadowLibrary[] = [];
    const hook: ShadowHook = (library) => { if (library === "tick") libraries.push(library); };
    hook.wants = (library) => library === "tick";
    hook.room = () => { asked += 1; return false; };
    setShadowHook(hook);
    const { manager, options, setNow } = scenario();
    setNow(start);
    await manager.tick();
    expect(asked).toBe(2);
    expect(libraries).toEqual([]);
    expect((manager as unknown as { options: RoutineManagerOptions }).options).toBe(options);
    manager.close();
  });

  it("asks the redact shadow nothing of its own", async () => {
    const libraries: ShadowLibrary[] = [];
    const hook: ShadowHook = (library) => { libraries.push(library); };
    hook.wants = (library) => library === "tick" || library === "redact";
    setShadowHook(hook);
    const { manager, setNow } = scenario({ botState: () => "busy" });
    for (const at of [start + 15_000, start + 20_000, start + 25_000]) {
      setNow(at);
      await manager.tick();
    }
    manager.close();
    expect(libraries.filter((library) => library === "tick")).toHaveLength(4);
    expect(libraries.filter((library) => library === "redact")).toEqual([]);
  });

  it("asks the redact shadow nothing of its own when a paused bot's text and failures are shown", async () => {
    const redactions = async (libraries: ShadowLibrary[]) => {
      let asked = 0;
      const hook: ShadowHook = (library) => { if (library === "redact") asked += 1; };
      hook.wants = (library) => libraries.includes(library);
      setShadowHook(hook);
      const { manager, setNow } = scenario({ pausedText: () => NO_START });
      for (const at of [start, start + 15_000, start + HOUR]) {
        setNow(at);
        await manager.tick();
      }
      manager.close();
      setShadowHook(null);
      return asked;
    };
    const alone = await redactions(["redact"]);
    expect(alone).toBeGreaterThan(0); // the manager's own failures are redacted
    expect(await redactions(["redact", "tick"])).toBe(alone);
  });

  it("counts a decision dropped when asking for room throws, and records nothing", async () => {
    const libraries: ShadowLibrary[] = [], skipped: string[] = [];
    const hook: ShadowHook = (library) => { if (library === "tick") libraries.push(library); };
    hook.wants = (library) => library === "tick";
    hook.room = () => { throw new Error("synthetic room failure"); };
    hook.skipped = (library, reason) => { if (library === "tick") skipped.push(reason ?? "held"); };
    setShadowHook(hook);
    const { manager, options, setNow } = scenario();
    setNow(start);
    await manager.tick();
    manager.close();
    expect(libraries).toEqual([]);
    expect(skipped).toEqual(["room", "room"]);
    expect((manager as unknown as { options: RoutineManagerOptions }).options).toBe(options);
  });

  it("leaves a timer's poke's clock reads out of the segment it runs in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-tick-poke-"));
    dirs.push(dir);
    const file = join(dir, "routines.json");
    writeFileSync(file, JSON.stringify({ version: 1, routineRequestReceipts: [], webhookRunReceipts: [], runs: [], routines: [{
      id: "later", name: NAME, prompt: PROMPT, target: "bot", botId: "bot-busy", runOn: "maus", enabled: true, durationMinutes: 30,
      createdAt: start - 24 * HOUR, updatedAt: start - 24 * HOUR, schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      nextRunAt: start + HOUR }] }));
    let at = start;
    const manager = new RoutineManager({ file, now: () => at++, botState: () => "busy", createTask: () => ({ threadId: "thread-made" }),
      startTurn: async () => {}, interruptTurn: async () => {}, emit: () => {}, onRunChanged: () => {} });
    // The timer is armed and poked, but never fires: the only tick is the one runNow starts.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    manager.start();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const { shows } = watching();
    // Started outside the timer, so the deferral's poke re-reads when the routine is next due, inside the segment.
    expect(manager.runNow("later")).not.toBeNull();
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    manager.close();
    expect(shows.map(({ input }) => input.fn)).toEqual(["tick"]);
    expect((shows[0]!.input.segments as Array<{ clock: unknown }>).map((segment) => segment.clock)).toEqual([null]);
  });

  it("lets go of what it recorded once its decision is over", () => {
    watching();
    const show = new TickShow({
      routines: () => [], runs: () => [], checking: () => new Set(), closing: () => false, unreadable: () => false, launch: () => "none",
      bootedAt: start, options: {} as RoutineManagerOptions, listen: () => {},
    }, "tick", start);
    show.end();
    const kept = show as unknown as { inputs: unknown[]; outputs: unknown[]; routineTable: unknown; runTable: unknown };
    expect([kept.inputs, kept.outputs, kept.routineTable, kept.runTable]).toEqual([[], [], null, null]);
  });
});
