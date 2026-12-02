// Slice 7f's client of the Python owner (app-triggers-owner.ts) over a scripted app: what is refused while the app is
// down and what waits for it, what reaches the app (no token, no event data, no held value), what it may ask and when,
// the cursor the server acks with, and the callers (the routes, the poll, bot deletion, moves). Parity with the
// TypeScript manager over the real Python owner is be/app/tests/crosslang/test_app_events_parity.py.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import type { AppTriggerBroker, BrokerEvent } from "../app-trigger-broker.ts";
import { createAppTriggerHost } from "../app-trigger-host.ts";
import { AppTriggerManager, type AppTriggerManagerOptions, type StoredTrigger } from "../app-triggers.ts";
import { tieAutomationsToBots } from "../bot-automations.ts";
import { MOVE_AUTOMATIONS_UNAVAILABLE, switchAutomationsOff } from "../move-freeze.ts";
import {
  APP_CONFIG_DEPTH_MAX, APP_TRIGGER_HOLDS_SECRET, APP_TRIGGER_TOO_DEEP, AppOwnedTriggers, createAppTriggers,
} from "./app-triggers-owner.ts";
import { activeGroups, AUTOMATION_APP_EVENTS_GROUP, appEventsOwnerOf, PYTHON_ROUTE_GROUPS } from "./groups.ts";
import { HOST_HEADER, signHostRequest, startPythonHost, type InflightRequest, type PythonHost } from "./host.ts";
import { createPythonApp } from "./index.ts";
import type { WaitQuestion, WaitsLink } from "./waits-owner.ts";

const NOW = 1_700_000_000_000;
const UNAVAILABLE = { status: 503, message: "The Python app is not running." };
const HELD = "held-value-7f-123456";
const WEBHOOK_SECRET = `whsec_${"s".repeat(43)}`;
const TOKEN = "t".repeat(64);

let dir: string;
let release: () => void;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-app-events-owner-"));
  release = addHeldSecretScrubber((text) => text.replaceAll(HELD, "[held]"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const trigger = (id: string, over: Partial<StoredTrigger> = {}): StoredTrigger => ({
  id, name: `name ${id}`, prompt: `do ${id}`, botId: "b1", runOn: "maus", enabled: true, app: "slack", appName: "Slack", event: "SLACK_MESSAGE",
  eventName: "New message", delivery: "instant", accountId: "ca_1", config: {}, remote: { triggerId: `ti_${id}`, state: "active" },
  received: 0, filtered: 0, createdAt: NOW, updatedAt: NOW, ...over,
});

type Script = (body: any, question: WaitQuestion) => object | Promise<object>;

/** An app that answers each operation from `script`, else with its records unchanged. */
function app(triggers: StoredTrigger[] = []) {
  const state = { up: true, triggers, cursor: 3, unreadable: false, sent: [] as string[], bodies: [] as any[], script: new Map<string, Script>() };
  let listeners: Array<() => void> = [];
  const reply = (extra: object = {}) => ({
    pollerId: "poller-1", cursor: state.cursor, unreadable: state.unreadable, triggers: structuredClone(state.triggers), deleted: [], frames: [], ...extra,
  });
  const link: WaitsLink = {
    ready: () => state.up,
    onReady: (listener) => { listeners.push(listener); },
    send: async (op, body, question) => {
      state.sent.push(op);
      state.bodies.push(structuredClone(body));
      await new Promise((done) => setImmediate(done));
      if (!state.up) throw new Error("gone");
      const scripted = state.script.get(op);
      return scripted ? await scripted(body, question) : reply(op === "load" ? { attempts: [] } : {});
    },
  };
  return { state, link, reply, down: () => { state.up = false; }, up: () => { state.up = true; for (const listener of listeners) listener(); } };
}

function callbacks(over: Partial<AppTriggerManagerOptions> = {}) {
  const calls: unknown[][] = [];
  const note = <T>(value: T, ...call: unknown[]) => { calls.push(call); return value; };
  const broker: AppTriggerBroker = {
    triggerTypes: async () => ({}),
    triggerType: async (slug) => note({ slug, toolkit: "slack", name: "New message", description: "", config: {}, payload: {} }, "triggerType"),
    create: async (input) => note({ triggerId: "ti_new" }, "create", input),
    setEnabled: async (id, enabled) => note(undefined, "setEnabled", id, enabled),
    remove: async (id) => note(undefined, "remove", id),
    inventory: async () => note({ triggers: [], unbound: [{ triggerId: "stray", enabled: true }], limits: { plan: "desktop" as const, eventsPerDay: 5 }, usage: { eventsToday: 0 } }, "inventory"),
    poll: async (input) => note({ events: [], cursor: input.after }, "poll", input.after, input.poller),
    testEvent: async () => note(undefined, "testEvent"),
  };
  const options: AppTriggerManagerOptions = {
    file: join(dir, "app-triggers.json"),
    now: () => NOW + 10_000,
    broker,
    service: () => ({ available: true }),
    connectedApps: async () => ({ slack: { connected: true, accounts: [{ id: "ca_1", alias: "team", status: "ACTIVE" }] } }),
    botState: (botId) => note("ready" as const, "botState", botId),
    emit: (frame) => { calls.push(["emit", frame]); },
    log: () => {},
    sleep: (_ms, signal) => new Promise((done) => { if (signal.aborted) done(); signal.addEventListener("abort", () => done(), { once: true }); }),
    runs: {
      enqueue: (input) => note({ id: "run-1" }, "enqueue", input),
      merge: (...args) => note(null, "merge", args[0], args[1]),
      receipt: (...args) => note(null, "receipt", ...args),
      pending: (id) => note(0, "pending", id),
      cancelQueued: (id, message) => note(undefined, "cancelQueued", id, message),
    },
    ...over,
  };
  return { calls, options };
}

const clients: AppOwnedTriggers[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) await client.close();
  release();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const idle = () => new Promise((done) => setTimeout(done, 40));

async function started(triggers: StoredTrigger[] = [], over: Partial<AppTriggerManagerOptions> = {}) {
  const fake = app(triggers);
  const { calls, options } = callbacks(over);
  const client = new AppOwnedTriggers({ ...options, link: fake.link });
  clients.push(client);
  await vi.waitFor(() => expect(fake.state.sent).toEqual(["load"]));
  await idle();
  return { ...fake, client, calls, options };
}

const event = (over: Partial<BrokerEvent> = {}, data: Record<string, unknown> = { sender: "ada", subject: "Order", body: "PATIENT-DATA" }): BrokerEvent => ({
  seq: 7, id: "msg_1", kind: "message", triggerId: "ti_a", receivedAt: NOW, event: { data, metadata: { header: "META" } }, ...over,
});

describe("who owns the app events", () => {
  it("is the app only while its group is on, which forwards no route", () => {
    expect(appEventsOwnerOf(activeGroups([]).groups)).toBe("here");
    expect(appEventsOwnerOf(activeGroups(["automation-read", "automation-waits", "automation-webhooks"]).groups)).toBe("here");
    expect(appEventsOwnerOf(activeGroups([AUTOMATION_APP_EVENTS_GROUP]).groups)).toBe("app");
    const group = PYTHON_ROUTE_GROUPS.find((candidate) => candidate.name === AUTOMATION_APP_EVENTS_GROUP)!;
    for (const path of ["/api/app-triggers", "/api/app-triggers/x", "/api/app-triggers/sync", "/internal/auto-app/load"]) {
      for (const method of ["GET", "POST", "PATCH", "DELETE"]) expect(group.matches(method, path)).toBe(false);
    }
  });

  it("stays this server's manager with the app off, or on without the group, and with no app at all", async () => {
    for (const env of [{}, { OMB_PYTHON_ROUTES: AUTOMATION_APP_EVENTS_GROUP }]) {
      const python = createPythonApp({ dataDir: dir, env, log: () => {} });
      expect([python.appEventsOwner, python.appEventsLink]).toEqual(["here", null]);
      expect(createAppTriggers(python, callbacks().options)).toBeInstanceOf(AppTriggerManager);
      expect(createAppTriggers(python, callbacks().options)).not.toBeInstanceOf(AppOwnedTriggers);
      await python.close();
    }
    expect(createAppTriggers(undefined, callbacks().options)).not.toBeInstanceOf(AppOwnedTriggers);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("while the app is down", () => {
  it("refuses the routes and every change with 503, polls nothing and calls the service for nothing", async () => {
    const { client, down, state, calls } = await started([trigger("a")]);
    down();
    expect(() => client.snapshot()).toThrow(UNAVAILABLE.message);
    await expect(client.create({ botId: "b1", name: "n", prompt: "", app: "slack", event: "SLACK_MESSAGE" })).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.update("a", { enabled: false })).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.remove("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.restore("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.runNow("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.reconcile()).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.receive([event()], 7)).rejects.toMatchObject(UNAVAILABLE);
    client.start();
    await idle();
    await client.stop();
    expect([state.sent, calls]).toEqual([["load"], []]);
    // The copy still answers the readers that only list.
    expect(client.list().map((one) => one.id)).toEqual(["a"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("answers the person's routes 503 until the records are loaded", async () => {
    const fake = app([trigger("a")]);
    fake.down();
    const { options } = callbacks();
    const host = createAppTriggerHost({
      store: { bot: () => ({ id: "b1", name: "B" }) } as never, connectionMode: () => "managed", access: () => ({ url: "http://127.0.0.1:1", token: TOKEN }),
      connectedApps: options.connectedApps, routines: () => null as never, webhooks: null as never, webhookBase: () => "", botState: () => "ready",
      timeZone: () => "UTC", visibleBot: () => true, emit: () => {}, audit: () => {}, broker: options.broker,
      owner: { appEventsOwner: "app", appEventsLink: fake.link, onClose: () => {} },
    });
    clients.push(host.manager as AppOwnedTriggers);
    const json = vi.fn();
    for (const [method, path] of [["GET", "/api/app-triggers"], ["POST", "/api/app-triggers/sync"], ["DELETE", "/api/app-triggers/a"], ["POST", "/api/app-triggers/a/test"]]) {
      await host.routes({ method, path, json, res: {}, req: {}, url: new URL("http://x"), auth: {}, readBody: async () => ({}) } as never);
      expect(json.mock.lastCall?.slice(1)).toEqual([503, { error: UNAVAILABLE.message }]);
    }
    expect(fake.state.sent).toEqual([]);
  });

  it("acks nothing it has no reply for, and reads the records again", async () => {
    const { client, state, calls } = await started([trigger("a")]);
    state.script.set("receive", () => { throw new Error("cut off"); });
    await expect(client.receive([event()], 7)).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    expect(state.sent).toEqual(["load", "receive", "load"]);
    await client.pollOnce(undefined, 0);
    expect(calls.filter(([name]) => name === "poll")).toEqual([["poll", 3, "poller-1"]]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("keeps a bot's removal until the app is back", async () => {
    const { client, down, up, state, calls, reply } = await started([trigger("a"), trigger("b", { botId: "b2" })]);
    down();
    let gone = (_change: { type: string; botId?: string }) => {};
    tieAutomationsToBots({ bots: [], bot: () => ({}), onChange: (listener) => { gone = listener; } },
      { routines: { removeForBot: () => {}, listRoutines: () => [], listRuns: () => [] }, webhooks: { removeForBot: () => {}, list: () => [] }, apps: client });
    gone({ type: "bot.deleted", botId: "b1" });
    gone({ type: "bot.deleted", botId: "b1" });
    await idle();
    expect(calls).toEqual([]);
    state.script.set("remove", () => { state.triggers = state.triggers.slice(1); return reply(); });
    up();
    await vi.waitFor(() => expect(client.list().map((one) => one.id)).toEqual(["b"]));
    await idle();
    expect(state.sent).toEqual(["load", "load", "remove"]);
    expect(calls.filter(([name]) => name === "cancelQueued" || name === "remove").map(([name, id]) => [name, id])).toEqual([["cancelQueued", "a"], ["remove", "ti_a"]]);
  });

  it("removes the automations of bots already gone once they are loaded", async () => {
    const fake = app([trigger("a", { botId: "gone" }), trigger("b")]);
    fake.state.script.set("remove", () => { fake.state.triggers = fake.state.triggers.slice(1); return fake.reply(); });
    const client = new AppOwnedTriggers({ ...callbacks().options, link: fake.link });
    clients.push(client);
    tieAutomationsToBots({ bots: [{ id: "b1" }], bot: (id) => (id === "b1" ? {} : null), onChange: () => {} },
      { routines: { removeForBot: () => {}, listRoutines: () => [], listRuns: () => [] }, webhooks: { removeForBot: () => {}, list: () => [] }, apps: client });
    await vi.waitFor(() => expect(client.list().map((one) => one.id)).toEqual(["b"]));
  });

  it("makes a bot's removal again when the app goes away in the middle of it", async () => {
    const { client, state, reply } = await started([trigger("a")]);
    let cut = true;
    state.script.set("remove", () => {
      if (cut) { cut = false; throw new Error("cut off"); }
      state.triggers = [];
      return reply();
    });
    client.removeForBot("b1");
    await vi.waitFor(() => expect(client.list()).toEqual([]));
    expect(state.sent).toEqual(["load", "remove", "load", "remove"]);
  });

  it("refuses a move's switching off while the app is down, and keeps none of it for later", async () => {
    const { client, down, up, state, calls } = await started([trigger("a"), trigger("b")]);
    const none = { routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => client, waits: () => null };
    down();
    await expect(client.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    await expect(switchAutomationsOff(none)).rejects.toMatchObject({ status: 503, message: MOVE_AUTOMATIONS_UNAVAILABLE });
    expect(() => client.assertReachable()).toThrow(UNAVAILABLE.message);
    // A move that names no app event has nothing to wait for here.
    expect(await switchAutomationsOff(none, new Set(["routine:r"]))).toEqual([]);
    up();
    await idle();
    expect([state.sent, calls, (client as unknown as { switching: number }).switching]).toEqual([["load", "load"], [], 0]);
  });

  it("polls nothing while a move switches off, and refuses it when the app goes away half-way", async () => {
    const answers: Array<() => void> = [];
    const options = callbacks().options;
    const broker = { ...options.broker, setEnabled: () => new Promise<void>((done) => { answers.push(done); }) };
    const { client, down, state, reply } = await started([trigger("a"), trigger("b")], { broker });
    state.script.set("edit", (body) => { Object.assign(state.triggers[body.at]!, body.assign); return reply(); });
    const moved = expect(client.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect((client as unknown as { pollable(): boolean }).pollable()).toBe(false);
    answers[0]!();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    // The first is off: still nothing is polled, since the second is not.
    expect([client.list().map((one) => one.enabled), (client as unknown as { pollable(): boolean }).pollable()]).toEqual([[false, false], false]);
    down();
    answers[1]!();
    await moved;
    expect((client as unknown as { switching: number }).switching).toBe(0);
  });

  it("names what a move switched off, only those asked for", async () => {
    const { client, state, reply } = await started([trigger("a"), trigger("b"), trigger("c", { enabled: false })]);
    state.script.set("edit", (body) => { Object.assign(state.triggers[body.at]!, body.assign); return reply(); });
    const done = await switchAutomationsOff({ routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => client, waits: () => null }, new Set(["app-event:b", "app-event:c"]));
    expect(done).toEqual(["app-event:b"]);
  });

  it("never removes the service's copies from a copy of the records it cannot trust", async () => {
    const { client, state, reply, calls } = await started([trigger("a")]);
    state.script.set("save", () => { throw new Error("cut off"); });
    state.script.set("load", () => reply({ attempts: [], unreadable: true, tooDeep: true, triggers: [] }));
    await expect(client.reconcile()).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    calls.length = 0;
    await expect(client.reconcile()).rejects.toMatchObject(UNAVAILABLE);
    expect(calls).toEqual([]);
  });

  it("removes no service copy while the app cannot read the saved automations", async () => {
    const { client, state, calls } = await started([]);
    state.unreadable = true;
    await client.receive([], 4);
    calls.length = 0;
    await expect(client.reconcile()).rejects.toMatchObject({ status: 503, message: "Saved app automations could not be read. Repair app-triggers.json before changing them." });
    expect(calls).toEqual([]);
  });
});


describe("what reaches the app", () => {
  it("is an event's place, kind, id, time and preview: no data, no token, nothing about an automation it has not got", async () => {
    const { client, state } = await started([trigger("a")]);
    await client.receive([
      event(), event({ seq: 8, id: "msg_2", triggerId: "ti_other" }), event({ seq: 9, id: "x", kind: "account_expired", triggerId: null }, { connected_account_id: "ca_1" }),
      event({ seq: 10, id: "y", kind: "account_expired", triggerId: null }, { connected_account_id: "ca_someone" }),
    ], 10);
    expect(state.bodies[1]).toEqual({ now: NOW + 10_000, ack: 10, events: [
      { seq: 7, id: "msg_1", kind: "message", trigger: "ti_a", receivedAt: NOW, account: null, preview: "From ada · Order" },
      { seq: 8, id: "msg_2", kind: "message", trigger: null, receivedAt: NOW, account: null, preview: null },
      { seq: 9, id: "x", kind: "account_expired", trigger: null, receivedAt: NOW, account: "ca_1", preview: null },
      { seq: 10, id: "y", kind: "account_expired", trigger: null, receivedAt: NOW, account: null, preview: null },
    ] });
    expect(JSON.stringify(state.bodies)).not.toMatch(/PATIENT-DATA|META/);
  });

  it("holds no held secret in a preview or an id, masked before they are cut", async () => {
    const { client, state } = await started([trigger("a")]);
    const subject = `${"x".repeat(150)}${HELD} ${WEBHOOK_SECRET}`;
    await client.receive([event({ id: `msg-${HELD}-${WEBHOOK_SECRET}` }, { subject })], 7);
    const sent = JSON.stringify(state.bodies[1]);
    expect(sent).not.toContain(HELD.slice(0, 8));
    expect(sent).not.toContain("whsec_");
    expect(state.bodies[1].events[0].preview).toHaveLength(160);
  });

  it("hides a percent-encoded secret in an event's id and preview and in the service's words, keeping hidden ids apart", async () => {
    const written = WEBHOOK_SECRET.replace("_", "%5F"), held = HELD.replaceAll("-", "%2D");
    const options = callbacks().options;
    const broker = { ...options.broker, setEnabled: async () => { throw new Error(`refused https://x.test/?key=${held}`); } };
    const { client, state, reply } = await started([trigger("a")], { broker });
    await client.receive([
      event({ seq: 7, id: `https://x.test/${written}` }, { subject: `see ${held}` }),
      event({ seq: 8, id: `https://x.test/${held}` }, { subject: written.replace("%", "%25") }),
    ], 8);
    expect(state.bodies.at(-1).events.map((one: any) => [one.id, one.preview])).toEqual([["••••••#7", "••••••"], ["••••••#8", "••••••"]]);
    state.script.set("edit", (body) => { Object.assign(state.triggers[0]!, body.assign); return reply(); });
    await client.update("a", { enabled: false });
    expect(state.bodies.at(-1)).toMatchObject({ assign: { remote: { error: "••••••" } } });
    expect(JSON.stringify(state.bodies)).not.toMatch(/whsec|held%/);
  });

  it("refuses a Gmail search that holds a held value only once composed from the filter, before the service is told anything", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const options = callbacks().options;
      const broker = { ...options.broker, triggerType: async (slug: string) => ({ slug, toolkit: "gmail", name: "Mail", description: "", config: { properties: { query: {} } }, payload: {} }) };
      const connectedApps = async () => ({ gmail: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE" }] } });
      const { client, state, calls } = await started([], { broker, connectedApps });
      await expect(client.create({ botId: "b1", name: "n", prompt: "p", app: "gmail", event: "GMAIL_MESSAGE", filter: { text: 'hunter2"swordfish' } }))
        .rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
      await idle();
      expect(calls.filter(([name]) => name === "create")).toEqual([]);
      expect(state.sent).toEqual(["load"]);
    } finally {
      remove();
    }
  });

  it("refuses a new definition that holds a held value or a webhook secret, before the service is told anything", async () => {
    const { client, state, calls } = await started([trigger("a")]);
    const base = { botId: "b1", name: "n", prompt: "p", app: "slack", event: "SLACK_MESSAGE" };
    for (const input of [
      { ...base, name: HELD }, { ...base, prompt: `use ${encodeURIComponent(`${HELD}`)}` }, { ...base, prompt: WEBHOOK_SECRET }, { ...base, filter: { text: HELD } },
      { ...base, config: { deep: [{ [HELD]: 1 }] } }, { ...base, sourceThreadId: HELD }, { ...base, id: HELD },
    ]) await expect(client.create(input)).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
    for (const patch of [{ name: HELD }, { prompt: HELD }, { filter: { from: HELD } }, { config: { channel: HELD } }, { restoreConfig: { channel: HELD } }]) {
      await expect(client.update("a", patch)).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
    }
    let deep: Record<string, unknown> = {};
    for (let at = 0; at < APP_CONFIG_DEPTH_MAX; at++) deep = { a: deep };
    await expect(client.create({ ...base, config: deep })).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_TOO_DEEP });
    expect([state.sent, calls]).toEqual([["load"], []]);
  });

  it("refuses a webhook secret that is percent-encoded, as it refuses a plain one", async () => {
    const options = callbacks().options;
    const broker = { ...options.broker, triggerType: async (slug: string) => ({ slug, toolkit: "gmail", name: "Mail", description: "", config: { properties: { query: {}, url: {} } }, payload: {} }) };
    const once = WEBHOOK_SECRET.replace("_", "%5F");
    const stored = trigger("b", { app: "gmail", config: { url: once } });
    const connectedApps = async () => ({ gmail: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE" }] } });
    const { client, state } = await started([trigger("a"), stored], { broker, connectedApps });
    const base = { botId: "b1", name: "n", prompt: "p", app: "gmail", event: "GMAIL_MESSAGE" };
    // Encoded once, twice, and beside an escape that cannot be decoded.
    for (const secret of [once, once.replace("%", "%25"), `%ff%zz ${once}`]) {
      for (const input of [
        { ...base, name: secret }, { ...base, prompt: `post to https://x.test/?key=${secret}` }, { ...base, filter: { text: secret } },
        { ...base, config: { url: secret } }, { ...base, config: { [secret]: 1 } }, { ...base, sourceThreadId: secret }, { ...base, id: secret },
      ]) await expect(client.create(input)).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
      for (const patch of [{ name: secret }, { prompt: secret }, { filter: { from: secret } }, { config: { url: secret } }, { restoreConfig: { url: secret } }]) {
        await expect(client.update("a", patch)).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
      }
    }
    // A change that would rewrite stored settings holding one.
    await expect(client.update("b", { filter: { from: "ada" } })).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
    await idle();
    expect(state.sent.filter((op) => op !== "load")).toEqual([]);
    expect(JSON.stringify(state.bodies)).not.toContain("whsec");
  });

  it("masks the service's words about an automation", async () => {
    const options = callbacks().options;
    const { client, state, reply } = await started([trigger("a")], { broker: { ...options.broker, setEnabled: async () => { throw new Error(`refused ${HELD}`); } } });
    state.script.set("edit", (body) => { Object.assign(state.triggers[0]!, body.assign); return reply(); });
    await client.update("a", { enabled: false });
    expect(state.bodies.at(-1)).toMatchObject({ save: true, assign: { remote: { state: "pending", error: "refused [held]" } } });
    expect(JSON.stringify(state.bodies)).not.toContain(HELD);
  });

  it("refuses with 400 a change that would rewrite stored settings holding a held value, never masking them", async () => {
    const options = callbacks().options;
    const broker = { ...options.broker, triggerType: async (slug: string) => ({ slug, toolkit: "gmail", name: "Mail", description: "", config: { properties: { query: {}, channel: {} } }, payload: {} }) };
    const { client, state } = await started([trigger("a", { app: "gmail", config: { channel: HELD } })], { broker });
    await expect(client.update("a", { filter: { from: "ada" } })).rejects.toMatchObject({ status: 400, message: APP_TRIGGER_HOLDS_SECRET });
    await idle();
    expect(state.sent).not.toContain("edit");
    expect(JSON.stringify(state.bodies)).not.toContain(HELD);
    expect(client.list()[0]!.config).toEqual({ channel: HELD });
  });

  it("throws what a removal's own step threw, and reads the records again", async () => {
    const failed = new Error("routines could not be saved");
    const runs = { ...callbacks().options.runs, cancelQueued: () => { throw failed; } };
    const { client, state } = await started([trigger("a")], { runs });
    await expect(client.remove("a")).rejects.toBe(failed);
    await vi.waitFor(() => expect(state.sent).toEqual(["load", "load"]));
    await idle();
    expect(client.list().map((one) => one.id)).toEqual(["a"]);
  });

  it("can still switch off an automation whose stored words were held afterwards, sending none of them", async () => {
    const { client, state, reply } = await started([trigger("a", { prompt: HELD, config: { channel: HELD } })]);
    state.script.set("edit", (body) => { Object.assign(state.triggers[0]!, body.assign); return reply(); });
    await client.update("a", { enabled: false });
    expect(JSON.stringify(state.bodies)).not.toContain(HELD);
    expect(client.list()[0]).toMatchObject({ enabled: false, prompt: HELD });
  });
});

/** The questions that end in a run, in the order the app asks them. */
const TO_ENQUEUE = ["bot-state", "receipt", "merge", "pending", "enqueue"];

describe("switching off while a batch is in flight", () => {
  const PAUSED = "The automation was paused before this event's run started";

  /** A batch for both automations, held in the app until `answer`: it still sees them on. */
  async function inFlight() {
    const context = await started([trigger("a"), trigger("b")]);
    const { client, state, reply } = context;
    state.script.set("edit", (body) => { Object.assign(state.triggers[body.at]!, body.assign); return reply(); });
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    state.script.set("receive", async (_body, question) => {
      await held;
      for (const at of [0, 1]) for (const step of TO_ENQUEUE) question(`/v1/auto-app-${step}`, { event: at, trigger: at });
      return reply();
    });
    const batch = client.receive([event(), event({ seq: 8, id: "msg_2", triggerId: "ti_b" })], 8);
    await idle();
    const runs = () => context.calls.flatMap(([name, input, message]) => name === "enqueue" ? [`run ${(input as { webhookId: string }).webhookId}`]
      : name === "cancelQueued" && message === PAUSED ? [`cancel ${String(input)}`] : []);
    return { ...context, answer, batch, runs };
  }

  it("cancels at once the run the batch adds for an automation being paused, and no other", async () => {
    const { client, answer, batch, runs } = await inFlight();
    const paused = client.update("a", { enabled: false });
    await idle();
    answer();
    await Promise.all([batch, paused]);
    expect(runs()).toEqual(["cancel a", "run a", "cancel a", "run b"]);
  });

  it("does the same for every automation a move switches off, the one still waiting its turn too", async () => {
    const { client, answer, batch, runs } = await inFlight();
    const moved = client.switchOff(undefined);
    await idle();
    answer();
    await expect(moved).resolves.toEqual(["app-event:a", "app-event:b"]);
    await batch;
    expect(runs().slice(0, 5)).toEqual(["cancel a", "run a", "cancel a", "run b", "cancel b"]);
  });

  it("cancels nothing added after a pause that failed", async () => {
    const { client, state, reply, answer, batch, runs } = await inFlight();
    answer();
    await batch;
    state.script.set("edit", () => reply({ failed: { message: "disk full" } }));
    await expect(client.update("a", { enabled: false })).rejects.toThrow("disk full");
    state.script.set("receive", (_body, question) => {
      for (const step of TO_ENQUEUE) question(`/v1/auto-app-${step}`, { event: 0, trigger: 0 });
      return reply();
    });
    await client.receive([event({ seq: 9, id: "msg_3" })], 9);
    expect(runs().slice(2)).toEqual(["cancel a", "run a"]);
  });
});

describe("what the app may ask", () => {
  const ask = async (triggers: StoredTrigger[], events: BrokerEvent[], questions: Array<[string, object]>, over: Partial<AppTriggerManagerOptions> = {}) => {
    const running = await started(triggers, over);
    const answers: unknown[] = [];
    running.state.script.set("receive", (_body, question) => {
      for (const [name, asked] of questions) answers.push(question(`/v1/auto-app-${name}`, asked));
      return running.reply();
    });
    await running.client.receive(events, events.at(-1)!.seq);
    return { ...running, answers };
  };
  const pair = { event: 0, trigger: 0 };

  it("each question once, answered from this server's own event and copy, whatever else the app says", async () => {
    const { answers, calls } = await ask([trigger("a", { filter: { text: "patient" } })], [event()], [
      ["bot-state", { ...pair, botId: "b9" }], ["matches", pair], ["receipt", pair], ["merge", pair], ["pending", pair], ["enqueue", { ...pair, prompt: "mine" }],
      ["bot-state", pair], ["enqueue", pair], ["merge", pair],
    ]);
    expect(answers).toEqual([{ state: "ready" }, { matches: true }, { run: null }, { run: null }, { pending: 0 }, { run: "run-1" }, null, null, null]);
    expect(calls.map(([name]) => name)).toEqual(["botState", "receipt", "merge", "pending", "enqueue"]);
    expect(calls.at(-1)![1]).toMatchObject({ webhookId: "a", botId: "b1", deliveryId: "msg_1", eventSource: "app" });
    expect((calls.at(-1)![1] as { prompt: string }).prompt).toContain("do a");
  });

  it("enqueues only where nothing was joined, and nothing before it asked to join", async () => {
    const merging = callbacks().options.runs;
    const { answers } = await ask([trigger("a")], [event()],
      [["bot-state", pair], ["receipt", pair], ["enqueue", pair], ["merge", pair], ["pending", pair], ["enqueue", pair]],
      { runs: { ...merging, merge: () => ({ id: "joined" }) } });
    expect(answers).toEqual([{ state: "ready" }, { run: null }, null, { run: "joined" }, null, null]);
  });

  it("each step only after the answer before it lets it go on", async () => {
    const options = callbacks().options;
    const steps = ["matches", "receipt", "merge", "pending", "enqueue"];
    const walk = (names: string[]) => names.map((name): [string, object] => [name, pair]);
    // Nothing skipped ahead, then the whole order.
    const early = await ask([trigger("a")], [event()], walk(["receipt", "merge", "pending", "enqueue", ...TO_ENQUEUE]));
    expect(early.answers.slice(0, 4)).toEqual([null, null, null, null]);
    expect(early.answers.at(-1)).toEqual({ run: "run-1" });
    // A filter not asked about, or not matched.
    const filtered = await ask([trigger("a", { filter: { text: "no such words" } })], [event()], walk(["bot-state", "receipt", "matches", "receipt"]));
    expect(filtered.answers).toEqual([{ state: "ready" }, null, { matches: false }, null]);
    // Each answer that ends the walk.
    const ends: Array<[Partial<AppTriggerManagerOptions>, string]> = [
      [{ botState: () => "missing" }, "bot-state"],
      [{ runs: { ...options.runs, receipt: () => ({ id: "seen" }) } }, "receipt"],
      [{ runs: { ...options.runs, merge: () => ({ id: "joined" }) } }, "merge"],
      [{ runs: { ...options.runs, pending: () => 3 } }, "pending"],
    ];
    for (const [over, last] of ends) {
      const { answers, calls } = await ask([trigger("a")], [event()], walk(["bot-state", ...steps.slice(1)]), over);
      const reached = ["bot-state", ...steps.slice(1)].indexOf(last);
      expect([last, answers.slice(reached + 1)]).toEqual([last, Array(4 - reached).fill(null)]);
      expect(calls.filter(([name]) => name === "enqueue")).toEqual([]);
    }
  });

  it("nothing about another automation, a switched-off one, another kind of event or an unknown question", async () => {
    const { answers, calls } = await ask(
      [trigger("a"), trigger("b"), trigger("c", { enabled: false, remote: { triggerId: "ti_a", state: "active" } })],
      [event(), event({ seq: 8, id: "d", kind: "trigger_disabled" })],
      [["bot-state", { event: 0, trigger: 1 }], ["bot-state", { event: 0, trigger: 2 }], ["bot-state", { event: 1, trigger: 0 }], ["bot-state", { event: 9, trigger: 0 }],
        ["bot-state", { event: 0, trigger: 9 }], ["bot-state", { event: "0", trigger: 0 }], ["post", pair], ["toString", pair], ["bot-state", {}]]);
    expect(answers).toEqual(Array(9).fill(null));
    expect(calls).toEqual([]);
  });

  it("throws what a callback threw, and tells the app only its scrubbed words", async () => {
    const full = new Error(`disk full for ${HELD}`);
    const runs = { ...callbacks().options.runs, receipt: () => { throw full; } };
    const { client, state, reply } = await started([trigger("a")], { runs });
    let answer: unknown;
    state.script.set("receive", (_body, question) => {
      question("/v1/auto-app-bot-state", pair);
      answer = question("/v1/auto-app-receipt", pair);
      return reply({ failed: { message: "disk full for [held]", question: true } });
    });
    await expect(client.receive([event()], 7)).rejects.toBe(full);
    expect(answer).toEqual({ threw: { message: "disk full for [held]" } });
  });
});

describe("a batch the app keeps failing", () => {
  it("is polled again only after the loop's backoff, as TypeScript's is", async () => {
    const options = callbacks().options;
    let polls = 0;
    const waits: number[] = [];
    const { client, state } = await started([trigger("a")], {
      broker: { ...options.broker, poll: async () => { polls++; return { events: [event()], cursor: 7 }; }, inventory: () => new Promise(() => {}) },
      service: () => ({ available: true }),
      sleep: (ms, signal) => new Promise((done) => {
        waits.push(ms);
        if (signal.aborted) done();
        signal.addEventListener("abort", () => done(), { once: true });
      }),
    });
    // No reconciliation in the way of the poll.
    (client as unknown as { reconcile(): Promise<void> }).reconcile = async () => {};
    state.script.set("receive", () => { throw new Error("the app refused it"); });
    client.start();
    await new Promise((done) => setTimeout(done, 300));
    await client.stop();
    expect([polls, state.sent.filter((op) => op === "receive").length]).toEqual([1, 1]);
    expect(waits).toEqual([2_000]);
  });
});

describe("the records", () => {
  it("are refused if the app sends one the file's schema would not take, and read again", async () => {
    const { client, state, reply } = await started([trigger("a")]);
    state.script.set("receive", () => reply({ triggers: [{ ...trigger("a"), received: -1 }] }));
    await expect(client.receive([event()], 7)).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    expect(state.sent).toEqual(["load", "receive", "load"]);
    expect(client.list()[0]!.received).toBe(0);
  });

  it("are refused with a frame that puts an automation under another bot, and read again", async () => {
    const attempt = { id: "x", triggerId: "a", eventId: "msg_1", at: NOW, outcome: "started" as const };
    for (const frame of [
      { kind: "app-trigger.attempt", botId: "b2", attempt }, { kind: "app-trigger", botId: "b2", trigger: trigger("a") },
      { kind: "app-trigger", botId: "b1", trigger: trigger("gone") }, { kind: "app-trigger.attempt", botId: "b1", attempt: { ...attempt, triggerId: "gone" } },
    ]) {
      const { client, state, reply, calls } = await started([trigger("a")]);
      state.script.set("receive", () => reply({ frames: [frame] }));
      await expect(client.receive([event()], 7)).rejects.toMatchObject(UNAVAILABLE);
      await idle();
      expect([calls.filter(([name]) => name === "emit"), client.attempts()]).toEqual([[], []]);
    }
  });

  it("let the server ack no further than the batch it sent", async () => {
    const { client, state, reply, calls } = await started([trigger("a")]);
    const polled = async () => {
      await client.pollOnce(undefined, 0);
      return (calls.findLast(([name]) => name === "poll") as unknown[])[1];
    };
    state.script.set("receive", () => { state.cursor = 99; return reply(); });
    await client.receive([event()], 7);
    expect(await polled()).toBe(7);
    // Nor an operation without a batch, nor the records read again.
    state.script.set("edit", () => reply());
    await client.update("a", { name: "n" });
    expect(await polled()).toBe(7);
    state.script.set("receive", () => { throw new Error("cut off"); });
    await expect(client.receive([event({ seq: 8, id: "msg_2" })], 8)).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    expect(await polled()).toBe(8);
  });

  it("take from a failure no code but a file's", async () => {
    const { client, state, reply } = await started([trigger("a")]);
    const asks = [["edit", () => client.update("a", { name: "n" })], ["receive", () => client.receive([event()], 7)]] as const;
    for (const [code, kept] of [["guarded_busy", undefined], ["no_ai", undefined], ["not-committed", undefined], ["EACCES", "EACCES"]]) {
      for (const [op, ask] of asks) {
        state.script.set(op, () => reply({ failed: { message: "m", status: 429, code } }));
        const refused = await Promise.resolve(ask()).catch((error: unknown) => error) as Error & { status?: number; code?: string };
        expect([op, refused.message, refused.status, refused.code]).toEqual([op, "m", undefined, kept]);
      }
    }
  });

  it("move the cursor the server acks with only as a reply says, and tell the clients each frame", async () => {
    const { client, state, reply, calls } = await started([trigger("a")]);
    const attempt = { id: "x", triggerId: "a", eventId: "msg_1", at: NOW, outcome: "started" as const };
    state.script.set("receive", () => { state.cursor = 7; return reply({ frames: [{ kind: "app-trigger.attempt", botId: "b1", attempt }, { kind: "app-trigger", botId: "b1", trigger: trigger("a", { received: 1, drops: { day: "d", base: {}, last: {} } }) }] }); });
    await client.receive([event()], 7);
    expect(client.attempts()).toEqual([attempt]);
    expect(calls.filter(([name]) => name === "emit")).toHaveLength(2);
    await client.pollOnce(undefined, 0);
    expect(calls.findLast(([name]) => name === "poll")).toEqual(["poll", 7, "poller-1"]);
  });
});

describe("the host socket", () => {
  const open: PythonHost[] = [];
  afterEach(async () => { await Promise.all(open.splice(0).map((host) => host.close())); });

  it("answers an app-events question only for the owner's operation in flight, with that operation's answers", async () => {
    const short = mkdtempSync("/tmp/omb-app-host-");
    const key = randomBytes(32);
    const asked: string[] = [];
    const question = (path: string) => { asked.push(path); return path === "/v1/auto-app-enqueue" ? { run: "r" } : null; };
    const auth = { kind: "loopback", scopes: ["admin"] } as never;
    const inflight = new Map<string, InflightRequest>([
      ["rid-op", { auth, path: "/internal/auto-app/receive", group: AUTOMATION_APP_EVENTS_GROUP, appQuestion: question }],
      ["rid-hook", { auth, path: "/internal/auto-hook/deliver", group: "automation-webhooks", appQuestion: question, hookQuestion: question }],
      ["rid-read", { auth, path: "/api/webhooks", group: "automation-read", appQuestion: question }],
      ["rid-bare", { auth, path: "/internal/auto-app/load", group: AUTOMATION_APP_EVENTS_GROUP }],
    ]);
    const fail = () => { throw new Error("not asked"); };
    open.push(await startPythonHost({ socketPath: join(short, "host.sock"), key: () => key, inflight,
      handlers: { visibility: fail, scrubHeld: fail, usageFacts: fail, threadsShown: fail, traceLive: fail, traceTitles: fail, knowledge: fail, automation: fail } }));
    let nonce = 0;
    const ask = (rid: string, path: string) => new Promise<number>((resolve, reject) => {
      const body = Buffer.from("{}");
      const header = signHostRequest(key, { rid, nonce: `nonce-${String(nonce++).padStart(16, "0")}`, iat: Date.now(), path, body });
      const sent = request({ socketPath: join(short, "host.sock"), path, method: "POST", headers: { [HOST_HEADER]: header } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      sent.on("error", reject);
      sent.end(body);
    });
    expect(await ask("rid-op", "/v1/auto-app-enqueue")).toBe(200);
    expect(await ask("rid-op", "/v1/auto-app-post")).toBe(403);
    expect(await ask("rid-hook", "/v1/auto-app-enqueue")).toBe(403);
    expect(await ask("rid-read", "/v1/auto-app-enqueue")).toBe(403);
    expect(await ask("rid-bare", "/v1/auto-app-enqueue")).toBe(403);
    expect(await ask("rid-op", "/v1/auto-state")).toBe(403);
    expect(await ask("rid-none", "/v1/auto-app-enqueue")).toBe(401);
    expect(asked).toEqual(["/v1/auto-app-enqueue", "/v1/auto-app-post"]);
    rmSync(short, { recursive: true, force: true });
  });
});
