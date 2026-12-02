// Runs the Node server's own cron functions (be/ai/shared/routine-schedule.ts on croner 10.0.1, and the server's
// cleanSchedule, loadSchedule and nextOccurrence) over the cases test_cron_parity.py sends, each batch with
// process.env.TZ set to its zone.
//
// With "--facts" it answers nothing and instead records, for each case, what Node's croner itself did: the earliest
// and latest instant it formatted (its toTZ), the most steps one of its searches took (how deep croner's own chain of
// calls goes; the server makes them in a loop), and whether it read the pattern as a date (Date.parse). The test reads
// these to check that each answer the port does not give is one it cannot know (an instant outside the zone rules Node
// wrote, a pattern read as a date) and that the port's search took the same steps.
import { readFileSync } from "node:fs";

import { CronDate } from "croner";

import { cleanSchedule, loadSchedule, nextOccurrence } from "../../../ai/server/routine-schedules.ts";
import { normalizeCronSchedule, nextCronRuns } from "../../../ai/shared/routine-schedule.ts";

type Case = [string, ...unknown[]];
const request = JSON.parse(readFileSync(0, "utf8")) as { batches: { tz: string; cases: Case[] }[] };
const facts = process.argv.includes("--facts");

// A throw is an answer too: its class and message, which the port must give byte for byte.
const shown = (answer: () => unknown) => {
  try {
    return JSON.stringify(answer());
  } catch (error) {
    return `threw ${(error as Error).constructor.name}: ${(error as Error).message}`;
  }
};
// Loose on purpose: the cases hold whatever JSON a request or a file may.
const any = (value: unknown) => value as never;

function answer([fn, ...args]: Case): string | undefined {
  switch (fn) {
    case "runs": return shown(() => nextCronRuns(any(args[0]), any(args[1]), any(args[2])));
    case "normalize": return shown(() => normalizeCronSchedule(args[0], any(args[1])));
    case "clean": return JSON.stringify([shown(() => cleanSchedule(any(args[0]), any(args[1]))), JSON.stringify(loadSchedule(args[0], any(args[1])))]);
    case "next": return shown(() => nextOccurrence(any(args[0]), any(args[1])));
    default: throw new Error(`unknown case ${fn}`);
  }
}

let earliest = Infinity;
let latest = -Infinity;
let depth = 0;
let steps = 0;
let deepest = 0;
let parsed = false;
if (facts) {
  const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  Intl.DateTimeFormat.prototype.formatToParts = function (date?: Date | number) {
    const at = date === undefined ? Date.now() : +date;
    if (at < earliest) earliest = at;
    if (at > latest) latest = at;
    return formatToParts.call(this, date);
  };
  const parse = Date.parse;
  Date.parse = (text: string) => { parsed = true; return parse(text); };
  const prototype = CronDate.prototype as unknown as { recurse(...args: unknown[]): unknown };
  const recurse = prototype.recurse;
  prototype.recurse = function (...args: unknown[]) {
    // A call from outside starts a search; every call made inside it is one more step of it.
    if (depth === 0) steps = 0;
    depth += 1;
    steps += 1;
    if (steps > deepest) deepest = steps;
    try { return recurse.apply(this, args); } finally { depth -= 1; }
  };
}

function observed(one: Case): [number | null, number | null, number, boolean] {
  earliest = Infinity;
  latest = -Infinity;
  depth = 0;
  deepest = 0;
  parsed = false;
  answer(one);
  return [Number.isFinite(earliest) ? earliest : null, Number.isFinite(latest) ? latest : null, deepest, parsed];
}

// croner makes new Intl formatters for every instant it reads. Their ICU memory is outside V8's heap, which stays
// small, so V8 hardly collects them: this corpus held 3.5 GB a process, and two run at once. So a full collection every
// COLLECT_EVERY cases (the test passes --expose-gc and a small young generation).
const COLLECT_EVERY = 500;
let answered = 0;
const batches = request.batches.map(({ tz, cases }) => {
  process.env.TZ = tz;
  return {
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    answers: cases.map((one) => {
      if ((answered += 1) % COLLECT_EVERY === 0) globalThis.gc?.();
      return (facts ? observed : answer)(one);
    }),
  };
});
process.stdout.write(JSON.stringify({ tz: process.versions.tz, icu: process.versions.icu, batches }));
