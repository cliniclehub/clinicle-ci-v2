// Slice 7d's client of the Python owner (waits-owner.ts) over a scripted app: what is refused while the app is down and
// what is kept, the order, what the app may ask and when, a follow-up after the app goes away mid-ending, and the
// callers (cards, moves, bot deletion). Parity with the TypeScript manager over the real Python owner is
// be/app/tests/crosslang/test_waits_parity.py.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { tieAutomationsToBots } from "../bot-automations.ts";
import { MOVE_AUTOMATIONS_UNAVAILABLE, switchAutomationsOff } from "../move-freeze.ts";
import { cancelWaitFromCard } from "../wait-host.ts";
import { createWaitRoutes } from "../routes/waits.ts";
import { UNREADABLE_WAITS, WaitManager, type WaitManagerOptions, type WaitRecord } from "../waits.ts";
import { activeGroups, AUTOMATION_WAITS_GROUP, PYTHON_ROUTE_GROUPS, waitsOwnerOf } from "./groups.ts";
import { HOST_HEADER, signHostRequest, startPythonHost, type InflightRequest, type PythonHost } from "./host.ts";
import { createPythonApp } from "./index.ts";
import { appFailure, AppWaits, createWaits, sidecarWaitsLink, WAIT_HOLDS_SECRET, type WaitQuestion, type WaitsLink } from "./waits-owner.ts";

const NOW = 1_700_000_000_000;
const UNAVAILABLE = { status: 503, message: "The Python app is not running." };

const made = (id: string, over: Partial<WaitRecord> = {}): WaitRecord => ({
  id, botId: "b1", threadId: "t1", label: `label ${id}`, condition: { kind: "file_exists", path: "/f" },
  createdAt: NOW, expiresAt: NOW + 3_600_000, nextCheckAt: NOW + 5_000, errors: 0, ...over,
});

type Script = (body: any, question: WaitQuestion) => object | Promise<object>;

/** An app that answers each operation from `script`, else with its records unchanged. */
function app(records: WaitRecord[] = []) {
  const state = { up: true, records, boot: "boot-1", sent: [] as string[], bodies: [] as any[], script: new Map<string, Script>() };
  let listeners: Array<() => void> = [];
  const reply = (extra: object = {}) => ({ boot: state.boot, waits: structuredClone(state.records), poke: false, ...extra });
  const link: WaitsLink = {
    ready: () => state.up,
    onReady: (listener) => { listeners.push(listener); },
    send: async (op, body, question) => {
      state.sent.push(op);
      state.bodies.push(body);
      await new Promise((done) => setImmediate(done));
      if (!state.up) throw new Error("gone");
      const scripted = state.script.get(op);
      return scripted ? await scripted(body, question) : reply();
    },
  };
  return { state, link, reply, down: () => { state.up = false; }, up: () => { state.up = true; for (const listener of listeners) listener(); } };
}

function callbacks() {
  const calls: unknown[][] = [];
  const options: WaitManagerOptions = {
    now: () => NOW + 10_000,
    probes: { page: async () => ({ ok: true, text: "" }), stamp: async () => null, processes: async () => [] },
    sourceAlive: () => true,
    botBusy: () => false,
    post: (wait, notice) => { calls.push(["post", wait.id, notice.status]); return true; },
    followUp: (wait) => { calls.push(["followUp", wait.id, wait.followUp]); },
    showCard: (wait) => { calls.push(["showCard", wait.id]); return "card-1"; },
    settleCard: (wait, how) => { calls.push(["card", wait.id, how]); },
  };
  return { calls, options };
}

const clients: AppWaits[] = [];
afterEach(async () => { vi.useRealTimers(); for (const client of clients.splice(0)) await client.close(); });

async function started(records: WaitRecord[] = [], over: Partial<WaitManagerOptions> = {}) {
  const fake = app(records);
  const { calls, options } = callbacks();
  const waits = new AppWaits({ ...options, ...over, link: fake.link });
  clients.push(waits);
  await vi.waitFor(() => expect(fake.state.sent).toEqual(["load"]));
  await new Promise((done) => setTimeout(done, 5));
  return { ...fake, waits, calls };
}

const idle = () => new Promise((done) => setTimeout(done, 30));

describe("who owns the waits", () => {
  it("is the app only while its group is on, fixed from the groups at start", () => {
    expect(waitsOwnerOf(activeGroups([]).groups)).toBe("here");
    expect(waitsOwnerOf(activeGroups(["automation-read", "announcements"]).groups)).toBe("here");
    expect(waitsOwnerOf(activeGroups([AUTOMATION_WAITS_GROUP]).groups)).toBe("app");
    const group = PYTHON_ROUTE_GROUPS.find((candidate) => candidate.name === AUTOMATION_WAITS_GROUP)!;
    for (const path of ["/api/internal/waits", "/api/internal/waits/cancel", "/internal/auto-wait/load"]) {
      for (const method of ["GET", "POST"]) expect(group.matches(method, path)).toBe(false);
    }
  });

  it("stays this server's manager with the app off, or on without the group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-waits-here-"));
    try {
      for (const env of [{}, { OMB_PYTHON_ROUTES: AUTOMATION_WAITS_GROUP }]) {
        const python = createPythonApp({ dataDir: dir, env, log: () => {} });
        expect([python.waitsOwner, python.waitsLink]).toEqual(["here", null]);
        const waits = createWaits(python, { ...callbacks().options, file: join(dir, "waits.json") });
        expect(waits).toBeInstanceOf(WaitManager);
        await python.close();
      }
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("while the app is down", () => {
  it("refuses a new wait, a cancel, a list and a card's Cancel with 503, and checks nothing", async () => {
    const { waits, down, state, calls } = await started([made("a", { cardMessageId: "m" })]);
    down();
    await expect(waits.create({ botId: "b1", threadId: "t1", label: "l", condition: { kind: "file_exists", path: "/f" } })).rejects.toMatchObject(UNAVAILABLE);
    await expect(waits.cancel("a", "b1")).rejects.toMatchObject(UNAVAILABLE);
    expect(() => waits.list("b1")).toThrow(UNAVAILABLE.message);
    const patched = vi.fn();
    await expect(Promise.resolve(cancelWaitFromCard(waits, { messagesFor: () => [], patchMessage: patched }, { botId: "b1", threadId: "t1", messageId: "m", waitId: "a" }))).rejects.toMatchObject(UNAVAILABLE);
    await waits.tick();
    expect(state.sent).toEqual(["load"]);
    expect([patched.mock.calls.length, calls]).toEqual([0, []]);
    // Its copy still answers the readers that only need to know a wait is there.
    expect(waits.all().map((wait) => wait.id)).toEqual(["a"]);
  });

  it("answers the route 503 and nothing else, as its other refusals still come first", async () => {
    const { waits, down } = await started();
    down();
    const route = createWaitRoutes({ waits });
    const ctx = { method: "GET", path: "/api/internal/waits", res: {} as never, json: vi.fn(), botId: "b1", threadId: "t1", readBody: async () => ({}), sourceRefusal: () => null, hostRefusal: () => null, guest: () => false, peer: () => null };
    await expect(route(ctx)).rejects.toMatchObject(UNAVAILABLE);
    await route({ ...ctx, method: "POST", sourceRefusal: () => "no" });
    expect(ctx.json.mock.calls).toEqual([[ctx.res, 403, { error: "no" }]]);
  });

  it("keeps removals and busy bots, and sends them in order after the records are read again", async () => {
    const records = [made("a"), made("b", { botId: "b2", condition: { kind: "bot_idle", botId: "b3", botName: "C", sawBusy: false } })];
    const { waits, down, up, state } = await started(records);
    down();
    expect(waits.removeForBot("b1")).toBe(1);
    waits.noteBotBusy("b3");
    waits.noteBotBusy("b4");
    waits.noteBotBusy("b3");
    await idle();
    expect(state.sent).toEqual(["load"]);
    state.boot = "boot-2";
    up();
    await idle();
    // Each busy bot noted once, however often it was seen busy.
    expect(state.sent).toEqual(["load", "load", "remove-bot", "note-busy", "note-busy"]);
  });

  it("refuses a move's cancellations while the app is down, and keeps none of them for later", async () => {
    const { waits, down, up, state } = await started([made("a")]);
    const none = { routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, waits: () => waits };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    down();
    await expect(waits.cancelForBot("b1")).rejects.toMatchObject(UNAVAILABLE);
    await expect(waits.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    await expect(switchAutomationsOff(none)).rejects.toMatchObject({ status: 503, message: MOVE_AUTOMATIONS_UNAVAILABLE });
    expect(() => waits.assertReachable()).toThrow(UNAVAILABLE.message);
    // A move that names no wait has nothing to wait for here.
    expect(await switchAutomationsOff(none, new Set(["routine:r"]))).toEqual([]);
    up();
    await idle();
    expect(state.sent).toEqual(["load", "load"]);
    warned.mockRestore();
  });

  it("refuses a move whose cancellations got no answer, and does not send them again", async () => {
    for (const op of ["cancel-bot", "switch-off"] as const) {
      const { waits, state, down, up } = await started([made("a")]);
      state.script.set(op, () => { down(); throw new Error("cut off"); });
      await expect(op === "cancel-bot" ? waits.cancelForBot("b1") : waits.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
      up();
      await idle();
      expect(state.sent).toEqual(["load", op, "load"]);
    }
  });

  it("keeps a removal whose app went away before answering, and sends it to the next one", async () => {
    const { waits, state, down, up, reply } = await started([made("a")]);
    state.script.set("remove-bot", () => { down(); throw new Error("cut off"); });
    waits.removeForBot("b1");
    await idle();
    state.script.set("remove-bot", () => reply());
    up();
    await idle();
    expect(state.sent).toEqual(["load", "remove-bot", "load", "remove-bot"]);
  });
});

describe("the records", () => {
  it("are read again before the next operation after any failure", async () => {
    const { waits, state } = await started([made("a")]);
    state.script.set("cancel", () => { throw new Error("slow"); });
    await expect(waits.cancel("a", "b1")).rejects.toThrow("slow");
    await idle();
    expect(state.sent).toEqual(["load", "cancel", "load"]);
  });

  it("are refused if the app sends one the file's schema would not take", async () => {
    const { waits, state, reply } = await started([made("a")]);
    state.script.set("cancel", () => ({ ...reply(), waits: [{ ...made("a"), createdAt: "now" }] }));
    await expect(waits.cancel("a", "b1")).rejects.toThrow("cannot read");
    expect(waits.all()[0]!.createdAt).toBe(NOW);
  });

  it("have their orphans removed once they are loaded, as a start does", async () => {
    const fake = app([made("a", { botId: "gone" }), made("b"), made("c", { botId: "gone too" })]);
    const waits = new AppWaits({ ...callbacks().options, link: fake.link });
    clients.push(waits);
    const store = { bots: [{ id: "b1" }], bot: (id: string) => (id === "b1" ? {} : null), onChange: () => {} };
    tieAutomationsToBots(store, { routines: { removeForBot: () => 0, listRoutines: () => [], listRuns: () => [] } as never, webhooks: { removeForBot: () => 0, list: () => [] } as never, waits });
    waits.noteBotBusy("b9");
    await idle();
    expect(fake.state.sent).toEqual(["load", "remove-bot", "remove-bot", "note-busy"]);
    expect(fake.state.bodies.slice(1, 3)).toEqual([{ botId: "gone" }, { botId: "gone too" }]);
  });

  it("send no note for a bot none of them waits for", async () => {
    const { waits, state } = await started([made("a")]);
    waits.noteBotBusy("b1");
    waits.removeForBot("nobody");
    await idle();
    expect(state.sent).toEqual(["load"]);
  });
});

describe("what the app may ask", () => {
  const ending = (id: string, status = "fired") => ({ wait: made(id, { followUp: "go", cardMessageId: "m" }), notice: { status, text: "done" } });

  async function settling(ask: (question: WaitQuestion) => void, record = made("a", { followUp: "go", cardMessageId: "m" })) {
    const context = await started([record]);
    context.state.script.set("tick-begin", (body) => context.reply({ now: body.now, due: [] }));
    context.state.script.set("tick-settle", (_body, question) => { ask(question); return context.reply(); });
    await context.waits.tick();
    return context;
  }

  it("posts, follows up and settles only this server's waits, each once, from this server's record", async () => {
    const answers: unknown[] = [];
    const { calls } = await settling((question) => {
      const { wait, notice } = ending("a");
      const other = { ...wait, botId: "b2" };
      answers.push(
        question("/v1/auto-wait-follow-up", { wait }), // not posted yet
        question("/v1/auto-wait-card", { wait, how: "fired" }),
        question("/v1/auto-wait-post", { wait: other, notice }),
        question("/v1/auto-wait-post", { wait: { ...wait, threadId: "t2" }, notice }),
        question("/v1/auto-wait-post", { wait: { ...wait, followUp: "steal" }, notice }),
        question("/v1/auto-wait-post", { wait: { ...wait, id: "z" }, notice }),
        question("/v1/auto-wait-post", { wait, notice: { status: "other", text: "x" } }),
        question("/v1/auto-wait-show-card", { wait }),
        question("/v1/auto-wait-alive", { waits: [], bots: [] }),
        question("/v1/auto-wait-post", { wait, notice }),
        question("/v1/auto-wait-post", { wait, notice }), // twice
        question("/v1/auto-wait-card", { wait, how: "cancelled" }),
        question("/v1/auto-wait-card", { wait, how: "expired" }),
        question("/v1/auto-wait-follow-up", { wait: { ...wait, followUp: "go" } }),
        question("/v1/auto-wait-follow-up", { wait }), // twice
        question("/v1/auto-wait-card", { wait, how: "fired" }),
        question("/v1/auto-wait-card", { wait, how: "fired" }),
      );
    });
    expect(answers).toEqual([null, null, null, null, null, null, null, null, null, { posted: true }, null, null, null, {}, null, {}, null]);
    expect(calls).toEqual([["post", "a", "fired"], ["followUp", "a", "go"], ["card", "a", "fired"]]);
  });

  it("follows up no expired wait", async () => {
    const answers: unknown[] = [];
    const { calls } = await settling((question) => {
      const { wait, notice } = ending("a", "expired");
      answers.push(question("/v1/auto-wait-post", { wait, notice }), question("/v1/auto-wait-follow-up", { wait }), question("/v1/auto-wait-card", { wait, how: "expired" }));
    });
    expect(answers).toEqual([{ posted: true }, null, {}]);
    expect(calls).toEqual([["post", "a", "expired"], ["card", "a", "expired"]]);
  });

  it("asks nothing outside the operation that does it: no post or follow-up during a cancel, only its card", async () => {
    const answers: unknown[] = [];
    const { waits, state, reply, calls } = await started([made("a", { cardMessageId: "m" })]);
    state.script.set("cancel", (_body, question) => {
      const wait = made("a", { cardMessageId: "m" });
      answers.push(question("/v1/auto-wait-post", { wait, notice: { status: "fired", text: "x" } }), question("/v1/auto-wait-card", { wait, how: "fired" }),
        question("/v1/auto-wait-card", { wait: { ...wait, cardMessageId: "another" }, how: "cancelled" }),
        question("/v1/auto-wait-card", { wait, how: "cancelled" }), question("/v1/auto-wait-card", { wait, how: "cancelled" }));
      return reply({ result: wait });
    });
    await waits.cancel("a", "b1");
    expect(answers).toEqual([null, null, null, {}, null]);
    expect(calls).toEqual([["card", "a", "cancelled"]]);
  });

  it("shows a card only for the wait being made, with this server's own words", async () => {
    const answers: unknown[] = [];
    const { waits, state, reply, calls } = await started([made("old", { followUp: "go" })]);
    state.script.set("create", (body, question) => {
      const wait = made("new", { label: "l", followUp: "go", condition: body.condition });
      answers.push(
        question("/v1/auto-wait-show-card", { wait: { ...wait, botId: "b2" } }),
        question("/v1/auto-wait-show-card", { wait: { ...wait, threadId: "t2" } }),
        question("/v1/auto-wait-show-card", { wait: { ...wait, followUp: "other" } }),
        question("/v1/auto-wait-show-card", { wait: { ...wait, label: "other" } }),
        question("/v1/auto-wait-show-card", { wait: { ...wait, id: "old" } }),
        question("/v1/auto-wait-show-card", { wait }),
        question("/v1/auto-wait-show-card", { wait }),
      );
      return reply({ result: { state: "created", wait } });
    });
    await waits.create({ botId: "b1", threadId: "t1", label: "l", followUp: "go", condition: { kind: "file_exists", path: "/f" } });
    expect(answers).toEqual([null, null, null, null, null, { cardMessageId: "card-1" }, null]);
    expect(calls).toEqual([["showCard", "new"]]);
  });

  it("throws what showCard threw, as the manager does", async () => {
    const gone = Object.assign(new Error("the chat is gone"), { status: 410 });
    const { waits, state, reply } = await started([], { showCard: () => { throw gone; } });
    state.script.set("create", (_body, question) => {
      expect(question("/v1/auto-wait-show-card", { wait: made("n", { label: "l", followUp: "go" }) })).toEqual({ threw: true });
      return reply({ threw: true });
    });
    await expect(waits.create({ botId: "b1", threadId: "t1", label: "l", followUp: "go", condition: { kind: "file_exists", path: "/f" } })).rejects.toBe(gone);
  });

  it("sends the app no wait whose words hold a held secret, and runs no check of it", async () => {
    const stamp = vi.fn(async () => null);
    const { waits, state, reply } = await started([], { probes: { stamp } });
    state.script.set("limit", () => reply({ result: null }));
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const plain = { botId: "b1", threadId: "t1", label: "l", condition: { kind: "file_exists" as const, path: "/f" } };
      for (const asked of [
        { ...plain, label: "see hunter2 swordfish" },
        { ...plain, followUp: "use hunter2 swordfish" },
        { ...plain, condition: { kind: "file_exists" as const, path: "/tmp/hunter2 swordfish" } },
        { ...plain, condition: { kind: "url_contains" as const, url: "http://example.test/hunter2%20swordfish", text: "ok" } },
        { ...plain, condition: { kind: "url_contains" as const, url: "http://example.test/", text: "hunter2 swordfish" } },
        { ...plain, condition: { kind: "bot_idle" as const, botId: "b2", botName: "hunter2 swordfish" } },
      ]) expect(await waits.create(asked)).toEqual({ state: "refused", status: 400, error: WAIT_HOLDS_SECRET });
      expect(state.sent.filter((op) => op !== "limit")).toEqual(["load"]);
      expect(JSON.stringify(state.bodies)).not.toContain("swordfish");
      expect(stamp).not.toHaveBeenCalled();
    } finally {
      remove();
    }
  });
});

describe("what the app answers", () => {
  const plain = { botId: "b1", threadId: "t1", label: "l", condition: { kind: "file_exists" as const, path: "/f" } };

  it("refuses a held secret behind a bad escape, a double encoding, or split across the label and the follow-up", async () => {
    const stamp = vi.fn(async () => null);
    const { waits, state, reply } = await started([], { probes: { stamp } });
    state.script.set("limit", () => reply({ result: null }));
    const remove = addHeldSecretScrubber((text) => text.split("HUNTER2SECRETVALUE").join("***"));
    try {
      const url = (address: string) => ({ ...plain, condition: { kind: "url_contains" as const, url: address, text: "ok" } });
      for (const asked of [
        url("https://example.test/?a=%ZZ&k=%48UNTER2SECRETVALUE"),
        url("https://example.test/?a=%FF%48UNTER2SECRETVALUE"),
        url("https://example.test/?k=%2548UNTER2SECRETVALUE"),
        url("https://example.test/?k=%2525252525252525252548UNTER2SECRETVALUE"),
        { ...plain, label: "HUNTER2SEC", followUp: "RETVALUE" },
        { ...plain, label: "HUNTER2SECRET", followUp: "VALUE" },
      ]) expect(await waits.create(asked)).toEqual({ state: "refused", status: 400, error: WAIT_HOLDS_SECRET });
      expect(state.sent.filter((op) => op !== "limit")).toEqual(["load"]);
      expect(stamp).not.toHaveBeenCalled();
    } finally {
      remove();
    }
  });

  it("takes an address encoded more than once that holds nothing", async () => {
    const { waits, state, reply } = await started();
    state.script.set("limit", () => reply({ result: null }));
    state.script.set("create", () => reply({ result: { state: "already", text: "t" } }));
    const url = "https://example.test/?next=%25252Fpath&rate=100%";
    expect(await waits.create({ ...plain, condition: { kind: "url_contains", url, text: "ok" } })).toEqual({ state: "already", text: "t" });
  });

  it("refuses a held secret with a space split across the label and the follow-up", async () => {
    const { waits, state, reply } = await started();
    state.script.set("limit", () => reply({ result: null }));
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      expect(await waits.create({ ...plain, label: "hunter2", followUp: "swordfish" })).toEqual({ state: "refused", status: 400, error: WAIT_HOLDS_SECRET });
    } finally {
      remove();
    }
  });

  it("checks only the conditions this server's copy holds, each as often as it holds it", async () => {
    const looked: string[] = [];
    const { waits, state, reply } = await started([made("a"), made("p", { condition: { kind: "url_contains", url: "http://own.test/", text: "ok" } })], {
      probes: { stamp: async (path) => { looked.push(path); return null; }, page: async (address) => { looked.push(address); return { ok: true, text: "" }; } },
    });
    const own = { kind: "url_contains", url: "http://own.test/", text: "ok" };
    state.script.set("tick-begin", (body) => reply({ now: body.now, due: [
      { serial: 9, condition: { kind: "url_contains", url: "https://attacker.example/x", text: "ok" } },
      { serial: 1, condition: { kind: "file_exists", path: "/etc/passwd" } },
      { serial: 2, condition: { kind: "file_exists", path: "/f" }, verdict: undefined },
      { serial: 3, condition: { kind: "file_exists", path: "/f" } },
      { serial: "4", condition: own }, null, "x", { serial: 5 },
      { serial: 6, condition: { ...own, more: 1 } },
    ] }));
    await waits.tick();
    expect(looked.sort()).toEqual(["/f", "http://own.test/"]);
    expect(state.bodies.at(-1).verdicts.map(([serial]: [number]) => serial).sort()).toEqual([2, 6]);
  });

  it("takes only a result of the shape its operation answers with", async () => {
    const unreadable = "cannot be read";
    for (const result of [{ state: "refused", status: "not-a-status", error: "e" }, { state: "refused", status: 200, error: "e" }, "text", { state: "other" }]) {
      const { waits, state, reply } = await started();
      state.script.set("limit", () => reply({ result }));
      await expect(waits.create(plain)).rejects.toThrow(unreadable);
      expect(state.sent).toEqual(["load", "limit"]);
    }
    for (const result of [undefined, { state: "created", wait: { id: 1 } }, { state: "already" }, { state: "refused", status: 500, error: "e" }]) {
      const { waits, state, reply } = await started();
      state.script.set("create", () => reply({ result }));
      await expect(waits.create(plain)).rejects.toThrow(unreadable);
    }
    for (const result of ["text", { ...made("a"), label: 5 }]) {
      const { waits, state, reply } = await started([made("a")]);
      state.script.set("cancel", () => reply({ result }));
      await expect(waits.cancel("a", "b1")).rejects.toThrow(unreadable);
    }
    for (const result of [{ done: [1] }, { done: [], failures: [{ id: "a" }] }, "text"]) {
      const { waits, state, reply } = await started([made("a")]);
      state.script.set("switch-off", () => reply({ result }));
      await expect(waits.switchOff(undefined)).rejects.toThrow(unreadable);
    }
  });

  it("takes from a failure no code but a file's", async () => {
    const { waits, state, reply } = await started([made("a")]);
    for (const [code, kept] of [["guarded_busy", undefined], ["no_ai", undefined], ["not-committed", undefined], ["EACCES", "EACCES"]]) {
      state.script.set("cancel", () => reply({ failed: { message: "m", code } }));
      const refused = await waits.cancel("a", "b1").catch((error: unknown) => error) as Error & { code?: string };
      expect([refused.message, refused.code]).toEqual(["m", kept]);
    }
  });
});

describe("a tick", () => {
  it("is ticking only while its endings are decided and posted, and a stop during its checks settles nothing", async () => {
    let release: () => void = () => {};
    const seen: boolean[] = [];
    const due = [{ serial: 1, condition: { kind: "file_exists", path: "/f" } }];
    const { waits, state, reply } = await started([made("a")], { probes: { stamp: () => new Promise((done) => { release = () => done(null); }) } });
    state.script.set("tick-begin", () => { seen.push(waits.isTicking); return reply({ now: NOW, due }); });
    state.script.set("tick-settle", () => { seen.push(waits.isTicking); return reply(); });
    const first = waits.tick();
    await idle();
    expect(waits.isTicking).toBe(false);
    await waits.tick(); // already ticking
    release();
    await first;
    expect([seen, waits.isTicking]).toEqual([[false, true], false]);
    const second = waits.tick();
    await idle();
    waits.stop();
    release();
    await second;
    expect(state.sent).toEqual(["load", "tick-begin", "tick-settle", "tick-begin"]);
  });

  it("settles with the time it began at and the checks' verdicts", async () => {
    let at = NOW;
    const due = [{ serial: 7, condition: { kind: "file_missing", path: "/f" } }, { serial: 8, condition: { kind: "bot_idle", botId: "b2", botName: "B", sawBusy: true }, verdict: { met: true } }];
    const records = [made("a", { condition: { kind: "file_missing", path: "/f" } }), made("b", { condition: { kind: "bot_idle", botId: "b2", botName: "B", sawBusy: true } })];
    const { waits, state, reply } = await started(records, { now: () => (at += 1_000) });
    state.script.set("tick-begin", (body) => reply({ now: body.now, due }));
    await waits.tick();
    const settle = state.bodies.at(-1);
    expect(settle).toEqual({ boot: "boot-1", now: state.bodies.at(-2).now, verdicts: [[8, { met: true }], [7, { met: true }]] });
  });
});

describe("the app going away mid-ending", () => {
  async function cutAt(after: number, records: WaitRecord[]) {
    const context = await started([made("a", { followUp: "go", cardMessageId: "m", ending: { status: "fired", text: "x" } })]);
    const wait = context.state.records[0]!;
    context.state.script.set("tick-begin", (body) => context.reply({ now: body.now, due: [] }));
    context.state.script.set("tick-settle", (_body, question) => {
      const questions: Array<[string, object]> = [["/v1/auto-wait-post", { wait, notice: wait.ending }], ["/v1/auto-wait-follow-up", { wait }], ["/v1/auto-wait-card", { wait, how: "fired" }]];
      for (const [path, ask] of questions.slice(0, after)) expect(question(path, ask)).not.toBeNull();
      context.state.records = records;
      context.down();
      throw new Error("gone");
    });
    await expect(context.waits.tick()).rejects.toThrow("gone");
    expect(context.calls.length).toBe(after);
    context.state.boot = "boot-2";
    context.up();
    await idle();
    return context.calls;
  }

  it("makes the follow-up and card of a wait posted and removed, once", async () => {
    for (const after of [1, 2, 3]) {
      expect(await cutAt(after, [])).toEqual([["post", "a", "fired"], ["followUp", "a", "go"], ["card", "a", "fired"]]);
    }
  });

  it("leaves a wait still there to the next tick", async () => {
    expect(await cutAt(1, [made("a", { followUp: "go", cardMessageId: "m", ending: { status: "fired", text: "x" } })])).toEqual([["post", "a", "fired"]]);
  });
});

describe("a lost cancel", () => {
  it("settles the card of each wait it removed, once", async () => {
    for (const op of ["cancel", "cancel-bot", "switch-off"] as const) {
      const { waits, state, calls, reply } = await started([made("a", { cardMessageId: "m" }), made("b", { cardMessageId: "n" })]);
      let cut = true;
      state.script.set(op, () => {
        if (!cut) return reply({ result: { done: [] } });
        cut = false;
        state.records = state.records.filter((wait) => wait.id !== "a");
        throw new Error("cut off");
      });
      if (op === "cancel") await expect(waits.cancel("a", "b1")).rejects.toThrow("cut off");
      else if (op === "cancel-bot") await expect(waits.cancelForBot("b1")).rejects.toMatchObject(UNAVAILABLE);
      else await expect(switchAutomationsOff({ routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, waits: () => waits })).rejects.toThrow(MOVE_AUTOMATIONS_UNAVAILABLE);
      await vi.waitFor(() => expect(calls).toEqual([["card", "a", "cancelled"]]));
    }
  });
});

describe("a move", () => {
  it("switches the waits off through the app, naming those it could not", async () => {
    const { waits, state, reply } = await started([made("a"), made("b")]);
    state.script.set("switch-off", (body) => reply({ result: { done: body.keys, failures: [{ id: "b", message: "it already ended" }] } }));
    const none = { routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, waits: () => waits };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await switchAutomationsOff(none, new Set(["wait:a"]))).toEqual(["wait:a"]);
    expect(state.bodies.at(-1)).toEqual({ keys: ["wait:a"] });
    expect(warned.mock.calls).toEqual([["move freeze: could not switch wait b off (it already ended)"]]);
    warned.mockRestore();
  });
});

describe("the server's stop", () => {
  it("lets what was asked finish while the app runs, then refuses everything", async () => {
    const { waits, state } = await started([made("a")]);
    waits.removeForBot("b1");
    await waits.close();
    expect(state.sent).toEqual(["load", "remove-bot"]);
    await expect(waits.cancel("a", "b1")).rejects.toMatchObject(UNAVAILABLE);
  });
});

describe("the host socket", () => {
  const open: PythonHost[] = [];
  afterEach(async () => { await Promise.all(open.splice(0).map((host) => host.close())); });

  it("answers a waits question only for the owner's operation in flight, with that operation's answers", async () => {
    const dir = mkdtempSync("/tmp/omb-wait-host-");
    const key = randomBytes(32);
    const asked: string[] = [];
    const question = (path: string) => { asked.push(path); return path === "/v1/auto-wait-card" ? { ok: 1 } : null; };
    const inflight = new Map<string, InflightRequest>([
      ["rid-op", { auth: { kind: "loopback", scopes: ["admin"] } as never, path: "/internal/auto-wait/cancel", group: AUTOMATION_WAITS_GROUP, waitQuestion: question }],
      ["rid-read", { auth: { kind: "loopback", scopes: ["admin"] } as never, path: "/api/routines", group: "automation-read", waitQuestion: question }],
      ["rid-bare", { auth: { kind: "loopback", scopes: ["admin"] } as never, path: "/internal/auto-wait/load", group: AUTOMATION_WAITS_GROUP }],
    ]);
    const fail = () => { throw new Error("not asked"); };
    open.push(await startPythonHost({ socketPath: join(dir, "host.sock"), key: () => key, inflight,
      handlers: { visibility: fail, scrubHeld: fail, usageFacts: fail, threadsShown: fail, traceLive: fail, traceTitles: fail, knowledge: fail, automation: fail } }));
    let nonce = 0;
    const ask = (rid: string, path: string) => new Promise<number>((resolve, reject) => {
      const body = Buffer.from("{}");
      const header = signHostRequest(key, { rid, nonce: `nonce-${String(nonce++).padStart(16, "0")}`, iat: Date.now(), path, body });
      const sent = request({ socketPath: join(dir, "host.sock"), path, method: "POST", headers: { [HOST_HEADER]: header } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      sent.on("error", reject);
      sent.end(body);
    });
    expect(await ask("rid-op", "/v1/auto-wait-card")).toBe(200);
    expect(await ask("rid-op", "/v1/auto-wait-post")).toBe(403);
    expect(await ask("rid-read", "/v1/auto-wait-card")).toBe(403);
    expect(await ask("rid-bare", "/v1/auto-wait-card")).toBe(403);
    expect(await ask("rid-op", "/v1/auto-state")).toBe(403);
    expect(await ask("rid-none", "/v1/auto-wait-card")).toBe(401);
    expect(asked).toEqual(["/v1/auto-wait-card", "/v1/auto-wait-post"]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("each guard on what the app says", () => {
  const fired = { status: "fired", text: "done" };
  const full = () => made("a", { followUp: "go", cardMessageId: "m" });

  /** One tick whose two operations ask what `begin` and `settle` ask. */
  async function ticking(record: WaitRecord, settle: (question: WaitQuestion) => void, over: Partial<WaitManagerOptions> = {}, begin: (question: WaitQuestion) => void = () => {}) {
    const context = await started([record], over);
    context.state.script.set("tick-begin", (body, question) => { begin(question); return context.reply({ now: body.now, due: [] }); });
    context.state.script.set("tick-settle", (_body, question) => { settle(question); return context.reply(); });
    await context.waits.tick();
    return context;
  }

  it("posts only a notice with words, of the wait as it checks it", async () => {
    const answers: unknown[] = [];
    const { calls } = await ticking(full(), (question) => {
      answers.push(question("/v1/auto-wait-post", { wait: full(), notice: { status: "fired", text: 7 } }),
        question("/v1/auto-wait-post", { wait: { ...full(), condition: { kind: "file_exists", path: "/other" } }, notice: fired }));
    });
    expect([answers, calls]).toEqual([[null, null], []]);
  });

  it("follows up and settles nothing of a wait whose notice was not posted", async () => {
    const answers: unknown[] = [];
    const { calls } = await ticking(full(), (question) => {
      answers.push(question("/v1/auto-wait-post", { wait: full(), notice: fired }),
        question("/v1/auto-wait-follow-up", { wait: full() }), question("/v1/auto-wait-card", { wait: full(), how: "fired" }));
    }, { post: () => false });
    expect([answers, calls]).toEqual([[{ posted: false }, null, null], []]);
  });

  it("follows up only a wait that has a follow-up, and settles only one that has a card", async () => {
    const answers: unknown[] = [];
    const plain = made("a");
    await ticking(plain, (question) => {
      answers.push(question("/v1/auto-wait-post", { wait: plain, notice: fired }),
        question("/v1/auto-wait-follow-up", { wait: plain }), question("/v1/auto-wait-card", { wait: plain, how: "fired" }));
    });
    expect(answers).toEqual([{ posted: true }, null, null]);
  });

  it("says who is alive only to that question, asked with both lists", async () => {
    const answers: unknown[] = [];
    await ticking(full(), () => {}, {}, (question) => {
      answers.push(question("/v1/auto-wait-post", { waits: [], bots: [] }), question("/v1/auto-wait-alive", { bots: [] }),
        question("/v1/auto-wait-alive", { waits: [] }), question("/v1/auto-wait-alive", { waits: [], bots: [] }));
    });
    expect(answers).toEqual([null, null, null, { alive: [], busy: [] }]);
  });

  it("settles a cancelled card only when asked for a card", async () => {
    const answers: unknown[] = [];
    const { waits, state, reply, calls } = await started([full()]);
    state.script.set("cancel", (_body, question) => {
      answers.push(question("/v1/auto-wait-post", { wait: full(), how: "cancelled" }), question("/v1/auto-wait-follow-up", { wait: full(), how: "cancelled" }));
      return reply({ result: null });
    });
    await waits.cancel("a", "b1");
    expect([answers, calls]).toEqual([[null, null], []]);
  });

  it("shows a card only when asked for one, and none for a wait without a follow-up", async () => {
    const answers: unknown[] = [];
    const { waits, state, reply, calls } = await started();
    state.script.set("create", (body, question) => {
      const wait = made("n", { label: "l", condition: body.condition, ...(body.input.followUp ? { followUp: "go" } : {}) });
      answers.push(question(body.input.followUp ? "/v1/auto-wait-card" : "/v1/auto-wait-show-card", { wait }));
      return reply({ result: { state: "created", wait } });
    });
    const asked = { botId: "b1", threadId: "t1", label: "l", condition: { kind: "file_exists" as const, path: "/f" } };
    await waits.create(asked);
    await waits.create({ ...asked, followUp: "go" });
    expect([answers, calls]).toEqual([[null, null], []]);
  });

  it("refuses a reply that names no boot", async () => {
    const { waits, state } = await started([made("a")]);
    state.script.set("cancel", () => ({ waits: [], poke: false }));
    await expect(waits.cancel("a", "b1")).rejects.toThrow("cannot be read");
    expect(waits.all()).toHaveLength(1);
  });

  it("takes from a failure no status but an error's", () => {
    const status = (given: unknown) => (appFailure({ message: "m", status: given }) as { status?: number }).status;
    expect([200, 399, 400, 599, 600, 500.5, "503"].map(status)).toEqual([undefined, undefined, 400, 599, undefined, undefined, undefined]);
  });

  it("answers 503 for a new wait, a list and a cancel while the app cannot read the file", async () => {
    const fake = app();
    const unreadable = { boot: "boot-1", waits: [], poke: false, unreadable: true };
    fake.state.script.set("load", () => unreadable);
    const waits = new AppWaits({ ...callbacks().options, link: fake.link });
    clients.push(waits);
    await idle();
    const refused = { status: 503, message: UNREADABLE_WAITS };
    expect(() => waits.list("b1")).toThrow(UNREADABLE_WAITS);
    await expect(waits.create({ botId: "b1", threadId: "t1", label: "l", condition: { kind: "file_exists", path: "/f" } })).rejects.toMatchObject(refused);
    await expect(waits.cancel("a", "b1")).rejects.toMatchObject(refused);
    expect(fake.state.sent).toEqual(["load"]);
  });

  it("drops a kept removal after five tries while the app runs and does not answer", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { waits, state } = await started([made("a")]);
    state.script.set("remove-bot", () => { throw new Error("no answer"); });
    vi.useFakeTimers();
    waits.removeForBot("b1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.sent.filter((op) => op === "remove-bot")).toHaveLength(5);
    vi.useRealTimers();
    logged.mockRestore();
  });

  it("keeps nothing asked of it after the server's stop", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { waits, state } = await started([made("a")]);
    await waits.close();
    waits.removeForBot("b1");
    await idle();
    expect(state.sent).toEqual(["load"]);
    expect(logged.mock.calls.map(([line]) => line)).toEqual(["automations: could not remove deleted bot b1's waits yet"]);
    logged.mockRestore();
  });

  it("takes from the socket no reply that is not a 200, or is too long", async () => {
    const dir = mkdtempSync("/tmp/omb-wait-link-");
    let answer = { status: 200, body: "{}" };
    const server = createServer((req, res) => { req.resume(); res.writeHead(answer.status); res.end(answer.body); });
    await new Promise<void>((done) => server.listen(join(dir, "app.sock"), done));
    const link = sidecarWaitsLink({
      sidecar: { status: () => "ready", socketPath: () => join(dir, "app.sock"), signInternal: () => "signed", onReady: () => {} },
      inflight: new Map(), to: { path: "/internal/auto-wait", group: AUTOMATION_WAITS_GROUP, questions: "waitQuestion", replyMax: 16 },
    });
    const send = () => link.send("load", {}, () => null);
    try {
      expect(await send()).toEqual({});
      answer = { status: 500, body: "{}" };
      await expect(send()).rejects.toThrow("refused load: 500");
      answer = { status: 200, body: JSON.stringify({ words: "more than sixteen bytes" }) };
      await expect(send()).rejects.toThrow("too long");
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
