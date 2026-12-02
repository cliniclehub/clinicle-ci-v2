// Routine schedules and due dates in shadow (Slices 3d-1 and 3d-2 of the Python migration): the same answers with the
// shadow on, what the shadow is shown (never a prompt; cron schedules too, and the cron wrappers the server calls
// outside cleanSchedule), and what is counted skipped.
import { afterEach, describe, expect, it, vi } from "vitest";

import { nextDueOf, schedulerDueOf, wakeHoldOf } from "./routine-due.ts";
import { latestIntervalOccurrence } from "./routine-intervals.ts";
import { cleanSchedule, nextOccurrence, RoutineScheduleError, type RoutineIntervalSchedule } from "./routine-schedules.ts";
import { localTime, localZone, nextCronRunsShown, normalizeCronScheduleShown, notJsonSafe } from "./routine-shadow.ts";
import { nextCronRuns, normalizeCronSchedule } from "../shared/routine-schedule.ts";
import { setShadowHook, type ShadowHook } from "./shadow-hook.ts";

afterEach(() => setShadowHook(null));

function watching(libraries = ["schedule", "due"]) {
  const seen: { library: string; input: Record<string, unknown>; output: Record<string, unknown> }[] = [];
  const skipped: string[] = [];
  const hook: ShadowHook = (library, input, output) => {
    if (libraries.includes(library)) seen.push({ library, input: structuredClone(input) as Record<string, unknown>, output: structuredClone(output) as Record<string, unknown> });
  };
  hook.wants = (library) => libraries.includes(library);
  hook.skipped = (library) => { skipped.push(library); };
  setShadowHook(hook);
  return { seen, skipped };
}

const after = Date.UTC(2026, 10, 24, 8, 30);
const daily = { type: "daily" as const, time: "09:00", weekdays: [1, 2, 3, 4, 5] };
const interval = { type: "interval" as const, everyMinutes: 90, anchorAt: Date.UTC(2026, 10, 1), weekdays: [1, 3, 5] };

describe("routine schedules in shadow", () => {
  it("answers the same and shows the input, the zone and the answer", () => {
    const cleaned = cleanSchedule(daily, after);
    const alone = [nextOccurrence(cleaned, after), latestIntervalOccurrence(cleanSchedule(interval, after) as RoutineIntervalSchedule, after)];
    const { seen } = watching();
    const again = cleanSchedule(daily, after);
    expect(again).toEqual(cleaned);
    const intervalSchedule = cleanSchedule(interval, after) as RoutineIntervalSchedule;
    expect([nextOccurrence(again, after), latestIntervalOccurrence(intervalSchedule, after)]).toEqual(alone);
    expect(seen.map(({ input }) => input.fn)).toEqual(["cleanSchedule", "cleanSchedule", "nextOccurrence", "latestIntervalOccurrence"]);
    expect(seen[0]).toMatchObject({ library: "schedule", input: { value: daily, after, zone: localZone() }, output: { schedule: cleaned } });
    expect(seen[2]!.output).toEqual({ next: alone[0] });
    expect(seen[3]!.output).toEqual({ latest: alone[1] });
    // Date's own offset at the call's instant goes with the zone Intl names: `after`, or `at`
    const offsetMs = -new Date(after).getTimezoneOffset() * 60_000;
    expect(seen.map(({ input }) => input.offsetMs)).toEqual([offsetMs, offsetMs, offsetMs, offsetMs]);
    expect(seen[3]!.input).toMatchObject({ at: after, zone: localZone(), offsetMs });
  });

  it("shows Date's offset beside Intl's zone, which part under a TZ only ICU knows", () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      expect(localTime(after)).toEqual({ zone: "America/Los_Angeles", offsetMs: -8 * 3_600_000 });
      process.env.TZ = "PST"; // Intl names Los Angeles; Date falls back to UTC
      expect(localTime(after)).toEqual({ zone: "America/Los_Angeles", offsetMs: -0 });
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("shows a refused schedule's error and still throws it, and shows cron schedules (Slice 3d-2)", () => {
    const { seen } = watching();
    expect(() => cleanSchedule({ type: "daily", time: "25:00" } as never, after)).toThrow(RoutineScheduleError);
    expect(seen[0]!.output).toEqual({ error: expect.any(String) as string });
    seen.length = 0;
    const cron = cleanSchedule({ type: "cron", expression: "0 9 * * 1", timeZone: "UTC" } as never, after);
    const next = nextOccurrence(cron, after);
    expect(seen.map(({ input, output }) => [input.fn, output])).toEqual([["cleanSchedule", { schedule: cron }], ["nextOccurrence", { next }]]);
  });

  it("shows the cron calls the server makes outside cleanSchedule, answering and throwing as they do", () => {
    const value = { type: "cron", expression: " 0  9 * * 1 ", timeZone: "Asia/Kolkata" };
    const normalized = normalizeCronSchedule(value, after);
    const runs = nextCronRuns(normalized, after, 3);
    const { seen } = watching();
    expect(normalizeCronScheduleShown(value, after)).toEqual(normalized);
    expect(nextCronRunsShown(normalized, after, 3)).toEqual(runs);
    expect(() => normalizeCronScheduleShown({ ...value, expression: "0 9 30 2 *" }, after)).toThrow(/no future runs/);
    expect(() => nextCronRunsShown(normalized, after, 0)).toThrow(/1 and 1000/);
    // no local time: a cron schedule runs in its own timezone
    expect(seen).toStrictEqual([
      { library: "schedule", input: { fn: "normalizeCronSchedule", value, after }, output: { schedule: normalized } },
      { library: "schedule", input: { fn: "nextCronRuns", schedule: normalized, after, count: 3 }, output: { runs } },
      { library: "schedule", input: { fn: "normalizeCronSchedule", value: { ...value, expression: "0 9 30 2 *" }, after },
        output: { error: "This cron expression has no future runs. Choose dates that exist." } },
      { library: "schedule", input: { fn: "nextCronRuns", schedule: normalized, after, count: 0 },
        output: { error: "Choose between 1 and 1000 cron preview runs" } },
    ]);
    setShadowHook(null);
    expect(normalizeCronScheduleShown(value)).toEqual(normalized); // `after` defaults to now, as normalizeCronSchedule's
  });

  it("shows every cron call under a TZ Intl does not resolve, whose local time it would skip", () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = "america/new_york"; // Intl names no zone: localTime's zone is undefined, which JSON cannot carry
      expect(localZone()).toBeUndefined();
      const value = { type: "cron" as const, expression: "0 9 * * 1", timeZone: "Asia/Kolkata" };
      const { seen, skipped } = watching();
      const cleaned = cleanSchedule(value, after);
      const next = nextOccurrence(cleaned, after);
      const runs = nextCronRunsShown(normalizeCronScheduleShown(value, after), after, 3);
      expect(next).toBe(runs[0]);
      expect(skipped).toEqual([]);
      expect(seen.map(({ input }) => input)).toStrictEqual([
        { fn: "cleanSchedule", value, after },
        { fn: "nextOccurrence", schedule: cleaned, after },
        { fn: "normalizeCronSchedule", value, after },
        { fn: "nextCronRuns", schedule: value, after, count: 3 },
      ]);
      seen.length = 0;
      nextOccurrence(cleanSchedule(daily, after), after); // a daily schedule shows local time: both skipped, as before
      expect(seen).toEqual([]);
      expect(skipped).toEqual(["schedule", "schedule"]);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("counts as skipped an input JSON cannot carry, and a throwing hook changes nothing", () => {
    const { seen, skipped } = watching();
    expect(() => cleanSchedule({ type: "once", at: after + 1, note: undefined } as never, after)).not.toThrow();
    expect(seen).toEqual([]);
    expect(skipped).toEqual(["schedule"]);
    expect(notJsonSafe({ a: [1, undefined] })).toBe(true);
    expect(notJsonSafe({ a: Number.NaN })).toBe(true);
    expect(notJsonSafe({ a: [1, null], b: "x" })).toBe(false);
    const alone = nextOccurrence(cleanSchedule(daily, after), after);
    setShadowHook(() => { throw new Error("the shadow broke"); });
    expect(nextOccurrence(cleanSchedule(daily, after), after)).toBe(alone);
  });
});

describe("routine due dates in shadow", () => {
  const routines = [
    { enabled: true, nextRunAt: after + 60_000, prompt: "Never sent", checks: [] as unknown[], wakeAt: after + 30_000 },
    { enabled: false, nextRunAt: after + 5_000 },
    { enabled: true, nextRunAt: null, checks: [{ prompt: "nor this" }], checkedAt: after - 1 },
  ];
  const runs = [{ status: "queued", retryAt: after + 10_000 }, { status: "running", startedAt: after - 60_000, timeoutMinutes: 5, asked: { since: after - 1_000 } }];

  it("answers the same and shows only what the due functions read", () => {
    const alone = [wakeHoldOf(routines as never, runs as never, after, 3_600_000), nextDueOf(routines as never, runs as never, after)];
    const { seen } = watching(["due"]);
    expect([wakeHoldOf(routines as never, runs as never, after, 3_600_000), nextDueOf(routines as never, runs as never, after)]).toEqual(alone);
    expect(JSON.stringify(seen)).not.toContain("Never sent");
    expect(JSON.stringify(seen)).not.toContain("nor this");
    expect(seen[0]!.input.routines).toEqual([
      { enabled: true, nextRunAt: after + 60_000, wakeAt: after + 30_000, checks: 0 },
      { enabled: false, nextRunAt: after + 5_000 },
      { enabled: true, nextRunAt: null, checkedAt: after - 1, checks: 1 },
    ]);
    expect(seen[0]!.input.runs).toEqual([{ status: "queued", retryAt: after + 10_000 }, { status: "running", startedAt: after - 60_000, timeoutMinutes: 5, askedSince: after - 1_000 }]);
    expect(seen.map(({ output }) => output)).toEqual([{ hold: alone[0] }, { due: alone[1] }]);
  });

  it("counts skipped a run asked of without its time: an empty `asked` is truthy, so its askedSince is undefined", () => {
    const unsure = [{ status: "running", startedAt: after - 60_000, timeoutMinutes: 5, asked: {} }];
    const alone = schedulerDueOf(routines as never, unsure as never, after, after);
    const { seen, skipped } = watching(["due"]);
    expect(schedulerDueOf(routines as never, unsure as never, after, after)).toBe(alone);
    expect(Number.isNaN(alone)).toBe(true); // activeMs reads `asked.since`: undefined
    expect(seen).toEqual([]);
    expect(skipped).toEqual(["due"]);
  });

  it("asks skip as often as without the shadow and shows its answers with the routines", () => {
    const skipAlone = vi.fn((routine: { nextRunAt: number | null }) => routine.nextRunAt === null);
    const due = schedulerDueOf(routines as never, runs as never, after, after + 1, skipAlone as never);
    const { seen } = watching(["due"]);
    const skip = vi.fn((routine: { nextRunAt: number | null }) => routine.nextRunAt === null);
    expect(schedulerDueOf(routines as never, runs as never, after, after + 1, skip as never)).toBe(due);
    expect(skip).toHaveBeenCalledTimes(skipAlone.mock.calls.length);
    expect((seen[0]!.input.routines as { skip?: boolean }[]).map(({ skip: shown }) => shown)).toEqual([false, undefined, true]);
  });
});
