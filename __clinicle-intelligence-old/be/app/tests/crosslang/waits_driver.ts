// Slice 7d's parity driver: the TypeScript WaitManager (the oracle) and the server's client of the Python owner
// (python-app/waits-owner.ts, over the real endpoint, waits_owner_stdio.py) run the same seeded operations over the same
// world, each on its own data folder. After every step the file's bytes, the records, the wake time, the operation's
// answer and every post, follow-up and card must be the same. Ids, which each side draws at random, are compared by the
// order they first appear in.
//
//   node waits_driver.ts <python> <first seed> <sequences> [steps]
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { switchAutomationsOff } from "../../../ai/server/move-freeze.ts";
import type * as Client from "../../../ai/server/python-app/waits-owner.ts";
import type { WaitQuestion, WaitsLink } from "../../../ai/server/python-app/waits-owner.ts";
import { WaitManager, type NewWaitCondition, type WaitManagerOptions, type WaitRecord, type Waits } from "../../../ai/server/waits.ts";

const [python, firstSeed = "1", sequences = "50", maxSteps = "40"] = process.argv.slice(2);
const child = spawn(python!, ["-m", "tests.crosslang.waits_owner_stdio"], { cwd: join(import.meta.dirname, "..", ".."), stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
const say = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
const hear = async () => {
  const next = await lines.next();
  if (next.done) throw new Error("the Python owner stopped");
  return JSON.parse(next.value) as { t: string; path: string; ask: string; status: number; body: string };
};
const open = async (dir: string) => { say({ t: "open", dir }); await hear(); };
// A bug in the client (the parity test's own copy of python-app/waits-owner.ts), or the client itself.
const { AppWaits } = (await import(process.env.OMB_WAITS_CLIENT ?? "../../../ai/server/python-app/waits-owner.ts")) as typeof Client;

let seed = 0;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n: number) => Math.floor(random() * n);
const pick = <T>(list: readonly T[]) => list[int(list.length)]!;
const chance = (p: number) => random() < p;

const BOTS = ["b1", "b2", "b3"];
const THREADS = ["t1", "t2", "t3"];
const URLS = ["http://example.test/1", "http://example.test/2", "http://example.test/ü?q=“x”"];
const PATHS = ["/f/one", "/f/two", "/f/thrée \u{1F4C4}"];
const PROCESSES = ["nginx", "4242", "Safari"];
const WORDS = ["ready", "Gone", "ship  it", "é\u{1F600}", "\ud800odd", "a\"b\\c", "line break", "__proto__", " "];

interface World {
  bots: Map<string, boolean>;
  dead: Set<string>;
  files: Map<string, { size: number; mtimeMs: number }>;
  pages: Map<string, { ok: true; text: string } | { ok: false; refused: boolean; error: string }>;
  processes: string[] | null;
  post: Map<string, "ok" | "busy" | "throw">;
  card: "ok" | "none" | "throw";
  follow: "ok" | "throw";
  alive: "ok" | "throw";
  /** While set, every check waits for it; `entered` counts the checks that began waiting. */
  gate: Promise<void> | null;
  entered: number;
}

function newWorld(): World {
  return {
    bots: new Map(BOTS.map((id) => [id, chance(0.3)])), dead: new Set(), files: new Map(),
    // Some pages unreadable from the start, so checks back off.
    pages: new Map(URLS.map((url) => [url, chance(0.35) ? { ok: false as const, refused: false, error: "The page could not be reached." } : { ok: true as const, text: "" }])),
    processes: ["nginx"], post: new Map(), card: "ok", follow: "ok", alive: "ok", gate: null, entered: 0,
  };
}

function changeWorld(world: World): void {
  switch (int(10)) {
    case 0: { const bot = pick(BOTS); if (chance(0.15)) world.bots.delete(bot); else world.bots.set(bot, chance(0.5)); break; }
    case 1: { const key = `${pick(BOTS)}/${pick(THREADS)}`; if (chance(0.25)) world.dead.add(key); else world.dead.delete(key); break; }
    case 2: case 3: {
      const path = pick(PATHS);
      if (chance(0.35)) world.files.delete(path); else world.files.set(path, { size: int(3), mtimeMs: pick([1, 2.5, 1732612345678.1235, 0.1 + 0.2]) });
      break;
    }
    case 4: case 5: {
      const url = pick(URLS);
      world.pages.set(url, chance(0.25) ? { ok: false, refused: chance(0.2), error: pick(["The page answered 503.", "That address could not be found."]) } : { ok: true, text: chance(0.5) ? `all ${pick(WORDS)} now` : "nothing here" });
      break;
    }
    case 6: world.processes = chance(0.15) ? null : PROCESSES.filter(() => chance(0.4)); break;
    case 7: { const thread = pick(THREADS); world.post.set(thread, pick(["ok", "ok", "busy", "busy", "throw"] as const)); break; }
    case 8: world.card = pick(["ok", "ok", "ok", "none", "throw"]); world.follow = pick(["ok", "ok", "ok", "throw"]); break;
    default: world.alive = chance(0.08) ? "throw" : "ok";
  }
}

let clock = 0;
const now = () => clock;

/** What a callback reads of a wait: the check's own marks (`sawBusy`, `sawText`) and counters are no part of it. */
function seen(wait: WaitRecord): object {
  const { id, botId, threadId, label, followUp, cardMessageId, createdAt, expiresAt, ending } = wait;
  const condition = { ...wait.condition } as Record<string, unknown>;
  delete condition.sawBusy;
  delete condition.sawText;
  return { id, botId, threadId, label, followUp, cardMessageId, createdAt, expiresAt, ending, condition };
}

/** Makes what `wait` waits for happen, as often as not. */
function fulfil(world: World, wait: WaitRecord): void {
  const condition = wait.condition;
  switch (condition.kind) {
    case "url_contains": world.pages.set(condition.url, { ok: true, text: `it says ${condition.text.replace(/\s+/g, " ")}` }); break;
    case "url_missing": world.pages.set(condition.url, { ok: true, text: condition.sawText ? "nothing" : `${condition.text.replace(/\s+/g, " ")}` }); break;
    case "file_exists": world.files.set(condition.path, { size: 1, mtimeMs: 1 }); break;
    case "file_missing": world.files.delete(condition.path); break;
    case "file_changed": world.files.set(condition.path, { size: int(5) + 3, mtimeMs: int(9) }); break;
    case "process_running": world.processes = [condition.process]; break;
    case "process_gone": world.processes = []; break;
    case "bot_idle": world.bots.set(condition.botId, !condition.sawBusy); break;
  }
}

function optionsFor(world: World, file: string, calls: unknown[]): WaitManagerOptions {
  let cards = 0;
  // What the file holds when a callback runs: an ending is saved before its post, removed after its follow-up.
  const saved = () => {
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as { waits: Array<Record<string, any>> }).waits.map((wait) => [wait?.id, wait?.ending?.status ?? null, wait?.cardMessageId ?? null]);
    } catch { return null; }
  };
  const gated = async () => { if (world.gate) { const gate = world.gate; world.entered++; await gate; } };
  return {
    file, now,
    probes: {
      page: async (url) => { await gated(); return world.pages.get(url) ?? { ok: false, refused: false, error: "The page could not be reached." }; },
      stamp: async (path) => { await gated(); const stamp = world.files.get(path); return stamp ? { ...stamp } : null; },
      processes: async () => { await gated(); if (!world.processes) throw new Error("no ps"); return world.processes.map((name, index) => (/^\d+$/.test(name) ? { pid: Number(name), name: "worker" } : { pid: index + 1, name })); },
    },
    sourceAlive: (botId, threadId) => {
      if (world.alive === "throw") throw new Error("the store is not there");
      return world.bots.has(botId) && !world.dead.has(`${botId}/${threadId}`);
    },
    botBusy: (botId) => world.bots.get(botId),
    post: (wait, notice) => {
      const mode = world.post.get(wait.threadId) ?? "ok";
      calls.push(["post", seen(wait), notice, mode, saved()]);
      if (mode === "throw") throw new Error("post failed");
      return mode === "ok";
    },
    followUp: (wait) => { calls.push(["followUp", seen(wait), saved()]); if (world.follow === "throw") throw new Error("no routines"); },
    showCard: (wait) => {
      calls.push(["showCard", seen(wait), saved()]);
      if (world.card === "throw") throw Object.assign(new Error("the chat is gone"), { status: 410 });
      return world.card === "ok" ? `card-${++cards}` : undefined;
    },
    settleCard: (wait, how) => { calls.push(["settleCard", seen(wait), how, saved()]); if (world.follow === "throw") throw new Error("no card"); },
  };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
const namer = () => {
  const names = new Map<string, string>(), ids = new Map<string, string>();
  const name = (id: string) => {
    let known = names.get(id);
    if (known === undefined) { known = `#${ids.size}`; names.set(id, known); ids.set(known, id); }
    return known;
  };
  return Object.assign((text: string) => text.replace(UUID, name), { id: (named: string) => ids.get(named) });
};

const counts = { backedOff: 0, gatedTicks: 0, interleaved: 0, sequences: 0, steps: 0, creates: 0, created: 0, ticks: 0, posts: 0, followUps: 0, cards: 0, restarts: 0, childRestarts: 0, damaged: 0, unreadable: 0, failedSaves: 0, refused: 0, errors: 0, fired: 0, expired: 0, stopped: 0 };
const differences: unknown[] = [];

async function sequence(number: number): Promise<void> {
  seed = number;
  clock = 1_700_000_000_000 + int(1_000_000);
  const world = newWorld();
  const root = mkdtempSync(join(tmpdir(), "omb-waits-parity-"));
  const dirs = { ts: join(root, "ts"), py: join(root, "py") };
  mkdirSync(dirs.ts); mkdirSync(dirs.py);
  const files = { ts: join(dirs.ts, "waits.json"), py: join(dirs.py, "waits.json") };
  const calls = { ts: [] as unknown[], py: [] as unknown[] };
  const names = { ts: namer(), py: namer() };
  const tsOptions = optionsFor(world, files.ts, calls.ts), pyOptions = optionsFor(world, files.py, calls.py);
  let listeners: Array<() => void> = [];
  const link: WaitsLink = {
    ready: () => true,
    onReady: (listener) => { listeners.push(listener); },
    send: async (op, body, question: WaitQuestion) => {
      say({ t: "op", op, body: JSON.stringify(body) });
      for (;;) {
        const message = await hear();
        if (message.t === "reply") {
          if (message.status !== 200) throw new Error(`refused ${op}: ${message.status} ${message.body}`);
          return JSON.parse(message.body) as unknown;
        }
        const answer = question(message.path, JSON.parse(message.ask));
        say(answer ? { t: "answer", body: JSON.stringify(answer) } : { t: "refuse" });
      }
    },
  };
  await open(dirs.py);
  let ts: Waits = new WaitManager(tsOptions);
  let py = new AppWaits({ ...pyOptions, link });
  const inner = () => py as unknown as { pumping: unknown; queue: unknown[]; loaded: boolean; fresh: boolean };
  const idle = async () => {
    const until = Date.now() + 20_000;
    while (inner().pumping || inner().queue.length || !inner().loaded || !inner().fresh) {
      if (Date.now() > until) throw new Error("the app's client never settled");
      await new Promise((done) => setImmediate(done));
    }
  };
  await idle();
  const history: string[] = [];

  /** The same operation on both sides: each answer, or how it failed. */
  const both = async (work: (waits: Waits, side: "ts" | "py") => unknown) => {
    const results: string[] = [];
    for (const side of ["ts", "py"] as const) {
      let answer: unknown;
      try { answer = { ok: await work(side === "ts" ? ts : py, side) ?? null }; }
      catch (error) {
        counts.errors += side === "ts" ? 1 : 0;
        const code = (error as { code?: string }).code;
        answer = { threw: code && /^E[A-Z]+$/.test(code) ? code : (error as Error).message };
      }
      await idle();
      results.push(names[side](JSON.stringify(answer)));
    }
    return results as [string, string];
  };

  const observe = async (label: string, results: [string, string]) => {
    const shown = (side: "ts" | "py") => {
      const waits = side === "ts" ? ts : py;
      return {
        result: results[side === "ts" ? 0 : 1],
        file: existsSync(files[side]) ? names[side](readFileSync(files[side]).toString("latin1")) : null,
        all: names[side](JSON.stringify(waits.all())),
        owners: waits.owners(),
        wake: waits.nextWakeAt(),
        calls: names[side](JSON.stringify(calls[side])),
      };
    };
    const a = shown("ts"), b = shown("py");
    counts.backedOff += ts.all().filter((wait) => wait.errors > 0).length;
    for (const call of calls.ts as Array<[string, unknown, { status?: string }?]>) {
      if (call[0] === "post") { counts.posts++; const status = call[2]?.status as "fired" | "expired" | "stopped"; counts[status]++; }
      else if (call[0] === "followUp") counts.followUps++;
      else counts.cards++;
    }
    calls.ts.length = 0; calls.py.length = 0;
    history.push(label);
    for (const key of Object.keys(a) as Array<keyof typeof a>) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        differences.push({ sequence: number, step: history.length, history: history.slice(-6), key, ts: a[key], py: b[key] });
        throw new Error("differs");
      }
    }
  };

  const indexed = () => { const waits = ts.all(); if (!waits.length) return null; const at = int(waits.length); return { at, ts: waits[at]!, py: py.all()[at]! }; };

  const input = () => {
    const kind = pick(["url_contains", "url_missing", "file_exists", "file_missing", "file_changed", "process_running", "process_gone", "bot_idle"] as const);
    const condition: NewWaitCondition = kind === "url_contains" || kind === "url_missing" ? { kind, url: pick(URLS), text: pick(["ready", "Gone", "ship it", "é\u{1F600}"]) }
      : kind === "bot_idle" ? { kind, botId: pick([...BOTS, "b4"]), botName: pick(["Scout", "Zoë \u{1F916}", "x\"y"]) }
      : kind === "process_running" || kind === "process_gone" ? { kind, process: pick(PROCESSES) }
      : { kind, path: pick(PATHS) };
    const heavy = chance(0.5);
    return {
      botId: heavy ? "b1" : pick(BOTS), threadId: heavy && chance(0.7) ? "t1" : pick(THREADS), label: `${pick(WORDS)} ${int(50)}`, condition,
      ...(chance(0.5) ? { followUp: `then ${pick(WORDS)}` } : {}), ...(chance(0.6) ? { hours: pick([1, 1, 2, 24, 168]) } : {}),
    };
  };

  const restart = async (sweep: boolean) => {
    await py.close();
    listeners = [];
    // A bot deleted while the server was stopped, as often as not one that keeps a wait.
    const owners = ts.owners();
    if (sweep && owners.length && chance(0.5)) world.bots.delete(pick(owners));
    await open(dirs.py);
    ts = new WaitManager(tsOptions);
    py = new AppWaits({ ...pyOptions, link });
    if (sweep) {
      // bot-automations.ts at a start: TypeScript removes at once, the app's client once loaded.
      py.sweepOrphans((botId) => world.bots.has(botId));
      // One whose save fails is logged there, never thrown on.
      for (const botId of ts.owners()) if (!world.bots.has(botId)) try { ts.removeForBot(botId); } catch { /* the next start removes it */ }
    }
    await idle();
  };

  const damage = (): Buffer => {
    const text = existsSync(files.ts) ? readFileSync(files.ts, "utf8") : '{"version":1,"waits":[]}';
    const whole = () => {
      let parsed: { version: unknown; waits: Array<Record<string, unknown>> };
      try { parsed = JSON.parse(text); } catch { return Buffer.from(text.slice(0, int(text.length + 1))); }
      if (!parsed || !Array.isArray(parsed.waits)) return Buffer.from(text.slice(0, int(text.length + 1)));
      const waits = parsed.waits;
      const chosen = waits.length ? waits[int(waits.length)]! : null;
      const one = chosen && typeof chosen === "object" ? chosen : null;
      const odd = () => pick([null, true, 0, -0, 1e300, -5, 2.5, 3600000.5, 9e15, "", "7", [], {}, "x", 1500, 0.1]);
      if (one) {
        const field = pick(["id", "botId", "threadId", "label", "condition", "followUp", "createdAt", "expiresAt", "nextCheckAt", "errors", "cardMessageId", "ending", "extra"]);
        switch (int(7)) {
          case 0: delete one[field]; break;
          case 1: one[field] = odd(); break;
          case 2: { const condition = one.condition as Record<string, unknown> | undefined; if (condition) condition[pick(["kind", "url", "text", "sawText", "path", "before", "process", "botId", "botName", "sawBusy", "more"])] = chance(0.3) ? { size: odd(), mtimeMs: odd(), z: 1 } : chance(0.5) ? pick(["url_contains", "url_missing", "file_exists", "file_changed", "bot_idle", "process_gone"]) : odd(); break; }
          case 3: waits.push(structuredClone(one)); break;
          case 4: { const reversed = Object.fromEntries(Object.entries(one).reverse()); waits[waits.indexOf(one)] = { zz: 1, ...reversed }; break; }
          case 5: { const numeric = pick(["createdAt", "expiresAt", "nextCheckAt", "errors"]); one[numeric] = pick([clock, clock - 1, clock + 1, clock + 0.5, 0, 1e300, -1e300, 2000, 3, 0.5, 8.7e15]); break; }
          default: one.ending = chance(0.5) ? { status: pick(["fired", "expired", "stopped", "other"]), text: "old", more: 1 } : { status: "fired", text: pick(WORDS) };
        }
      } else waits.push({ bad: 1 });
      if (chance(0.05)) parsed.version = pick([2, "1", true, 1.0, null]);
      let out = JSON.stringify(parsed, null, chance(0.5) ? 2 : 0);
      if (chance(0.1)) out = out.replace(/"errors": ?(\d+)/, '"errors": 1e400');
      if (chance(0.03)) out = `﻿${out}`;
      if (chance(0.03)) out = out.replace(/"createdAt": ?\d+/, '"createdAt": NaN');
      if (chance(0.03)) out = out.replace(/"label": ?"/, '"label": "k","label": "');
      const bytes = Buffer.from(out);
      if (chance(0.05) && bytes.length) bytes[int(bytes.length)] = 0xff;
      return bytes;
    };
    return chance(0.05) ? Buffer.from(pick(["", "[]", "null", "{", '{"version":1}', '{"version":1,"waits":{}}', "garbage"])) : whole();
  };

  const steps = 8 + int(Number(maxSteps) - 7);
  const crowded = chance(0.15);
  for (let step = 0; step < steps; step++) {
    counts.steps++;
    // A crowded sequence mostly makes waits, so that a bot reaches its limit before a restart or a damaged file.
    const roll = crowded && chance(0.5) ? 0 : int(100);
    // Not while the driver writes a file itself.
    const failing = chance(0.025) && roll < 93;
    if (failing) {
      for (const dir of Object.values(dirs)) chmodSync(dir, 0o500);
      counts.failedSaves++;
    }
    try {
      if (!failing && chance(0.1) && ts.all().length) {
        // A wait's moment: what it waits for happens, its check is due, and a tick.
        const waits = ts.all(), wait = pick(waits);
        fulfil(world, wait);
        if (Number.isSafeInteger(wait.nextCheckAt) && wait.nextCheckAt > clock && wait.nextCheckAt < 3e12) clock = wait.nextCheckAt;
        if (chance(0.8)) world.post.clear();
        counts.ticks++;
        await observe("moment", await both((one) => one.tick()));
      } else if (!failing && chance(0.08) && ts.all().length) {
        // A tick whose checks are still running while something else happens.
        counts.gatedTicks++;
        const waits = ts.all();
        for (const wait of waits) if (chance(0.5)) fulfil(world, wait);
        clock = Math.min(3e12, Math.max(clock, ...waits.map((wait) => wait.nextCheckAt).filter((at) => Number.isSafeInteger(at) && at < 3e12 && chance(0.7))));
        let release = () => {};
        world.gate = new Promise((resolve) => { release = resolve; });
        const ticks: Array<Promise<string>> = [];
        for (const side of ["ts", "py"] as const) {
          const entered = world.entered;
          let done = false;
          ticks.push((side === "ts" ? ts : py).tick().then(() => "ok", (error: Error) => error.message).finally(() => { done = true; }));
          while (!done && (world.entered === entered || (side === "py" && (inner().pumping || inner().queue.length)))) await new Promise((next) => setImmediate(next));
          // Every check of a tick begins in the same turn of the loop; the app's, after its first reply.
          for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
        }
        const waiting = world.gate;
        world.gate = null;
        const during = pick(["cancel", "remove", "busy", "stop", "cancelBot", "nothing"] as const);
        const chosen = indexed(), bot = chosen ? chosen.ts.botId : pick(BOTS);
        counts.interleaved++;
        if (during === "cancel" && chosen) await observe("during: cancel", await both((one, side) => one.cancel(chosen[side].id, chosen[side].botId)));
        else if (during === "remove") { await both((one) => one.removeForBot(bot)); await observe("during: removeForBot", ["", ""]); }
        else if (during === "busy") { world.bots.set(bot, true); await both((one) => one.noteBotBusy(bot)); await observe("during: noteBotBusy", ["", ""]); }
        else if (during === "cancelBot") await observe("during: cancelForBot", await both((one) => { if (one.cancelForBot) return one.cancelForBot(bot); for (const wait of one.all()) if (wait.botId === bot) void one.cancel(wait.id, bot); }));
        else if (during === "stop") { ts.stop(); py.stop(); }
        release();
        void waiting;
        const outcomes = await Promise.all(ticks);
        await idle();
        for (const one of [ts, py]) (one as unknown as { stopped: boolean }).stopped = false;
        await observe(`gated tick (${during})`, outcomes as [string, string]);
      } else if (roll < (crowded ? 60 : 26)) {
        const asked = input();
        counts.creates++;
        const results = await both((waits) => waits.create(structuredClone(asked)));
        if (results[0].includes('"created"')) counts.created++;
        if (results[0].includes('"refused"')) counts.refused++;
        await observe(`create ${JSON.stringify(asked)}`, results);
      } else if (roll < 46) {
        changeWorld(world);
        if (chance(0.5)) changeWorld(world);
        await observe("world", await both(() => null));
      } else if (roll < 66) {
        counts.ticks++;
        await observe("tick", await both((waits) => waits.tick()));
      } else if (roll < 76) {
        const waits = ts.all();
        const marks = waits.flatMap((wait) => [wait.expiresAt, wait.nextCheckAt]).filter((at) => Number.isSafeInteger(at));
        clock = marks.length && chance(0.45) ? pick(marks) + pick([-1, 0, 0, 1]) : clock + pick([0, 1, 4_999, 5_000, 60_000, 120_000, 900_000, 3_600_000, 3_600_001, 86_400_000, 700_000_000]);
        if (!Number.isSafeInteger(clock) || clock < 0 || clock > 3e12) clock = 1_700_000_000_000;
        await observe(`clock ${clock}`, await both(() => null));
      } else if (roll < 80) {
        const chosen = indexed(), wrong = chance(0.2), bogus = chance(0.1), other = pick(BOTS);
        const results = await both((waits, side) => waits.cancel(bogus || !chosen ? "none" : chosen[side].id, wrong || !chosen ? other : chosen[side].botId));
        await observe("cancel", results);
      } else if (roll < 82) {
        const bot = pick(BOTS);
        // The app's client answers at once from its copy and logs a failed save, where TypeScript's throws it to its
        // caller (bot-automations.ts), which logs it: the files, not the answers, are compared.
        await both((waits) => waits.removeForBot(bot));
        await observe(`removeForBot ${bot}`, ["", ""]);
      } else if (roll < 84) {
        const idleWaits = ts.all().filter((wait) => wait.condition.kind === "bot_idle");
        const watched = idleWaits.length && chance(0.7) ? pick(idleWaits) : null;
        const bot = watched?.condition.kind === "bot_idle" ? watched.condition.botId : pick(BOTS);
        if (watched && !failing && chance(0.5) && watched.expiresAt > clock && watched.expiresAt < 3e12) {
          // Expired while its chat is busy: ended and not posted when the bot is next seen busy.
          world.post.set(watched.threadId, "busy");
          clock = watched.expiresAt;
          await observe("expired in a busy chat", await both((one) => one.tick()));
          // And one still open for the same bot, so the note below has something to change.
          if (world.bots.has(bot)) world.bots.set(bot, false);
          const again = { botId: pick(BOTS), threadId: "t2", label: "again", condition: { kind: "bot_idle" as const, botId: bot, botName: "Scout" } };
          await observe("watch it again", await both((one) => one.create(structuredClone(again))));
        }
        if (chance(0.7) && world.bots.has(bot)) world.bots.set(bot, true);
        await both((waits) => waits.noteBotBusy(bot));
        await observe(`noteBotBusy ${bot}`, ["", ""]);
      } else if (roll < 86) {
        const bot = pick(BOTS);
        const results = await both((waits) => {
          if (waits.cancelForBot) return waits.cancelForBot(bot);
          for (const wait of waits.all()) if (wait.botId === bot) void waits.cancel(wait.id, bot);
        });
        await observe(`cancelForBot ${bot}`, results);
      } else if (roll < 88) {
        const total = ts.all().length;
        const chosen = chance(0.5) ? null : new Set([...Array(total).keys()].filter(() => chance(0.5)));
        const results = await both(async (waits, side) => {
          const only = chosen ? new Set([...chosen].map((at) => `wait:${waits.all()[at]!.id}`)) : undefined;
          const done = await switchAutomationsOff({ routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, waits: () => waits }, only);
          return side && done;
        });
        await observe("switchOff", results);
      } else if (roll < 93) {
        counts.restarts++;
        await restart(chance(0.6));
        await observe("restart", ["", ""]);
      } else if (roll < 96) {
        counts.childRestarts++;
        await open(dirs.py);
        for (const listener of listeners) listener();
        await idle();
        // A restarted app reads the file again; TypeScript has no such restart, so nothing unsaved may be lost by it.
        await observe("child restart", ["", ""]);
      } else {
        counts.damaged++;
        const held = new Map((["ts", "py"] as const).map((side) => [side, existsSync(files[side]) ? readFileSync(files[side]) : Buffer.from('{"version":1,"waits":[]}')]));
        const bytes = damage();
        writeFileSync(files.ts, bytes);
        // The same file for the app's side, with its own ids where TypeScript's stand.
        writeFileSync(files.py, Buffer.from(bytes.toString("latin1").replace(UUID, (id) => names.py.id(names.ts(id)) ?? id), "latin1"));
        await restart(false);
        await observe("damaged", ["", ""]);
        // A file neither can read stays as it is, whatever is asked; then, as often as not, it is repaired.
        let unreadable = false;
        try { ts.list("b1"); } catch { unreadable = true; }
        if (unreadable) {
          counts.unreadable++;
          const asked = input();
          await observe("create on a damaged file", await both((waits) => waits.create(structuredClone(asked))));
          await observe("list a damaged file", await both((waits) => waits.list(asked.botId)));
          await observe("cancel on a damaged file", await both((waits) => waits.cancel("none", asked.botId)));
          await observe("tick on a damaged file", await both((waits) => waits.tick()));
          if (chance(0.85)) {
            for (const side of ["ts", "py"] as const) writeFileSync(files[side], held.get(side)!);
            await restart(false);
            await observe("repaired", ["", ""]);
          }
        }
      }
    } finally {
      if (failing) for (const dir of Object.values(dirs)) chmodSync(dir, 0o700);
    }
  }
  await py.close();
  rmSync(root, { recursive: true, force: true });
}

console.error = () => {};
console.warn = () => {};
// A seed, or a comma-separated list of them.
const seeds = firstSeed.includes(",") ? firstSeed.split(",").map(Number) : [...Array(Number(sequences)).keys()].map((at) => Number(firstSeed) + at);
for (const number of seeds) {
  counts.sequences++;
  try {
    await sequence(number);
  } catch (error) {
    if ((error as Error).message !== "differs") differences.push({ sequence: number, error: (error as Error).stack });
    if (differences.length >= Number(process.env.OMB_WAITS_STOP ?? 5)) break;
  }
}
console.log(JSON.stringify({ counts, differences }));
child.stdin!.end();
process.exit(0);
