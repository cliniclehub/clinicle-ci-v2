// Characterization: what routine-schedules.ts, routine-intervals.ts and routine-due.ts do today on the inputs where
// JavaScript or V8 surprises, pinned so the Python port (be/app/src/clinicle_app/routines) can be held to them. These
// describe the TypeScript as it is, not as it should be; a change here is a behaviour change.
import { afterEach, describe, expect, it, vi } from "vitest";

import { nextDueOf, schedulerDueOf } from "./routine-due.ts";
import { intervalAllowsOccurrence, intervalHasRestrictions, isSameLocalDay, latestIntervalOccurrence } from "./routine-intervals.ts";
import { cleanDays, cleanSchedule, cloneSchedule, limitResetOccurrence, mergeScheduleUpdate, nextOccurrence, type RoutineSchedule, type RoutineScheduleInput } from "./routine-schedules.ts";

afterEach(() => vi.unstubAllEnvs());

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const clean = (value: unknown) => {
  try {
    return cleanSchedule(value as RoutineScheduleInput, 0);
  } catch (error) {
    return `${(error as Error).name === "Error" ? (error as Error).constructor.name : (error as Error).name}: ${(error as Error).message}`;
  }
};
const daily = (time: string, after: string, weekdays = [0, 1, 2, 3, 4, 5, 6]) => iso(nextOccurrence({ type: "daily", time, weekdays }, at(after)));
const loose = (value: unknown) => value as RoutineSchedule;

describe("daily times across daylight-saving changes (the process's own zone)", () => {
  it("runs a skipped wall time at the shifted one, and a repeated wall time only at its first instant", () => {
    vi.stubEnv("TZ", "America/New_York");
    expect(daily("02:30", "2026-03-07T12:00:00Z")).toBe("2026-03-08T07:30:00.000Z"); // 03:30 EDT
    expect(daily("01:30", "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00.000Z"); // the first 01:30, EDT
    // Between the two 01:30s the second is never chosen: setHours gives the first, which has passed.
    expect(daily("01:30", "2026-11-01T05:45:00Z")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("follows half-hour and two-hour changes, and a midnight that does not exist", () => {
    vi.stubEnv("TZ", "Australia/Lord_Howe");
    expect(daily("02:15", "2026-10-03T00:00:00Z")).toBe("2026-10-03T15:45:00.000Z");
    vi.stubEnv("TZ", "Antarctica/Troll");
    expect(daily("01:30", "2026-10-24T12:00:00Z")).toBe("2026-10-24T23:30:00.000Z");
    vi.stubEnv("TZ", "America/Santiago");
    expect(daily("00:30", "2026-09-05T12:00:00Z")).toBe("2026-09-06T04:30:00.000Z"); // 01:30 -03
  });

  it("uses Node's own tz rules (2026e here): Havana falls back on 1 November 2026", () => {
    vi.stubEnv("TZ", "America/Havana");
    expect(process.versions.tz).toBe("2026e");
    expect(daily("09:00", "2026-11-24T00:00:00Z")).toBe("2026-11-24T14:00:00.000Z");
  });

  it("an empty weekday list means every day, and a weekday list is sorted as strings", () => {
    vi.stubEnv("TZ", "UTC");
    expect(daily("09:00", "2026-11-24T00:00:00Z", [])).toBe("2026-11-24T09:00:00.000Z");
    expect(cleanDays([3, 1, "2", 1.5, 6, 6, -0, 0, 7])).toEqual([0, 1, 3, 6]);
    expect(cleanDays("135")).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

describe("input read as JavaScript reads it", () => {
  it("coerces a one-time `at` with Number()", () => {
    expect(clean({ type: "once", at: "0x10" })).toEqual({ type: "once", at: 16 });
    expect(clean({ type: "once", at: [5] })).toEqual({ type: "once", at: 5 });
    expect(clean({ type: "once", at: true })).toEqual({ type: "once", at: 1 });
    expect(clean({ type: "once", at: null })).toEqual({ type: "once", at: 0 });
    expect(clean({ type: "once", at: [] })).toEqual({ type: "once", at: 0 });
    expect(clean({ type: "once", at: " 12\n" })).toEqual({ type: "once", at: 12 });
    expect(clean({ type: "once", at: "-0x10" })).toBe("RoutineScheduleError: Choose a valid date and time");
  });

  it("an object with its own toString cannot be converted, and the TypeError's message reaches the user", () => {
    expect(clean({ type: "once", at: { toString: 1 } })).toBe("RoutineScheduleError: Cannot convert object to primitive value");
    expect(clean({ type: "once", at: { valueOf: 1 } })).toBe("RoutineScheduleError: Choose a valid date and time");
    expect(clean({ type: "daily", time: [{ toString: 1 }] })).toBe("RoutineScheduleError: Cannot convert object to primitive value");
  });

  it("takes a daily time with String(), so an array of one time passes", () => {
    expect(clean({ type: "daily", time: ["09:00"] })).toEqual({ type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] });
    expect(clean({ type: "daily", time: [["09:00"]] })).toMatchObject({ time: "09:00" });
    expect(clean({ type: "daily", time: "\u0660\u0669:\u0660\u0660" })).toBe("RoutineScheduleError: Time must use HH:MM");
    expect(clean({ type: "daily", time: "09:00\n" })).toBe("RoutineScheduleError: Time must use HH:MM");
  });

  it("refuses a limit reset's null repeat, but drops an `at` that is not a safe whole number without a word", () => {
    expect(clean({ type: "limit_reset", engine: "claude", repeat: null })).toBe("RoutineScheduleError: Choose once or every reset");
    expect(clean({ type: "limit_reset", engine: "\u3000claude\u3000", at: 5.5 })).toEqual({ type: "limit_reset", engine: "claude", repeat: "once", at: null });
    expect(clean({ type: "limit_reset", engine: "\u00e9" })).toBe("RoutineScheduleError: Choose which AI's limit to wait for");
  });

  it("an interval's days 0 and -0 are one day twice, and 5.0 minutes is whole", () => {
    expect(clean({ type: "interval", everyMinutes: 5, anchorAt: 0, weekdays: [0, -0] })).toBe("RoutineScheduleError: Choose each interval day only once");
    expect(clean({ type: "interval", everyMinutes: 5.0, anchorAt: 0, weekdays: [1.0] })).toEqual({ type: "interval", everyMinutes: 5, anchorAt: 0, weekdays: [1] });
  });
});

describe("stored values the types do not expect", () => {
  it("an interval ending at null never runs: candidate > null is candidate > 0", () => {
    const schedule = loose({ type: "interval", everyMinutes: 30, anchorAt: 0, endsAt: null });
    expect(intervalHasRestrictions(schedule as never)).toBe(true);
    expect(nextOccurrence(schedule, at("2026-03-08T05:00:00Z"))).toBeNull();
    expect(latestIntervalOccurrence(schedule as never, at("2026-03-08T05:00:00Z"))).toBeNull();
  });

  it("an empty weekday list is truthy: an interval allows no day, and a merge carries it", () => {
    const schedule = loose({ type: "interval", everyMinutes: 30, anchorAt: 0, weekdays: [] });
    expect(nextOccurrence(schedule, at("2026-03-08T05:00:00Z"))).toBeNull();
    expect(intervalAllowsOccurrence(schedule as never, at("2026-03-08T05:00:00Z"))).toBe(false);
    expect(mergeScheduleUpdate(loose({ ...schedule, endsAt: null }), { type: "interval", everyMinutes: 10, anchorAt: 0 }))
      .toEqual({ type: "interval", everyMinutes: 10, anchorAt: 0, weekdays: [], endsAt: null });
  });

  it("floors the grid's double quotient (minutes that are not whole)", () => {
    expect(latestIntervalOccurrence(loose({ type: "interval", everyMinutes: 7.3, anchorAt: 0 }) as never, 1792832400000)).toBe(1792832112000);
  });

  it("clones an unknown type as a daily schedule, spreading string weekdays into characters", () => {
    expect(cloneSchedule(loose({ type: "weekly", time: "09:00", weekdays: "135" }))).toEqual({ type: "daily", time: "09:00", weekdays: ["1", "3", "5"] });
    expect(() => cloneSchedule(loose({ type: "daily" }))).toThrow("schedule.weekdays is not iterable");
  });

  it("compares a limit reset's last run as a number", () => {
    expect(limitResetOccurrence(1000, "x" as never)).toBe(61000);
    expect(limitResetOccurrence(-60000, null as never)).toBeNull();
  });

  it("an invalid date is on no local day", () => {
    expect(isSameLocalDay(Number.NaN, Number.NaN)).toBe(false);
  });

  it("a routine with an empty checks array counts as one with checks", () => {
    const now = Date.UTC(2026, 9, 24, 9, 0);
    const routine = { enabled: true, nextRunAt: now + 60_000, checks: [] } as never;
    expect(nextDueOf([routine], [], now)).toBeNull(); // its wake, which it has not got, not its next run
    expect(schedulerDueOf([routine], [], now, now + 120_000)).toBe(now + 120_000); // no sooner than checks may start
  });
});

describe("the zone the process is in (process.env.TZ)", () => {
  it("a zone name in the wrong case is taken by Intl but not by Date: no daylight saving, and Intl names no zone", () => {
    vi.stubEnv("TZ", "america/new_york");
    expect(new Date(at("2026-07-01T12:00:00Z")).getTimezoneOffset()).not.toBe(240);
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBeUndefined();
    expect(new Intl.DateTimeFormat("en-US", { timeZone: "america/new_york" }).resolvedOptions().timeZone).toBe("America/New_York");
  });

  it("ICU refuses a host zone with letters after its digits, so the process stays in the computer's zone", () => {
    vi.stubEnv("TZ", "SystemV/EST5EDT");
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).not.toBe("SystemV/EST5EDT");
    vi.stubEnv("TZ", "SystemV/EST5");
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("SystemV/EST5");
  });

  it("V8's Date cache misses two offset changes 7 days apart (Recife, October 2000), where Intl does not", () => {
    vi.stubEnv("TZ", "America/Recife");
    const format = new Intl.DateTimeFormat("en-US", { timeZone: "America/Recife", hour: "numeric", hourCycle: "h23" });
    let differ = 0;
    for (let ms = at("2000-10-01T00:00:00Z"); ms < at("2000-10-30T00:00:00Z"); ms += 3_600_000) {
      if (new Date(ms).getHours() !== Number(format.format(ms))) differ += 1;
    }
    expect(differ).toBeGreaterThan(0);
  });
});
