// Runs the Node server's own RoutineManager through the run lifecycles of routine_lifecycle_corpus.py, with stub
// options and an injected clock, for tests/contract/test_routine_lifecycle_golden.py. After each step it records the
// stub calls (with what they were given), every frame emitted, and the bytes of routines.json.
//
// stdin: {scenarios: [{name, steps: [...]}]}. stdout: {name: [{step, calls, file}]}.
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RUN_PROGRESS_WINDOW_MS } from "../../../ai/server/routine-progress-save.ts";
import { RoutineManager, type RoutineManagerOptions } from "../../../ai/server/routines.ts";

type Step = { op: string; [key: string]: unknown };
const request = JSON.parse(readFileSync(0, "utf8")) as { scenarios: { name: string; steps: Step[] }[] };

let ids = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${(ids++).toString(16).padStart(12, "0")}`;
syncBuiltinESMExports();
// Run progress waits for its window, which no scenario reaches: the file changes only when the manager saves it, so a
// slow machine reads the same bytes. `stop` flushes what waits.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, delay?: number, ...args: unknown[]) =>
  delay === RUN_PROGRESS_WINDOW_MS ? { unref() {} } : realTimeout(run, delay, ...args)) as typeof setTimeout;
const quiet = () => {};
console.warn = quiet;
console.error = quiet;

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const base = { eventId: "e", provider: "claude", createdAt: "2026-01-01T00:00:00.000Z" };
const out: Record<string, unknown[]> = {};

for (const scenario of request.scenarios) {
  ids = 0;
  const folder = mkdtempSync(join(tmpdir(), "omb-lifecycle-"));
  const file = join(folder, "routines.json");
  let now = Date.UTC(2026, 5, 15, 8, 0);
  let threads = 0;
  let calls: unknown[] = [];
  const set: Record<string, unknown> = { botState: "ready", startError: null, pending: false, refused: null, routineTurn: true, backup: false };
  const log = (...parts: unknown[]) => calls.push(structuredClone(parts));
  const options: RoutineManagerOptions = {
    file,
    now: () => now,
    emit: (payload) => log("frame", payload),
    botState: (botId) => { log("botState", botId, set.botState); return set.botState as "ready"; },
    createTask: (botId, title) => { const task = { threadId: `task-${++threads}` }; log("createTask", botId, title, task); return task; },
    startTurn: async (botId, threadId, prompt, runOn, trigger) => {
      log("startTurn", botId, threadId, prompt, runOn, trigger);
      const error = set.startError as { message: string; code?: string; status?: number } | null;
      if (error) throw Object.assign(new Error(error.message), error.code ? { code: error.code } : {}, error.status ? { status: error.status } : {});
    },
    interruptTurn: async (botId, threadId) => { log("interruptTurn", botId, threadId); },
    onRunChanged: (run) => log("onRunChanged", run.id, run.status),
    onRunFailed: (run, alert) => log("onRunFailed", run.id, run.status, run.error ?? null, alert === undefined ? "default" : alert),
    onRunDeferred: (run, alert) => log("onRunDeferred", run.id, run.status, alert ?? null),
    onRunCut: (run) => log("onRunCut", run.id, run.threadId),
    hasPendingDelegations: () => set.pending as boolean,
    refusedHandoff: () => set.refused as string | null,
    routineTurn: () => set.routineTurn as boolean,
    limitBackup: () => set.backup as boolean,
  };
  let manager = new RoutineManager(options);
  const latest = () => manager.listRuns().filter((run) => run.threadId).sort((a, b) => (a.threadId! < b.threadId! ? 1 : -1))[0];
  const newest = () => [...manager.listRuns()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))[0];
  const records: unknown[] = [];
  for (const step of scenario.steps) {
    calls = [];
    let result: unknown;
    try {
      if (step.op === "create") result = manager.create(step.routine as never).nextRunAt;
      else if (step.op === "run") result = manager.runNow(manager.listRoutines()[(step.routine as number) ?? 0]!.id)?.status ?? null;
      else if (step.op === "tick") await manager.tick();
      else if (step.op === "event") result = manager.handleRuntimeEvent({ ...base, threadId: latest()?.threadId ?? "none", ...(step.event as object) } as never)?.status ?? null;
      else if (step.op === "advance") now += step.ms as number;
      else if (step.op === "set") Object.assign(set, step.values as object);
      else if (step.op === "cancel") result = (await manager.cancelRun(newest()?.id ?? "none", step.reason as string | undefined))?.status ?? null;
      else if (step.op === "fail") manager.failThread(latest()?.threadId ?? "none", step.message as string, (step.facts as object) ?? {});
      else if (step.op === "reject") manager.rejectResult(newest()?.id ?? "none", step.why as string);
      else if (step.op === "stop") manager.stop();
      else if (step.op === "close") manager.close();
      // A process that died: nothing flushed, a new manager reads what is on disk.
      else if (step.op === "restart") manager = new RoutineManager(options);
      else throw new Error(`unknown step ${step.op}`);
    } catch (error) {
      result = `threw: ${(error as Error).message}`;
    }
    await settle();
    let disk: string | null = null;
    try { disk = readFileSync(file, "utf8"); } catch {}
    records.push({ step: step.op, result: result ?? null, calls, file: disk });
  }
  manager.close();
  await settle();
  rmSync(folder, { recursive: true, force: true });
  out[scenario.name] = records;
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
