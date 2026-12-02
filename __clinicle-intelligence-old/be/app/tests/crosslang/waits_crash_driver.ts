// Slice 7d's crash points: the server's client of the Python owner (python-app/waits-owner.ts) over the real endpoint
// (waits_owner_stdio.py), with the real wait host (wait-host.ts) and the real routine manager, whose receipts are in
// routines.json. A settle of two fired waits, each with a follow-up and a card, a new wait and a cancel are cut at each
// question, before the server answers it or after, either by the app dying (the server lives and a new app comes) or by
// the whole server dying (a new server over the same files, with the app as owner or with TypeScript's own manager).
// After the next ticks it reports, for each scenario, how often each wait was posted, followed up and its card settled.
//
//   node waits_crash_driver.ts <python>
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { RoutineManager } from "../../../ai/server/routines.ts";
import type * as Client from "../../../ai/server/python-app/waits-owner.ts";
import type { WaitQuestion, WaitsLink } from "../../../ai/server/python-app/waits-owner.ts";
import { cancelWaitFromCard, createWaitHost } from "../../../ai/server/wait-host.ts";
import { WaitManager, type Waits } from "../../../ai/server/waits.ts";

const { AppWaits } = (await import(process.env.OMB_WAITS_CLIENT ?? "../../../ai/server/python-app/waits-owner.ts")) as typeof Client;
const [python] = process.argv.slice(2);
const child = spawn(python!, ["-m", "tests.crosslang.waits_owner_stdio"], { cwd: join(import.meta.dirname, "..", ".."), stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
const say = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
const hear = async () => {
  const next = await lines.next();
  if (next.done) throw new Error("the Python owner stopped");
  return JSON.parse(next.value) as { t: string; path: string; ask: string; status: number; body: string };
};
const open = async (dir: string) => { say({ t: "open", dir }); await hear(); };
const turns = async (count = 20) => { for (let at = 0; at < count; at++) await new Promise((done) => setImmediate(done)); };

type Death = "app" | "server-py" | "server-ts";
interface Cut { death: Death; at: number; when: "before" | "after" }

let clock = 1_700_000_000_000;

/** One data folder and what outlives any process in it: the chat's messages, the routine runs. */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), "omb-waits-crash-"));
  const files = new Map<string, { size: number; mtimeMs: number }>();
  const messages: any[] = [];
  const unread: string[] = [];
  const store = {
    bot: (id: string) => (id === "b1" ? { id, name: "Scout", busy: false } : null),
    messagesFor: (_thread: string) => messages,
    appendMessage: (_thread: string, message: object) => { const made = { id: `m${messages.length + 1}`, ...message }; messages.push(made); return made; },
    patchMessage: (_thread: string, id: string, patch: object) => { Object.assign(messages.find((one) => one.id === id), patch); },
    patchTask: () => unread.push("unread"),
  };
  const routinesFile = join(dir, "routines.json");
  let routines = new RoutineManager({ file: routinesFile, now: () => clock, botState: () => "ready", createTask: () => null, startTurn: async () => {} });
  const options = () => ({
    ...createWaitHost({ store: store as never, directChat: () => true, threadBusy: () => false, wrote: () => {}, notify: () => {}, enqueue: (input) => routines.enqueueWebhook(input), cloudHome: false, now: () => clock }),
    file: join(dir, "waits.json"), now: () => clock,
    probes: { stamp: async (path: string) => files.get(path) ?? null, page: async () => ({ ok: true as const, text: "" }), processes: async () => [] },
  });
  const restartRoutines = () => { routines = new RoutineManager({ file: routinesFile, now: () => clock, botState: () => "ready", createTask: () => null, startTurn: async () => {} }); };
  const waitsOnDisk = () => { try { return (JSON.parse(readFileSync(join(dir, "waits.json"), "utf8")) as { waits: any[] }).waits; } catch { return []; } };
  const report = () => ({
    notices: ["a", "b"].map((label) => messages.filter((m) => m.wait && m.text.startsWith(`${label}:`)).length),
    followUps: ["a", "b"].map((label) => routines.listRuns().filter((run) => run.routineName === label).length),
    cards: messages.filter((m) => m.card?.waitRequest).map((m) => `${m.card.waitRequest.label}:${m.card.waitRequest.settled ?? "open"}${m.card.undone ? ":undone" : ""}`),
    left: waitsOnDisk().map((wait) => `${wait.label}:${wait.ending?.status ?? "open"}`),
  });
  return { dir, files, messages, store, options, report, restartRoutines, waitsOnDisk };
}

/** The app's client with a link that can cut an operation at its nth question. */
function client(options: ReturnType<Awaited<ReturnType<typeof world>>["options"]>, dir: string) {
  const state = { cut: null as null | { cut: Cut; op: string; seen: number }, up: true, listeners: [] as Array<() => void>, dead: false, fired: false };
  const link: WaitsLink = {
    ready: () => state.up && !state.dead,
    onReady: (listener) => { state.listeners.push(listener); },
    send: async (op, body, question: WaitQuestion) => {
      if (state.dead) throw new Error("this server is gone");
      say({ t: "op", op, body: JSON.stringify(body) });
      for (;;) {
        const message = await hear();
        if (message.t === "died") {
          state.up = false;
          throw new Error("the app died");
        }
        if (message.t === "reply") {
          if (message.status !== 200) throw new Error(`refused ${op}: ${message.status} ${message.body}`);
          return JSON.parse(message.body) as unknown;
        }
        const cut = state.cut;
        if (cut && cut.op === op && message.path !== "/v1/auto-wait-alive" && cut.seen++ === cut.cut.at) {
          state.fired = true;
          if (cut.cut.when === "after") question(message.path, JSON.parse(message.ask));
          // A dead server does nothing more: not even what its client would do on hearing of it.
          if (cut.cut.death !== "app") state.dead = true;
          say({ t: "die" });
          continue;
        }
        const answer = question(message.path, JSON.parse(message.ask));
        say(answer ? { t: "answer", body: JSON.stringify(answer) } : { t: "refuse" });
      }
    },
  };
  const waits = new AppWaits({ ...options, link });
  const idle = async () => {
    const inner = waits as unknown as { pumping: unknown; queue: unknown[]; fresh: boolean };
    const until = Date.now() + 20_000;
    while (!state.dead && state.up && (inner.pumping || inner.queue.length || !inner.fresh)) {
      if (Date.now() > until) throw new Error("the app's client never settled");
      await new Promise((done) => setImmediate(done));
    }
    await turns();
  };
  const revive = async () => {
    await open(dir);
    state.up = true;
    state.cut = null;
    for (const listener of state.listeners) listener();
    await idle();
  };
  return { state, waits, idle, revive };
}

const results: object[] = [];

async function scenario(flow: "settle" | "create" | "cancel", cut: Cut): Promise<boolean> {
  const place = await world();
  await open(place.dir);
  let app = client(place.options(), place.dir);
  await app.idle();
  const make = (waits: Waits, label: string) => waits.create({ botId: "b1", threadId: "t1", label, followUp: `after ${label}`, condition: { kind: "file_exists", path: `/${label}` } });
  const arm = (op: string) => { app.state.cut = { cut, op, seen: 0 }; };
  let outcome = "ok";
  const attempt = async (work: () => unknown) => { try { await work(); } catch (error) { outcome = (error as Error).message; } };
  if (flow === "create") {
    arm("tick-never");
    app.state.cut = { cut, op: "create", seen: 0 };
    await attempt(() => make(app.waits, "a"));
  } else {
    await make(app.waits, "a");
    await make(app.waits, "b");
    if (flow === "cancel") {
      arm("cancel");
      const first = app.waits.all()[0]!;
      await attempt(() => cancelWaitFromCard(app.waits, place.store as never, { botId: "b1", threadId: "t1", messageId: first.cardMessageId!, waitId: first.id }));
    } else {
      place.files.set("/a", { size: 1, mtimeMs: 1 });
      place.files.set("/b", { size: 1, mtimeMs: 1 });
      clock += 5_000;
      arm("tick-settle");
      await attempt(() => app.waits.tick());
    }
  }
  const fired = app.state.fired;
  if (fired) {
    let next: Waits;
    if (cut.death === "app") {
      await app.revive();
      next = app.waits;
    } else {
      await app.waits.close();
      place.restartRoutines();
      if (cut.death === "server-ts") next = new WaitManager(place.options());
      else {
        await open(place.dir);
        app = client(place.options(), place.dir);
        await app.idle();
        next = app.waits;
      }
    }
    for (let tick = 0; tick < 3; tick++) {
      clock += 5_000;
      await next.tick();
      if (next === app.waits) await app.idle();
    }
    results.push({ flow, ...cut, outcome, ...place.report() });
  } else if (cut.at === 0) {
    results.push({ flow, ...cut, outcome: "never asked" });
  }
  await app.waits.close();
  rmSync(place.dir, { recursive: true, force: true });
  return fired;
}

console.error = () => {};
console.warn = () => {};
for (const flow of ["settle", "create", "cancel"] as const) {
  for (const death of ["app", "server-py", "server-ts"] as const) {
    for (const when of ["before", "after"] as const) {
      for (let at = 0; await scenario(flow, { death, at, when }); at++);
    }
  }
}
console.log(JSON.stringify(results));
child.stdin!.end();
process.exit(0);
