import type { TimePreset } from "../../../shared/agent-platform.ts";

export interface TimeWindow {
  /** Inclusive start and exclusive end, as the column stores time: `YYYY-MM-DDTHH:mm:ss`. */
  from: string;
  to: string;
  /** The same window as local calendar dates, for the answer's wording. */
  label: { from: string; to: string; timezone: string };
}

export type Day = { y: number; m: number; d: number };

const pad = (value: number) => String(value).padStart(2, "0");
export const dayString = ({ y, m, d }: Day) => `${y}-${pad(m)}-${pad(d)}`;

export function addDays({ y, m, d }: Day, days: number): Day {
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/** The same day of the month `months` later, clamped to the month's last day (31 March minus one month is 28 or 29 February). */
export function addMonths({ y, m, d }: Day, months: number): Day {
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return { y: first.getUTCFullYear(), m: first.getUTCMonth() + 1, d: Math.min(d, last) };
}

/** The server's own IANA time zone: the default for a person's "today" when a catalog does not name one. */
export function serverTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

function wallClock(instant: number, timezone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  }).formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return {
    y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), mi: Number(parts.minute), s: Number(parts.second),
    weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday!),
  };
}

const offsetAt = (instant: number, timezone: string) => {
  const clock = wallClock(instant, timezone);
  return Date.UTC(clock.y, clock.m - 1, clock.d, clock.h, clock.mi, clock.s) - Math.floor(instant / 1000) * 1000;
};

/** The UTC instant of local midnight starting `day` in `timezone`, correct across daylight-saving changes. */
export function localMidnightUtc(day: Day, timezone: string): number {
  const guess = Date.UTC(day.y, day.m - 1, day.d);
  const first = guess - offsetAt(guess, timezone);
  return guess - offsetAt(first, timezone);
}

const isoUtc = (instant: number) => new Date(instant).toISOString().slice(0, 19);

export function today(now: number, timezone: string): Day {
  const { y, m, d } = wallClock(now, timezone);
  return { y, m, d };
}

/** Calendar days [start, end) for a preset, in the catalog's time zone; null for all time. Weeks start on Monday. */
export function presetDays(preset: TimePreset, now: number, timezone: string): { start: Day; end: Day } | null {
  const current = today(now, timezone);
  const weekday = wallClock(now, timezone).weekday;
  const monday = addDays(current, -weekday);
  const firstOfMonth = { ...current, d: 1 };
  const nextMonth = addDays({ ...firstOfMonth, d: 28 }, 4);
  switch (preset) {
    case "today": return { start: current, end: addDays(current, 1) };
    case "yesterday": return { start: addDays(current, -1), end: current };
    case "this_week": return { start: monday, end: addDays(monday, 7) };
    case "last_week": return { start: addDays(monday, -7), end: monday };
    case "this_month": return { start: firstOfMonth, end: { ...nextMonth, d: 1 } };
    case "last_month": {
      const previous = addDays(firstOfMonth, -1);
      return { start: { ...previous, d: 1 }, end: firstOfMonth };
    }
    case "last_7_days": return { start: addDays(current, -6), end: addDays(current, 1) };
    case "last_30_days": return { start: addDays(current, -29), end: addDays(current, 1) };
    case "all_time": return null;
  }
}

export function explicitDays(from: string, to: string): { start: Day; end: Day } {
  const parse = (value: string): Day => { const [y, m, d] = value.split("-").map(Number); return { y: y!, m: m!, d: d! }; };
  return { start: parse(from), end: addDays(parse(to), 1) };
}

/** Boundaries as the time column stores them: local wall-clock time, or the UTC instants of local midnights. */
export function timeWindow(days: { start: Day; end: Day }, storage: { storedAs: "utc" | "local"; timezone: string }): TimeWindow {
  const bound = (day: Day) => storage.storedAs === "local" ? `${dayString(day)}T00:00:00` : isoUtc(localMidnightUtc(day, storage.timezone));
  return {
    from: bound(days.start), to: bound(days.end),
    label: { from: dayString(days.start), to: dayString(addDays(days.end, -1)), timezone: storage.timezone },
  };
}
