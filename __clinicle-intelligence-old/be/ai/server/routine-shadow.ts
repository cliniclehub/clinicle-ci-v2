// Routine schedules and due dates in shadow (Slices 3d-1 and 3d-2 of
// devops/docs/system_docs/python-backend-migration-analysis.md): what the schedule and due functions show the Python
// app's port, and the rule for what JSON cannot carry. Pure apart from reading this process's time zone; nothing here
// changes a result.
import { normalizeCronSchedule, nextCronRuns, type RoutineCronSchedule } from "../shared/routine-schedule.ts";
import { shadowing, shadowSkipped, shadowed, type ShadowLibrary } from "./shadow-hook.ts";

/** The zone this process's Date and Intl use now: the server can change TZ while it runs (time-zone.ts). Undefined for
 * a TZ Intl does not resolve (a lower-case name: Date then keeps no daylight saving), which the shadow skips for the
 * schedules that read local time (a cron call shows none). */
export function localZone(): string | undefined {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** What a schedule call shows of local time at `at` (its `after` or `at`): the zone Intl names, and the offset from UTC
 * Date itself uses there. They can part: with TZ set to an id only ICU knows (PST, JST, IST) Intl names the zone while
 * Date falls back to UTC, so the app compares only where its offset for the zone is Date's. */
export function localTime(at: number): { zone: string | undefined; offsetMs: number } {
  return { zone: localZone(), offsetMs: -new Date(at).getTimezoneOffset() * 60_000 };
}

/** What a call on `schedule` shows of local time at `at`: localTime, but nothing for a cron schedule (Slice 3d-2),
 * which runs in its own timezone and never reads local time, so that a TZ Intl does not resolve skips none of them. */
export function localTimeOf(schedule: unknown, at: number): Partial<ReturnType<typeof localTime>> {
  return (schedule as { type?: unknown } | null | undefined)?.type === "cron" ? {} : localTime(at);
}

/** Whether JSON would carry `value` as something else: an own property or an element that is undefined (JSON drops or
 * nulls it, while the code reads it with Object.keys or Object.hasOwn), a number that is not finite, or a function. */
export function notJsonSafe(value: unknown, depth = 0): boolean {
  if (value === undefined || typeof value === "function" || typeof value === "bigint" || typeof value === "symbol") return true;
  if (typeof value === "number") return !Number.isFinite(value);
  if (value === null || typeof value !== "object") return false;
  if (depth > 32) return true;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) if (notJsonSafe(value[index], depth + 1)) return true;
    return false;
  }
  return Object.values(value).some((item) => notJsonSafe(item, depth + 1));
}

/** Shows the shadow one call, or counts it skipped when JSON cannot carry its input or answer. */
export function showRoutine(library: ShadowLibrary, input: Record<string, unknown>, output: Record<string, unknown>): void {
  try {
    if (notJsonSafe(input) || notJsonSafe(output)) return shadowSkipped(library);
    shadowed(library, input, output);
  } catch {
    // The routine's own answer stands whatever the shadow does.
  }
}

/** What a cron call (Slice 3d-2) shows: its input (no local time, which a cron schedule never reads), and its answer or
 * its error's message; the error is thrown on unchanged. be/ai/shared/routine-schedule.ts is bundled into the renderer,
 * so the server's callers that do not go through cleanSchedule call these instead. */
function shownCron<T>(input: { fn: string; after: number } & Record<string, unknown>, key: string, compute: () => T): T {
  let answer: T;
  try {
    answer = compute();
  } catch (error) {
    showRoutine("schedule", input, { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  showRoutine("schedule", input, { [key]: answer });
  return answer;
}

/** normalizeCronSchedule, shown to the shadow. */
export function normalizeCronScheduleShown(value: unknown, after = Date.now()): RoutineCronSchedule {
  if (!shadowing("schedule")) return normalizeCronSchedule(value, after);
  return shownCron({ fn: "normalizeCronSchedule", value, after }, "schedule", () => normalizeCronSchedule(value, after));
}

/** nextCronRuns, shown to the shadow: the server's own previews ("Next 3 runs"). */
export function nextCronRunsShown(schedule: RoutineCronSchedule, after: number, count: number): number[] {
  if (!shadowing("schedule")) return nextCronRuns(schedule, after, count);
  return shownCron({ fn: "nextCronRuns", schedule, after, count }, "runs", () => nextCronRuns(schedule, after, count));
}
