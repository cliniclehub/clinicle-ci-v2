// Routine schedules and due dates shadowed end to end: the server's python-app module starts the real Python app, the
// server's own shadow client (python-app/shadow.ts) is installed over its sidecar for `schedule` and `due`, and the
// server's own routine functions run over the cases test_schedule_shadow_contract.py sends, batch by batch with TZ set
// to the batch's zone: cron schedules too (Slice 3d-2), through cleanSchedule and nextOccurrence and the wrappers the
// server calls elsewhere (normalizeCronScheduleShown, nextCronRunsShown). After each case the client has finished with every comparison it made (settled), so none
// is dropped. Prints the answers, the client's counts (after each batch, and at the end), the zone Intl named in each
// batch, the app's counts and the log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { nextDueOf, schedulerDueOf, wakeHoldOf } from "../../../ai/server/routine-due.ts";
import { latestIntervalOccurrence } from "../../../ai/server/routine-intervals.ts";
import { cleanSchedule, loadSchedule, nextOccurrence } from "../../../ai/server/routine-schedules.ts";
import { nextCronRunsShown, normalizeCronScheduleShown } from "../../../ai/server/routine-shadow.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";

type Case = [string, ...unknown[]];
const request = JSON.parse(readFileSync(0, "utf8")) as { dataDir: string; batches: { tz: string; cases: Case[] }[] };
const any = (value: unknown) => value as never;
const shown = (answer: () => unknown) => {
  try { return JSON.stringify(answer()); } catch (error) { return `threw ${(error as Error).constructor.name}: ${(error as Error).message}`; }
};

function run([fn, ...args]: Case): string | undefined {
  switch (fn) {
    case "next": return shown(() => nextOccurrence(any(args[0]), any(args[1])));
    case "latest": return shown(() => latestIntervalOccurrence(any(args[0]), any(args[1])));
    // cleanSchedule and loadSchedule each show one comparison, sent together as the server sends them.
    case "clean": return JSON.stringify([shown(() => cleanSchedule(any(args[0]), any(args[1]))), JSON.stringify(loadSchedule(args[0], any(args[1])))]);
    case "runs": return shown(() => nextCronRunsShown(any(args[0]), any(args[1]), any(args[2])));
    case "normalize": return shown(() => normalizeCronScheduleShown(args[0], any(args[1])));
    case "nextDue": return shown(() => nextDueOf(any(args[0]), any(args[1]), any(args[2])));
    case "wakeHold": return shown(() => wakeHoldOf(any(args[0]), any(args[1]), any(args[2]), any(args[3])));
    case "schedulerDue": {
      const routines = args[0] as object[];
      const skips = args[4] as boolean[] | null;
      return shown(() => skips
        ? schedulerDueOf(any(routines), any(args[1]), any(args[2]), any(args[3]), (routine: object) => skips[routines.indexOf(routine)]!)
        : schedulerDueOf(any(routines), any(args[1]), any(args[2]), any(args[3])));
    }
    default: return undefined; // the other functions are not shadowed
  }
}

const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<unknown> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: unknown }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

const out: { answers: (string | undefined)[]; batchCounts: unknown[]; zones: (string | null)[]; counts: unknown; appCounts: unknown; logs: string[] } = { answers: [], batchCounts: [], zones: [], counts: null, appCounts: null, logs };
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  const shadow = createShadow({ sidecar, libraries: ["schedule", "due"], log: (line) => logs.push(line) });
  setShadowHook(shadow.hook);
  for (const { tz, cases } of request.batches) {
    process.env.TZ = tz;
    out.zones.push(Intl.DateTimeFormat().resolvedOptions().timeZone ?? null); // undefined for a TZ Intl does not resolve
    for (const one of cases) {
      out.answers.push(run(one));
      await shadow.settled();
    }
    out.batchCounts.push(structuredClone(shadow.counts()));
  }
  setShadowHook(null);
  out.counts = shadow.counts();
  out.appCounts = await health();
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(out));
