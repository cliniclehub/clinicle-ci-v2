// Runs the Node server's own RoutineManager over the seeded scheduling states of tick_states.ts for
// test_tick_parity.py, with the tick shadow's hook set: every decision it shows (the recovery its constructor runs, the
// startup runs, each tick) is printed with what it showed, for the port to replay.
//
// With `targeted`, the fixed states of TARGETED instead. With `identity`, each state runs again with no hook, and its
// transcript (every stub call, the microtasks after each start and interrupt, and the file after each step) must be
// the same: the shadow changes nothing, with a moving clock too. randomUUID gives each state the same ids in both runs
// (a checked routine's backoff jitter is a hash of a run's id), through syncBuiltinESMExports.
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

import type { ShadowHook } from "../../../ai/server/shadow-hook.ts";
import { numbered, runState, runTargeted, TARGETED } from "./tick_states.ts";

const request = JSON.parse(readFileSync(0, "utf8")) as { seed: number; first: number; count: number; zones: string[]; identity: boolean; targeted?: boolean };

let ids = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${(ids++).toString(16).padStart(12, "0")}`;
syncBuiltinESMExports();

const out: { shows: unknown[]; skipped: string[]; states: number; identical: number; different: number[]; moving: number } = { shows: [], skipped: [], states: 0, identical: 0, different: [], moving: 0 };
const run = (index: number, hook: ShadowHook | null) => (request.targeted ? runTargeted(index, hook) : runState(request, index, hook));
const [first, count] = request.targeted ? [0, TARGETED.length] : [request.first, request.count];
for (let index = first; index < first + count; index += 1) {
  const hook: ShadowHook = (library, input, output) => { if (library === "tick") out.shows.push({ input: structuredClone(input), output: structuredClone(output) }); };
  hook.wants = (library) => library === "tick";
  hook.skipped = (library, reason) => { if (library === "tick") out.skipped.push(reason ?? "held"); };
  ids = 0;
  const on = await run(index, hook);
  out.states += 1;
  if ("moving" in on && on.moving) out.moving += 1;
  if (!request.identity) continue;
  ids = 0;
  const off = await run(index, null);
  if (numbered(on.transcript) === numbered(off.transcript)) out.identical += 1;
  else out.different.push(index);
}
process.stdout.write(JSON.stringify(out));
