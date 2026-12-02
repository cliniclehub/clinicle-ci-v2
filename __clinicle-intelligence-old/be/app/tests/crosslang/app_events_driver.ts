// Slice 7f's parity driver: the TypeScript AppTriggerManager (the oracle) and the server's client of the Python owner
// (python-app/app-triggers-owner.ts, over the real endpoint, app_events_owner_stdio.py) run the same seeded operations
// over the same world, each on its own data folder and its own copy of the connected-apps service. After every step the
// file's bytes, the lists, the answers, every frame and every call (to the service, the routines and the bots) with the
// file as it found it must be the same. Random ids are compared by the order they first appear in.
//
//   node app_events_driver.ts <python> <first seed> <sequences> [steps]
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { BrokerError, type AppTriggerBroker, type BrokerEvent, type BrokerTriggerType } from "../../../ai/server/app-trigger-broker.ts";
import { AppTriggerManager, type AppTriggerManagerOptions, type AppTriggers } from "../../../ai/server/app-triggers.ts";
import { tieAutomationsToBots } from "../../../ai/server/bot-automations.ts";
import { switchAutomationsOff } from "../../../ai/server/move-freeze.ts";
import type * as Client from "../../../ai/server/python-app/app-triggers-owner.ts";
import type { WaitQuestion, WaitsLink } from "../../../ai/server/python-app/waits-owner.ts";

const [python, firstSeed = "1", sequences = "50", maxSteps = "40"] = process.argv.slice(2);
const child = spawn(python!, ["-m", "tests.crosslang.app_events_owner_stdio"], { cwd: join(import.meta.dirname, "..", ".."), stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
const say = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
const hear = async () => {
  const next = await lines.next();
  if (next.done) throw new Error("the Python owner stopped");
  return JSON.parse(next.value) as { t: string; path: string; ask: string; status: number; body: string };
};
const open = async (dir: string) => { say({ t: "open", dir }); await hear(); };
// A bug in the client (the parity test's own copy of python-app/app-triggers-owner.ts), or the client itself.
const { AppOwnedTriggers } = (await import(process.env.OMB_APP_EVENTS_CLIENT ?? "../../../ai/server/python-app/app-triggers-owner.ts")) as typeof Client;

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
const WORDS = ["order", "Invoice", "ship  it", "é\u{1F600}", "\ud800odd", "a\"b\\c", "line\nbreak", "__proto__", " ", "İ", "ǅ", "urgent"];
const TYPES: Record<string, Omit<BrokerTriggerType, "slug">> = {
  GMAIL_NEW_GMAIL_MESSAGE: { toolkit: "gmail", name: "New Gmail message", description: "", type: "poll", config: { properties: { query: {}, labelIds: { default: "INBOX" } } }, payload: {} },
  SLACK_MESSAGE: { toolkit: "slack", name: "New message", description: "", type: "webhook", config: { properties: { channel: {}, team: {} } }, payload: {} },
  LINEAR_ISSUE: { toolkit: "linear", name: "", description: "", config: {}, payload: {} },
  GITHUB_PUSH: { toolkit: "github", name: "Push", description: "", config: { properties: { repo: {} }, required: ["repo"] }, payload: {} },
};
const APPS: Record<string, string> = { GMAIL_NEW_GMAIL_MESSAGE: "gmail", SLACK_MESSAGE: "slack", LINEAR_ISSUE: "linear", GITHUB_PUSH: "github" };

type Mode = "ok" | "transient" | "refused" | "forbidden" | "plain";
interface World {
  bots: Map<string, "ready" | "busy" | "missing">;
  service: "available" | "self-hosted" | "unavailable" | "off";
  type: Mode; create: Mode; enable: Mode; remove: Mode; inventory: Mode; test: Mode;
  accounts: "ok" | "none" | "expired" | "two" | "throw";
  /** The routines' and the bots' own steps: ok, or a throw. */
  runs: "ok" | "throw-enqueue" | "throw-merge" | "throw-receipt" | "throw-pending" | "throw-bot";
  merge: "join" | "never";
  dropped: Record<string, { count: number; lastAt: number }> | null;
  unbound: "none" | "stray" | "null";
  /** While set, every call to the service waits for it; `entered` counts the calls that began waiting. */
  gate: Promise<void> | null;
  entered: number;
}

const newWorld = (): World => ({
  bots: new Map(BOTS.map((id) => [id, chance(0.3) ? "busy" : "ready"])), service: "available", type: "ok", create: "ok", enable: "ok", remove: "ok", inventory: "ok", test: "ok",
  accounts: "ok", runs: "ok", merge: "join", dropped: null, unbound: "none", gate: null, entered: 0,
});

let clock = 0;
const now = () => clock;

function changeWorld(world: World): void {
  const mode = () => pick<Mode>(["ok", "ok", "ok", "transient", "refused", "forbidden", "plain"]);
  switch (int(11)) {
    case 0: world.bots.set(pick(BOTS), pick(["ready", "busy", "missing", "ready"])); break;
    case 1: world.service = pick(["available", "available", "available", "self-hosted", "unavailable", "off"]); break;
    case 2: world[pick(["type", "create"] as const)] = mode(); break;
    case 3: world[pick(["enable", "remove", "test"] as const)] = mode(); break;
    case 4: world.inventory = pick<Mode>(["ok", "ok", "ok", "transient"]); break;
    case 5: world.accounts = pick(["ok", "ok", "ok", "none", "expired", "two", "throw"]); break;
    case 6: world.runs = pick(["ok", "ok", "ok", "throw-enqueue", "throw-merge", "throw-receipt", "throw-pending", "throw-bot"]); break;
    case 7: world.merge = pick(["join", "join", "never"]); break;
    case 8: world.dropped = chance(0.3) ? null : Object.fromEntries(["daily_limit", "queue_full", "expired"].filter(() => chance(0.6)).map((reason) => [reason, { count: int(9), lastAt: clock - int(200_000_000) }])); break;
    case 9: world.unbound = pick(["none", "stray", "null"]); break;
    default: Object.assign(world, { ...newWorld(), bots: new Map(BOTS.map((id) => [id, "ready" as const])), gate: world.gate, entered: world.entered });
  }
}

interface Run { id: string; trigger: string; events: string[]; prompt: string; open: boolean }
interface Instance { triggerId: string; slug: string; connectedAccountId: string; config: string; enabled: boolean }
/** One side's server: what its callbacks keep and saw. */
interface Side { runs: Run[]; instances: Instance[]; made: number; queue: BrokerEvent[]; calls: unknown[]; frames: unknown[] }
const newSide = (): Side => ({ runs: [], instances: [], made: 0, queue: [], calls: [], frames: [] });

function optionsFor(world: World, file: string, side: Side): AppTriggerManagerOptions {
  // What the file holds when something outside is called: a run is enqueued before the cursor is saved.
  const saved = () => {
    try {
      const held = JSON.parse(readFileSync(file, "utf8")) as { cursor: number; triggers: Array<Record<string, any>>; attempts: unknown[]; deleted: unknown[] };
      return [held.cursor, held.triggers.map((one) => [one.enabled, one.received, one.remote?.state, one.remote?.triggerId]), held.attempts.length, held.deleted.length];
    } catch { return null; }
  };
  const call = (...made: unknown[]) => { side.calls.push([...made, saved()]); };
  const fail = (mode: Mode) => {
    if (mode === "transient") throw new BrokerError("the service is busy", 503);
    if (mode === "refused") throw new BrokerError("Composio refused that config " + "x".repeat(320), 400);
    if (mode === "forbidden") throw new BrokerError("this account may not be watched", 403);
    if (mode === "plain") throw new Error("socket hang up");
  };
  const wait = async () => { if (world.gate) { const gate = world.gate; world.entered++; await gate; } };
  const remote = async <T>(mode: () => Mode, work: () => T): Promise<T> => {
    const chosen = mode();
    await wait();
    fail(chosen);
    return work();
  };
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: (slug) => { call("triggerType", slug); return remote(() => world.type, () => (TYPES[slug] ? { slug, ...TYPES[slug] } : null)); },
    create: (input) => {
      call("create", structuredClone(input));
      return remote(() => world.create, () => {
        const config = JSON.stringify(input.config);
        let one = side.instances.find((candidate) => candidate.slug === input.slug && candidate.connectedAccountId === input.connectedAccountId && candidate.config === config);
        if (!one) side.instances.push(one = { triggerId: `ti_${++side.made}`, slug: input.slug, connectedAccountId: input.connectedAccountId, config, enabled: true });
        return { triggerId: one.triggerId };
      });
    },
    setEnabled: (triggerId, enabled) => {
      call("setEnabled", triggerId, enabled);
      return remote(() => world.enable, () => { for (const one of side.instances) if (one.triggerId === triggerId) one.enabled = enabled; });
    },
    remove: (triggerId) => { call("remove", triggerId); return remote(() => world.remove, () => { side.instances = side.instances.filter((one) => one.triggerId !== triggerId); }); },
    inventory: () => {
      call("inventory");
      return remote(() => world.inventory, () => ({
        triggers: side.instances.map((one, at) => ({
          triggerId: one.triggerId, slug: one.slug, toolkit: APPS[one.slug]!, connectedAccountId: one.connectedAccountId, enabled: one.enabled,
          remote: at % 7 === 6 ? { state: "missing" as const } : at % 5 === 4 ? null : { state: one.enabled ? "enabled" as const : "disabled" as const },
          dropped: at % 3 === 2 ? {} : structuredClone(world.dropped ?? {}),
        })),
        unbound: world.unbound === "null" ? null : world.unbound === "stray" ? [{ triggerId: "stray", enabled: true }] : [],
        limits: { plan: "desktop" as const, eventsPerDay: 500 }, usage: { eventsToday: clock % 9 },
      }));
    },
    poll: async ({ after, poller }) => {
      call("poll", after, poller);
      const events = side.queue.filter((event) => event.seq > after).slice(0, 50);
      return { events: structuredClone(events), cursor: events.at(-1)?.seq ?? after };
    },
    testEvent: (triggerId, data) => { call("testEvent", triggerId, data); return remote(() => world.test, () => {}); },
  };
  const throwing = (which: World["runs"]) => { if (world.runs === which) throw new Error(`the ${which.slice(6)} step failed ${"y".repeat(clock % 400)}`); };
  return {
    file, now, broker,
    emit: (frame) => { side.frames.push(structuredClone(frame)); },
    log: () => {},
    service: () => (world.service === "available" ? { available: true } : { available: false, reason: world.service }),
    connectedApps: async () => {
      call("connectedApps");
      await wait();
      if (world.accounts === "throw") throw new Error("Composio is down");
      return Object.fromEntries(Object.values(APPS).map((app) => [app, {
        connected: world.accounts !== "none",
        accounts: world.accounts === "none" ? [] : [
          { id: `ca_${app}`, ...(app === "slack" ? {} : { alias: app === "gmail" ? "Sales" : "main" }), status: world.accounts === "expired" ? "EXPIRED" : "ACTIVE" },
          ...(world.accounts === "two" ? [{ id: `ca_${app}_2`, alias: "other", status: "active" }] : []),
        ],
      }]));
    },
    botState: (botId) => { call("botState", botId); throwing("throw-bot"); return world.bots.get(botId) ?? "missing"; },
    // The routines' steps take no time, as RoutineManager's.
    sleep: () => new Promise(() => {}),
    runs: {
      enqueue: (input) => {
        call("enqueue", { ...input, deliveryId: input.deliveryId });
        throwing("throw-enqueue");
        const run = { id: `run-${side.runs.length + 1}`, trigger: input.webhookId, events: [input.deliveryId], prompt: input.prompt, open: true };
        side.runs.push(run);
        return { id: run.id };
      },
      merge: (triggerId, eventId, sameConversation, merge) => {
        call("merge", triggerId, eventId, sameConversation);
        throwing("throw-merge");
        if (world.merge === "never") return null;
        const run = side.runs.findLast((one) => one.trigger === triggerId && one.open);
        if (!run) return null;
        const prompt = merge(run.prompt);
        side.calls.push(["merged", prompt]);
        if (prompt === null) return null;
        run.prompt = prompt;
        run.events.push(eventId);
        return { id: run.id };
      },
      receipt: (triggerId, eventId) => {
        call("receipt", triggerId, eventId);
        throwing("throw-receipt");
        return side.runs.find((run) => run.trigger === triggerId && run.events.includes(eventId)) ?? null;
      },
      pending: (triggerId) => { call("pending", triggerId); throwing("throw-pending"); return side.runs.filter((run) => run.trigger === triggerId && run.open).length; },
      cancelQueued: (triggerId, message) => { call("cancelQueued", triggerId, message); for (const run of side.runs) if (run.trigger === triggerId) run.open = false; },
    },
  };
}

const RANDOM = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|(?<=pollerId\\?": ?\\?")[A-Za-z0-9_-]{8,64}|(?<=\["poll",[0-9.e+]{1,24},")[A-Za-z0-9_-]{8,64}/g;
const namer = () => {
  const names = new Map<string, string>(), ids = new Map<string, string>();
  const name = (id: string) => {
    let known = names.get(id);
    if (known === undefined) { known = `#${ids.size}`; names.set(id, known); ids.set(known, id); }
    return known;
  };
  return Object.assign((text: string) => text.replace(RANDOM, name), { of: name, id: (named: string) => ids.get(named) });
};
/** A failed save's words name the temporary file TypeScript wrote; only the code is compared. */
const coded = (text: string) => text.replace(/(E[A-Z]{3,}): (?:permission denied|app-triggers\.json could not be saved)[^"\\]*(?:\\.[^"\\]*)*?(?=\\?")/g, "$1");

const counts = { sequences: 0, steps: 0, created: 0, started: 0, joined: 0, filtered: 0, duplicate: 0, skipped: 0, rejected: 0, poisoned: 0, threw: 0, problems: 0, updated: 0, removed: 0, restored: 0, reconciled: 0, ran: 0, polled: 0, during: 0, botRemoved: 0, switchedOff: 0, restarts: 0, damaged: 0, unreadable: 0, failedSaves: 0, errors: 0 };
const differences: unknown[] = [];

async function sequence(number: number): Promise<void> {
  seed = number;
  // Near the end of a UTC day, so the day's counts turn over.
  clock = Date.UTC(2026, 10, 27, 23, 0, 0) + int(3_600_000);
  const world = newWorld();
  const root = mkdtempSync(join(tmpdir(), "omb-app-events-parity-"));
  const dirs = { ts: join(root, "ts"), py: join(root, "py") };
  mkdirSync(dirs.ts); mkdirSync(dirs.py);
  const files = { ts: join(dirs.ts, "app-triggers.json"), py: join(dirs.py, "app-triggers.json") };
  const side = { ts: newSide(), py: newSide() };
  const names = { ts: namer(), py: namer() };
  const tsOptions = optionsFor(world, files.ts, side.ts), pyOptions = optionsFor(world, files.py, side.py);
  let asked = Promise.resolve<unknown>(undefined);
  let listeners: Array<() => void> = [];
  const link: WaitsLink = {
    ready: () => true,
    onReady: (listener) => { listeners.push(listener); },
    send: (op, body, question: WaitQuestion) => {
      const run = async () => {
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
      };
      return (asked = asked.then(run, run));
    },
  };
  await open(dirs.py);
  let ts: AppTriggers = new AppTriggerManager(tsOptions);
  let py = new AppOwnedTriggers({ ...pyOptions, link });
  const inner = () => py as unknown as { lane: Promise<unknown>; fresh: boolean; waiting: unknown[]; switching: number };
  const turn = () => new Promise((done) => setImmediate(done));
  const idle = async () => {
    const until = Date.now() + 20_000;
    for (let quiet = 0; quiet < 4;) {
      const lane = inner().lane;
      await lane;
      await turn();
      quiet = lane === inner().lane && inner().fresh ? quiet + 1 : 0;
      if (Date.now() > until) throw new Error("the app's client never settled");
    }
  };
  await idle();
  const history: string[] = [];

  type Work = (triggers: AppTriggers, at: "ts" | "py") => unknown;
  const answered = (at: "ts" | "py", work: Work) => (async () => work(at === "ts" ? ts : py, at))().then(
    (value) => JSON.stringify({ ok: value ?? null }),
    (error: Error & { status?: number }) => { counts.errors += at === "ts" ? 1 : 0; return JSON.stringify({ threw: error.message, status: error.status ?? null }); },
  );
  /** The same operation on both sides: each answer, or how it failed. */
  const both = async (work: Work) => {
    const results: string[] = [];
    for (const at of ["ts", "py"] as const) {
      results.push(await answered(at, work));
      await idle();
    }
    return results as [string, string];
  };

  const observe = async (label: string, results: [string, string]) => {
    const shown = (at: "ts" | "py") => {
      const triggers = at === "ts" ? ts : py;
      const named = (value: unknown) => names[at](coded(JSON.stringify(value) ?? "null"));
      return {
        result: names[at](coded(results[at === "ts" ? 0 : 1])),
        file: existsSync(files[at]) ? names[at](coded(readFileSync(files[at]).toString("latin1"))) : null,
        calls: named(side[at].calls),
        frames: named(side[at].frames),
        list: named(triggers.list()),
        attempts: named(triggers.attempts()),
        runs: named(side[at].runs),
        service: named(triggers.service()),
      };
    };
    const a = shown("ts"), b = shown("py");
    for (const frame of side.ts.frames as Array<{ kind: string; attempt?: { outcome: string; reason?: string }; trigger?: { problem?: unknown } }>) {
      if (frame.trigger?.problem) counts.problems++;
      if (!frame.attempt) continue;
      (counts as Record<string, number>)[frame.attempt.outcome]!++;
      if (frame.attempt.reason?.startsWith("Could not be handled")) counts.poisoned++;
    }
    for (const at of ["ts", "py"] as const) { side[at].calls.length = 0; side[at].frames.length = 0; }
    history.push(label);
    for (const key of Object.keys(a) as Array<keyof typeof a>) {
      if (a[key] !== b[key]) {
        const left = String(a[key]), right = String(b[key]);
        let from = 0;
        while (left[from] === right[from]) from++;
        differences.push({ sequence: number, step: history.length, history: history.slice(-6), key, ts: left.slice(Math.max(0, from - 200), from + 300), py: right.slice(Math.max(0, from - 200), from + 300) });
        throw new Error("differs");
      }
    }
  };

  const indexed = () => { const list = ts.list(); if (!list.length) return null; const at = int(list.length); return { ts: list[at]!, py: py.list()[at]! }; };
  const filter = () => Object.fromEntries(["from", "subject", "label", "text"].filter(() => chance(0.3)).map((key) => [key, chance(0.1) ? " " : chance(0.05) ? "w".repeat(201) : pick([...WORDS, " Acme ", "ORDER"])]));
  const config = (): Record<string, unknown> => ({
    ...(chance(0.3) ? { query: pick(["", " newer_than:1d ", "x"]) } : {}), ...(chance(0.2) ? { channel: pick(WORDS) } : {}),
    ...(chance(0.2) ? { repo: "r" } : {}), ...(chance(0.05) ? { nested: { a: [1, null, true, { "2": 1.5, "1": -0 }] } } : {}), ...(chance(0.04) ? { odd: 1 } : {}),
  });
  const input = () => {
    const event = pick(["GMAIL_NEW_GMAIL_MESSAGE", "GMAIL_NEW_GMAIL_MESSAGE", "SLACK_MESSAGE", "SLACK_MESSAGE", "LINEAR_ISSUE", "GITHUB_PUSH", ...(chance(0.2) ? ["NOPE"] : [])]);
    return {
      botId: chance(0.04) ? "b9" : pick(BOTS), name: chance(0.03) ? " " : `${pick(WORDS)} ${int(20)}`, prompt: chance(0.2) ? "" : chance(0.02) ? "p".repeat(20_001) : `do ${pick(WORDS)} `,
      app: chance(0.04) ? "gmail" : APPS[event] ?? "gmail", event,
      ...(chance(0.15) ? { account: pick(["Sales", "sales", "other", "ca_slack", "none"]) } : {}),
      ...(chance(0.4) ? { filter: filter() } : {}), ...(chance(0.4) ? { config: { ...config(), ...(event === "GITHUB_PUSH" ? { repo: "r" } : {}) } } : {}),
      ...(chance(0.2) ? { runOn: pick(["maus", "cloud"] as const) } : {}), ...(chance(0.15) ? { enabled: false } : {}),
      ...(chance(0.3) ? { sourceThreadId: "thread-1" } : {}), ...(chance(0.25) ? { sameConversation: chance(0.8) } : {}),
    };
  };
  const patch = () => {
    if (chance(0.35)) return { enabled: chance(0.5) };
    return {
      ...(chance(0.3) ? { name: chance(0.1) ? " " : "renamed " + pick(WORDS) } : {}), ...(chance(0.3) ? { prompt: pick(WORDS) } : {}), ...(chance(0.2) ? { runOn: "cloud" as const } : {}),
      ...(chance(0.35) ? { filter: chance(0.4) ? null : filter() } : {}), ...(chance(0.25) ? { config: config() } : {}), ...(chance(0.08) ? { restoreConfig: config() } : {}),
      ...(chance(0.25) ? { enabled: chance(0.5) } : {}), ...(chance(0.25) ? { sameConversation: chance(0.5) } : {}),
    };
  };

  let seq = 0;
  const event = (): BrokerEvent => {
    const triggers = ts.list();
    const one = triggers.length && chance(0.9) ? pick(triggers) : null;
    const kind = pick(["message", "message", "message", "message", "message", "test", "trigger_disabled", "account_expired"] as const);
    const data: Record<string, unknown> = chance(0.05) ? {} : {
      ...(chance(0.7) ? { sender: pick(["Ada <ada@acme.com>", "bo@else.org", " ", ...WORDS]) } : {}), ...(chance(0.15) ? { from: pick<unknown>([7, ["x", "Acme"], { name: "Acme" }]) } : {}),
      ...(chance(0.6) ? { subject: pick([...WORDS, "Order #1", "s".repeat(220), "x".repeat(154) + "\u{1F600}\u{1F600}"]) } : {}),
      ...(chance(0.3) ? { label_ids: ["INBOX", pick(WORDS)] } : {}), ...(chance(0.3) ? { message_text: `${pick(WORDS)}   \n ${pick(WORDS)}` } : {}),
      ...(chance(0.03) ? { big: "w \n ".repeat(13_000) } : {}),
      ...(kind === "account_expired" ? { connected_account_id: pick<unknown>(["ca_gmail", "ca_slack", "ca_linear", "ca_x", 7, undefined]) } : {}),
    };
    // Now and then redelivered, or an id the preview of which is cut inside a character.
    const id = chance(0.2) ? pick(["msg_1", "msg_2", "m".repeat(199) + "\u{1F600}x", "ü"]) : `msg_${++seq}`;
    return {
      seq: ++seq, id, kind, triggerId: kind === "account_expired" && chance(0.8) ? null : one ? one.remote.triggerId ?? null : chance(0.5) ? null : "ti_unknown",
      receivedAt: chance(0.02) ? 1e20 : clock - int(5_000), event: chance(0.03) ? {} : { data },
    };
  };
  const batch = () => {
    const events = Array.from({ length: chance(0.15) ? 8 + int(14) : 1 + int(4) }, event);
    return { events, cursor: chance(0.1) ? events.at(-1)!.seq + int(5) : events.at(-1)!.seq };
  };
  const deliver = (sent: { events: BrokerEvent[]; cursor: number }): Work => async (triggers) => {
    await (triggers as AppTriggerManager).receive(structuredClone(sent.events), sent.cursor);
    return null;
  };

  const restart = async (sweep: boolean) => {
    await py.close();
    listeners = [];
    const owners = ts.list().map((one) => one.botId);
    if (sweep && owners.length && chance(0.4)) world.bots.set(pick(owners), "missing");
    await open(dirs.py);
    ts = new AppTriggerManager(tsOptions);
    py = new AppOwnedTriggers({ ...pyOptions, link });
    if (sweep) {
      // bot-automations.ts at a start: TypeScript removes at once, the app's client once loaded.
      const tied = (apps: AppTriggers) => tieAutomationsToBots(
        { bots: [{ id: "any" }], bot: (id) => (world.bots.get(id) === "missing" ? null : {}), onChange: () => {} },
        { routines: { removeForBot: () => {}, listRoutines: () => [], listRuns: () => [] }, webhooks: { removeForBot: () => {}, list: () => [] }, apps });
      tied(ts); await settled(); await idle();
      tied(py); await settled();
    }
    await idle();
  };
  /** Lets work that nothing awaits (a deleted bot's removals) run to its end on both sides. */
  const settled = async () => { for (let at = 0; at < 60; at++) { await turn(); await idle(); } };

  const damage = (): Buffer => {
    const text = existsSync(files.ts) ? readFileSync(files.ts, "utf8") : '{"version":1,"pollerId":"poller-000","cursor":3,"triggers":[]}';
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { return Buffer.from(text.slice(0, int(text.length + 1))); }
    if (chance(0.08)) { delete parsed.attempts; delete parsed.deleted; return Buffer.from(JSON.stringify(parsed)); }
    if (chance(0.12) && parsed.triggers?.length) { parsed.triggers.push(structuredClone(pick<any>(parsed.triggers))); return Buffer.from(JSON.stringify(parsed, null, 2)); }
    const list = pick(["triggers", "triggers", "triggers", "attempts", "deleted"]);
    const rows = parsed?.[list];
    const one: any = Array.isArray(rows) && rows.length ? rows[int(rows.length)] : null;
    const target: any = one && list === "deleted" && chance(0.5) ? one.trigger : one;
    const odd = () => pick<unknown>([null, true, 0, -0, 1e300, -5, 2.5, 9e15, 2 ** 53, "", "7", [], {}, "x", "gmail", "reconnect"]);
    if (target) {
      const field = pick([...Object.keys(target), "extra", "filter", "problem", "skipped", "drops", "sameConversation", "accountLabel", "sourceThreadId", "lastRunId", "config"]);
      switch (int(8)) {
        case 0: delete target[field]; break;
        case 1: target[field] = odd(); break;
        case 2: target.filter = pick<unknown>([{ text: "  urgent  ", from: "a" }, { to: "x" }, { from: "f".repeat(201) }, { from: ` ${"\u{1F600}".repeat(200)} ` }, { subject: 7 }, [], null, {}]); break;
        case 3: target.problem = pick<unknown>([{ kind: "reconnect", at: 5, extra: 1 }, { kind: "error", text: "t", at: 5 }, { kind: "error", at: 5 }, { kind: "other", at: 1 }, null]); break;
        case 4: rows[rows.indexOf(one)] = { zz: 1, ...Object.fromEntries(Object.entries(one).reverse()) }; break;
        case 5: target.skipped = pick<unknown>([{ day: new Date(clock).toISOString().slice(0, 10), dailyLimit: 1, queueFull: 0, expired: 0, tooMany: 4 }, { day: "x" }, 7]);
          target.drops = pick<unknown>([{ day: new Date(clock).toISOString().slice(0, 10), base: { expired: 1 }, last: { "2": 2, "1": 1 } }, { day: "2020-01-01", base: {}, last: { daily_limit: 2 } }, { day: 1 }]); break;
        case 6: target.remote = pick<unknown>([{ state: "active", triggerId: "ti_1", extra: true }, { state: "pending" }, { state: "gone" }, { triggerId: 7, state: "active" }]); break;
        default: target.sameConversation = odd(); target.config = pick<unknown>([{ __proto__x: 1, "10": 1, "2": 2, deep: { a: { b: [] } } }, { a: 1e300 }, [], "c"]);
      }
    } else if (parsed && typeof parsed === "object") parsed[list] = pick<unknown>([undefined, {}, [null]]);
    if (chance(0.06)) parsed.version = pick<unknown>([2, "1", true, 1.0, null]);
    if (chance(0.06)) parsed.cursor = pick<unknown>([-1, 1.5, "3", 9e15, 2 ** 53, null]);
    if (chance(0.06)) parsed.pollerId = pick<unknown>(["short", "x".repeat(65), "has space ok", "poller_-9\n", "poller-ok_1", 7]);
    let out = JSON.stringify(parsed, null, chance(0.5) ? 2 : 0) ?? "";
    if (chance(0.04)) out = out.replace(/"received": ?(\d+)/, '"received": 1e400');
    if (chance(0.04)) out = `\ufeff${out}`;
    if (chance(0.04)) out = out.replace(/"a": ?1e\+300/, '"a": 1e999');
    if (chance(0.05)) out = out.replace(/"name": ?"/, '"name": "k","name": "');
    const bytes = Buffer.from(out);
    if (chance(0.03) && bytes.length) bytes[int(bytes.length)] = 0xff;
    return bytes;
  };

  const create = async () => {
    const asked = input();
    const results = await both((triggers) => triggers.create(structuredClone(asked)));
    if (results[0].includes('"ok"')) counts.created++;
    await observe(`create ${JSON.stringify(asked).slice(0, 300)}`, results);
  };

  const steps = 10 + int(Number(maxSteps) - 9);
  for (let step = 0; step < steps; step++) {
    counts.steps++;
    const roll = step < 3 ? 0 : int(100);
    // Not while the driver writes a file itself, nor while several operations run at once.
    const failing = chance(0.035) && roll < 70;
    if (failing) { for (const dir of Object.values(dirs)) chmodSync(dir, 0o500); counts.failedSaves++; }
    try {
      if (roll < 12) await create();
      else if (roll < 34) {
        const sent = batch();
        const results = await both(deliver(sent));
        if (results[0].includes('"threw"')) counts.threw++;
        await observe(`receive ${JSON.stringify(sent).slice(0, 400)}`, results);
        // A batch that threw comes back until its event is given up on.
        for (let again = 0; results[0].includes('"threw"') && chance(0.75) && again < 6; again++) await observe("redelivery", await both(deliver(sent)));
      } else if (roll < 37) {
        const sent = batch();
        side.ts.queue.push(...sent.events); side.py.queue.push(...structuredClone(sent.events));
        counts.polled++;
        await observe("poll", await both((triggers) => triggers.pollOnce(undefined, 0)));
      } else if (roll < 45) {
        const chosen = indexed(), change = patch();
        const results = await both((triggers, at) => triggers.update(chosen ? chosen[at].id : "none", structuredClone(change)));
        if (results[0].includes('"updatedAt"')) counts.updated++;
        await observe(`update ${JSON.stringify(change).slice(0, 300)}`, results);
      } else if (roll < 49) {
        const chosen = indexed();
        const results = await both((triggers, at) => triggers.remove(chosen ? chosen[at].id : "none"));
        if (results[0] === '{"ok":true}') { counts.removed++; kept.push({ ts: chosen!.ts.id, py: chosen!.py.id }); }
        await observe("remove", results);
      } else if (roll < 53) {
        const chosen = kept.length && chance(0.95) ? pick(kept) : null;
        const results = await both((triggers, at) => triggers.restore(chosen ? chosen[at] : "none"));
        if (results[0].includes('"updatedAt"')) counts.restored++;
        await observe("restore", results);
      } else if (roll < 56) {
        const chosen = indexed();
        counts.ran++;
        const results = await both((triggers, at) => triggers.runNow(chosen ? chosen[at].id : "none"));
        await observe("run now", results);
      } else if (roll < 63) {
        counts.reconciled++;
        await observe("reconcile", await both((triggers) => triggers.reconcile()));
      } else if (roll < 66) {
        const chosen = indexed();
        const record = chosen && chance(0.6)
          ? { ...chosen.ts, name: `adopted ${int(9)}`, prompt: pick(WORDS), ...(chance(0.3) ? { filter: { text: "urgent" } } : {}), ...(chance(0.3) ? { config: { query: "q", channel: "c" } } : {}) }
          : { id: `adopted-${int(4)}`, botId: pick(BOTS), name: "theirs", prompt: "p", runOn: "maus" as const, enabled: true, app: "slack", appName: "Slack", event: "SLACK_MESSAGE", eventName: "n", delivery: "instant" as const, accountId: "ca_slack", config: {}, remote: { state: "active" as const }, received: 0, filtered: 0, createdAt: 5, updatedAt: 5 };
        await observe(`adopt ${JSON.stringify(record).slice(0, 200)}`, await both((triggers, at) => triggers.adopt({ ...structuredClone(record), id: chosen && record.id === chosen.ts.id ? chosen[at].id : record.id })));
      } else if (roll < 68) {
        const bot = pick(BOTS);
        counts.botRemoved++;
        // bot-automations.ts: nothing waits for it, and the files and calls are compared once it ends.
        for (const at of ["ts", "py"] as const) {
          let gone = (_change: { type: string; botId?: string }) => {};
          tieAutomationsToBots({ bots: [], bot: () => ({}), onChange: (listener) => { gone = listener; } },
            { routines: { removeForBot: () => {}, listRoutines: () => [], listRuns: () => [] }, webhooks: { removeForBot: () => {}, list: () => [] }, apps: at === "ts" ? ts : py });
          gone({ type: "bot.deleted", botId: bot });
          await settled();
        }
        await observe(`remove bot ${bot}`, ["", ""]);
      } else if (roll < 70) {
        const total = ts.list().length;
        const chosen = chance(0.5) ? null : new Set([...Array(total).keys()].filter(() => chance(0.5)));
        const results = await both((triggers) => switchAutomationsOff(
          { routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => triggers, waits: () => null },
          chosen ? new Set([...chosen].map((at) => `app-event:${triggers.list()[at]!.id}`)) : undefined));
        counts.switchedOff += (JSON.parse(results[0]) as { ok?: unknown[] }).ok?.length ?? 0;
        await observe("switch off", results);
      } else if (roll < 82) {
        // A call to the service is under way while batches (and a run now) arrive.
        const chosen = indexed(), asked = input(), change = chance(0.5) ? { enabled: chance(0.5) } : { ...patch(), ...(chance(0.7) ? { config: config() } : {}) };
        const during = pick(["update", "update", "reconcile", "reconcile", "reconcile", "create", "restore", "remove"] as const);
        const back = kept.length ? pick(kept) : null;
        const work: Work = (triggers, at) => during === "update" ? triggers.update(chosen ? chosen[at].id : "none", structuredClone(change))
          : during === "reconcile" ? triggers.reconcile() : during === "create" ? triggers.create(structuredClone(asked))
          : during === "restore" ? triggers.restore(back ? back[at] : "none") : triggers.remove(chosen ? chosen[at].id : "none");
        const sent = [batch(), batch()];
        // A reconciliation with a lost copy to make again.
        if (during === "reconcile" && chosen && chance(0.7)) for (const at of ["ts", "py"] as const) side[at].instances = side[at].instances.filter((one) => one.triggerId !== chosen.ts.remote.triggerId);
        const releaseAt = int(5);
        const outcomes = { ts: [] as string[], py: [] as string[] };
        for (const at of ["ts", "py"] as const) {
          let release = () => {};
          const arm = () => { world.gate = new Promise((resolve) => { release = resolve; }); };
          arm();
          let done = false;
          let entered = world.entered;
          const running = answered(at, work).finally(() => { done = true; });
          // Walk the operation through its calls to the service, delivering a batch while it waits at one of them.
          for (let calls = 0; !done; calls++) {
            // Bounded by time, not by turns: how many turns the app's reply takes grows with the machine's load.
            for (const until = Date.now() + 60_000; !done && world.entered === entered;) { if (Date.now() > until) throw new Error("the operation never reached the service"); await turn(); }
            if (done) break;
            if (calls === releaseAt || calls === releaseAt + 2) {
              counts.during++;
              if (at === "py") await inner().lane;
              outcomes[at].push(await answered(at, deliver(sent[calls === releaseAt ? 0 : 1]!)));
              if (at === "py") await inner().lane;
            }
            entered = world.entered;
            const open = release;
            arm();
            open();
          }
          world.gate = null;
          release();
          outcomes[at].push(await running);
          await idle();
        }
        await observe(`during ${during} (${releaseAt}) ${JSON.stringify(sent).slice(0, 300)}`, [JSON.stringify(outcomes.ts), JSON.stringify(outcomes.py)]);
      } else if (roll < 85) {
        changeWorld(world);
        if (chance(0.5)) changeWorld(world);
        await observe("world", await both(() => null));
      } else if (roll < 88) {
        // A refused copy, events counted since, a removal and a restore the service refuses again.
        const chosen = indexed();
        if (!chosen) continue;
        Object.assign(world, { service: "available", accounts: "ok", create: "ok", remove: "ok", runs: "ok", enable: "refused" });
        await observe("refused copy", await both((triggers, at) => triggers.update(chosen[at].id, { enabled: true })));
        const remote = ts.list().find((one) => one.id === chosen.ts.id)?.remote.triggerId ?? null;
        const sent = { events: [{ ...event(), kind: "message" as const, triggerId: remote }], cursor: seq };
        await observe("event after it", await both(deliver(sent)));
        await observe("removed", await both((triggers, at) => triggers.remove(chosen[at].id)));
        const results = await both((triggers, at) => triggers.restore(chosen[at].id));
        if (results[0].includes('"updatedAt"')) counts.restored++;
        await observe("restored refused", results);
        world.enable = "ok";
      } else if (roll < 91) {
        clock += pick([0, 1, 3_599_999, 3_600_000, 86_399_999, 86_400_000, 604_799_999, 604_800_000, 604_800_001]);
        if (chance(0.5)) for (const at of ["ts", "py"] as const) for (const run of side[at].runs) run.open = false;
        await observe(`clock ${clock}`, await both(() => null));
      } else if (roll < 96) {
        counts.restarts++;
        await restart(chance(0.5));
        await observe("restart", ["", ""]);
      } else {
        counts.damaged++;
        const bytes = damage();
        writeFileSync(files.ts, bytes);
        // The same file for the app's side, with its own ids where TypeScript's stand.
        const mine = (id: string) => { const known = names.py.id(names.ts.of(id)); if (known === undefined) names.py.of(id); return known ?? id; };
        writeFileSync(files.py, Buffer.from(bytes.toString("latin1").replace(RANDOM, mine), "latin1"));
        await restart(false);
        if ((py as unknown as { unreadable: boolean }).unreadable) counts.unreadable++;
        if (process.env.OMB_APP_EVENTS_DEBUG) console.log(JSON.stringify({ number, step, ts: readFileSync(files.ts, "latin1"), py: readFileSync(files.py, "latin1") }));
        await observe("damaged", ["", ""]);
        // Records changed straight after, values the file's reader let go among them.
        for (let at = 0; at < Math.min(3, ts.list().length) && chance(0.6); at++) {
          const chosen = indexed()!;
          for (const change of [{ sameConversation: false }, { filter: { text: "urgent" }, sameConversation: true }]) {
            await observe(`repair ${JSON.stringify(change)}`, await both((triggers, side) => triggers.update(chosen[side].id, structuredClone(change))));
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

const kept: Array<{ ts: string; py: string }> = [];
console.error = () => {};
console.warn = () => {};
// A seed, or a comma-separated list of them.
const seeds = firstSeed.includes(",") ? firstSeed.split(",").map(Number) : [...Array(Number(sequences)).keys()].map((at) => Number(firstSeed) + at);
for (const number of seeds) {
  counts.sequences++;
  kept.length = 0;
  try {
    await sequence(number);
  } catch (error) {
    if ((error as Error).message !== "differs") differences.push({ sequence: number, error: (error as Error).stack });
    if (differences.length >= Number(process.env.OMB_APP_EVENTS_STOP ?? 5)) break;
    // A sequence cut short may leave the app mid-operation: the next opens a new one.
    if ((error as Error).message !== "differs") break;
  }
}
console.log(JSON.stringify({ counts, differences }));
child.stdin!.end();
process.exit(0);
