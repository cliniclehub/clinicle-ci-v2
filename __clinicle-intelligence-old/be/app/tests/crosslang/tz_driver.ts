// Answers test_tz_parity.py's questions with Node's own Intl and Date: the offset on either side of each change the
// Python table lists, names in any case, local fields of instants (Intl, and Date with TZ set to the zone), and wall
// times read back to instants (the Date constructor, setDate and setHours with TZ set).
import { readFileSync } from "node:fs";

interface Request {
  /** Per zone, the instants of each change the table lists: Node gives the offset just before and at each. */
  changes: Record<string, number[]>;
  /** Names as a caller may spell them: what resolvedOptions().timeZone gives, or null where Intl throws. */
  names: string[];
  /** ES2024's offset ids, resolved the same way. */
  offsetIds: string[];
  /** [name, instant] read through Intl, in any spelling of the name. */
  intl: [string, number][];
  /** Per TZ value: instants read with Date's getters, wall times read back, and setDate / setHours. */
  dates: Record<string, { fields: number[]; walls: number[]; setDate: [number, number][]; setHours: [number, number[]][] }>;
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const OFFSET = /GMT(?:([+-])(\d\d):(\d\d)(?::(\d\d))?)?$/u;
const formats = new Map<string, Intl.DateTimeFormat>();
const offsetAt = (zone: string, at: number) => {
  let format = formats.get(zone);
  if (!format) formats.set(zone, (format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })));
  const match = OFFSET.exec(format.format(at))!;
  return match[1] ? (match[1] === "+" ? 1 : -1) * ((Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4] ?? 0)) * 1000 : 0;
};
const resolved = (name: string) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fieldFormats = new Map<string, Intl.DateTimeFormat>();
const intlFields = (name: string, at: number) => {
  let format = fieldFormats.get(name);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: name, year: "numeric", month: "numeric", day: "numeric", weekday: "short", hour: "numeric",
      minute: "numeric", second: "numeric", fractionalSecondDigits: 3, hourCycle: "h23",
    });
    fieldFormats.set(name, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
  return [Number(parts.year), Number(parts.month) - 1, Number(parts.day), WEEKDAYS.indexOf(parts.weekday!), Number(parts.hour),
    Number(parts.minute), Number(parts.second), Number(parts.fractionalSecond)];
};
const dateFields = (at: number) => {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth(), date.getDate(), date.getDay(), date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds()];
};
const fromWall = (wall: number) => {
  const utc = new Date(wall);
  return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(), utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds(), utc.getUTCMilliseconds()).getTime();
};

const changes = Object.fromEntries(Object.entries(request.changes).map(([zone, instants]) => [zone, instants.map((at) => [offsetAt(zone, at - 1), offsetAt(zone, at)])]));
const names = request.names.map(resolved);
const offsetIds = request.offsetIds.map(resolved);
const intl = request.intl.map(([name, at]) => intlFields(name, at));
const dates: Record<string, unknown> = {};
for (const [tz, asked] of Object.entries(request.dates)) {
  process.env.TZ = tz;
  dates[tz] = {
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    fields: asked.fields.map(dateFields),
    walls: asked.walls.map((wall) => fromWall(wall)),
    setDate: asked.setDate.map(([at, day]) => new Date(at).setDate(day)),
    // As many arguments as the case gives: setHours(9, undefined) is not setHours(9).
    setHours: asked.setHours.map(([at, clock]) => Date.prototype.setHours.apply(new Date(at), clock as [number])),
  };
}
process.stdout.write(JSON.stringify({ tz: process.versions.tz, changes, names, offsetIds, intl, dates }));
