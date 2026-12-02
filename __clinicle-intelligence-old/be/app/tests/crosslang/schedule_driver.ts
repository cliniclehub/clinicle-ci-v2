// Runs the Node server's own routine schedules and due dates over the cases test_schedule_parity.py sends: each batch
// with process.env.TZ set to its zone (Node's local time follows it, as when time-zone.ts adopts the owner's zone), and
// the zone Intl then names for the process, which is what the shadow sends.
import { readFileSync } from "node:fs";

import { activeRunsOf, nextDueOf, schedulerDueOf, wakeHoldOf } from "../../../ai/server/routine-due.ts";
import { clockMinutes, intervalAllowsOccurrence, intervalHasRestrictions, isSameLocalDay, latestIntervalOccurrence, nextAlignedInterval } from "../../../ai/server/routine-intervals.ts";
import { cleanDays, cleanSchedule, cloneSchedule, limitResetOccurrence, loadSchedule, mergeScheduleUpdate, nextOccurrence } from "../../../ai/server/routine-schedules.ts";
import { activeMs } from "../../../ai/server/routine-waits.ts";
import { runsOnce } from "../../../ai/shared/limit-reset.ts";

type Case = [string, ...unknown[]];
const request = JSON.parse(readFileSync(0, "utf8")) as { batches: { tz: string; cases: Case[] }[] };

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
    case "next": return shown(() => nextOccurrence(any(args[0]), any(args[1])));
    case "latest": return shown(() => latestIntervalOccurrence(any(args[0]), any(args[1])));
    case "allows": return shown(() => intervalAllowsOccurrence(any(args[0]), any(args[1])));
    case "aligned": return shown(() => nextAlignedInterval(any(args[0]), any(args[1])));
    case "restricted": return shown(() => intervalHasRestrictions(any(args[0])));
    case "clock": return shown(() => clockMinutes(any(args[0])));
    case "sameDay": return shown(() => isSameLocalDay(any(args[0]), any(args[1])));
    case "clean": return JSON.stringify([shown(() => cleanSchedule(any(args[0]), any(args[1]))), JSON.stringify(loadSchedule(args[0], any(args[1])))]);
    case "merge": return shown(() => mergeScheduleUpdate(any(args[0]), any(args[1])));
    case "clone": return shown(() => cloneSchedule(any(args[0])));
    case "days": return shown(() => cleanDays(args[0]));
    case "reset": return shown(() => (args.length > 1 ? limitResetOccurrence(any(args[0]), any(args[1])) : limitResetOccurrence(any(args[0]))));
    case "runsOnce": return shown(() => runsOnce(any(args[0])));
    case "nextDue": return shown(() => nextDueOf(any(args[0]), any(args[1]), any(args[2])));
    case "wakeHold": return shown(() => wakeHoldOf(any(args[0]), any(args[1]), any(args[2]), any(args[3])));
    case "activeRuns": return shown(() => activeRunsOf(any(args[0]), any(args[1])));
    case "activeMs": return shown(() => activeMs(any(args[0]), any(args[1])));
    case "schedulerDue": {
      const routines = args[0] as object[];
      const skips = args[4] as boolean[] | null;
      const asked: number[] = [];
      const skip = (routine: object) => {
        asked.push(routines.indexOf(routine));
        return skips![routines.indexOf(routine)]!;
      };
      return shown(() => [skips ? schedulerDueOf(any(routines), any(args[1]), any(args[2]), any(args[3]), skip) : schedulerDueOf(any(routines), any(args[1]), any(args[2]), any(args[3])), asked]);
    }
    default: throw new Error(`unknown case ${fn}`);
  }
}

const batches = request.batches.map(({ tz, cases }) => {
  process.env.TZ = tz;
  return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null, answers: cases.map(answer) };
});
process.stdout.write(JSON.stringify({ tz: process.versions.tz, batches }));
