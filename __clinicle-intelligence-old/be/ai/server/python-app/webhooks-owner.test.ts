// Slice 7e's client of the Python owner (webhooks-owner.ts) over a scripted app: what is refused while the app is down
// and what is kept, what reaches the app (no secret, no payload, no held value), what it may ask and when, a room post's
// record, and the callers (the receiver, the routes, chat requests, moves, bot deletion). Parity with the TypeScript
// manager over the real Python owner is be/app/tests/crosslang/test_webhooks_parity.py.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { tieAutomationsToBots } from "../bot-automations.ts";
import { MOVE_AUTOMATIONS_UNAVAILABLE, switchAutomationsOff } from "../move-freeze.ts";
import { createWebhookRoutes } from "../routes/webhooks.ts";
import { addressFor } from "../webhook-address.ts";
import { createWebhookIngressHandler } from "../webhook-ingress.ts";
import { WebhookRequestService } from "../webhook-requests.ts";
import { hashSecret, sealSecret, WebhookManager, type StoredWebhookTrigger, type WebhookManagerOptions } from "../webhooks.ts";
import { activeGroups, AUTOMATION_WEBHOOKS_GROUP, PYTHON_ROUTE_GROUPS, webhooksOwnerOf } from "./groups.ts";
import { HOST_HEADER, signHostRequest, startPythonHost, type InflightRequest, type PythonHost } from "./host.ts";
import { createPythonApp } from "./index.ts";
import type { WaitQuestion, WaitsLink } from "./waits-owner.ts";
import { AppWebhooks, createWebhooks, DELIVERY_ID_HOLDS_SECRET, WEBHOOK_HOLDS_SECRET, WEBHOOKS_QUEUE_MAX } from "./webhooks-owner.ts";

const NOW = 1_700_000_000_000;
const UNAVAILABLE = { status: 503, message: "The Python app is not running." };
const SECRET = `whsec_${"s".repeat(43)}`;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-webhooks-owner-")); });

const hook = (id: string, over: Partial<StoredWebhookTrigger> = {}): StoredWebhookTrigger => ({
  id, endpointId: `wh_${id}`, name: `name ${id}`, prompt: `do ${id}`, botId: "b1", runOn: "maus", enabled: true,
  verificationPending: false, createdAt: NOW, updatedAt: NOW, deliveryCount: 0, secretHash: hashSecret(SECRET), ...over,
});

type Script = (body: any, question: WaitQuestion) => object | Promise<object>;

/** An app that answers each operation from `script`, else with its records unchanged. */
function app(webhooks: StoredWebhookTrigger[] = []) {
  const state = { up: true, webhooks, sent: [] as string[], bodies: [] as any[], script: new Map<string, Script>() };
  let listeners: Array<() => void> = [];
  const reply = (extra: object = {}) => ({ webhooks: structuredClone(state.webhooks), unreadable: false, frames: [], ...extra });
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

function callbacks(over: Partial<WebhookManagerOptions> = {}) {
  const calls: unknown[][] = [];
  const options: WebhookManagerOptions = {
    file: join(dir, "webhooks.json"),
    now: () => NOW + 10_000,
    emit: (event) => { calls.push(["emit", event]); },
    botState: () => "ready",
    enqueue: (input) => { calls.push(["enqueue", input]); return { id: "run-1" }; },
    findRun: () => null,
    pendingRuns: () => 0,
    cancelQueued: (id, message) => { calls.push(["cancelQueued", id, message]); },
    post: (...args) => { calls.push(["post", ...args]); },
    resolvePostThread: () => "thread-1",
    roomMember: () => ({ ok: true }),
    roomPost: async () => ({ posted: true, attachments: 0, threadId: "room-thread" }),
    ...over,
  };
  return { calls, options };
}

const clients: AppWebhooks[] = [];
afterEach(async () => { vi.useRealTimers(); for (const client of clients.splice(0)) await client.close(); rmSync(dir, { recursive: true, force: true }); });

const idle = () => new Promise((done) => setTimeout(done, 40));

async function started(webhooks: StoredWebhookTrigger[] = [], over: Partial<WebhookManagerOptions> = {}) {
  const fake = app(webhooks);
  const { calls, options } = callbacks(over);
  const client = new AppWebhooks({ ...options, link: fake.link });
  clients.push(client);
  await vi.waitFor(() => expect(fake.state.sent).toEqual(["load"]));
  await idle();
  return { ...fake, client, calls, options };
}

const event = { payload: { action: "opened" }, contentType: "application/json", eventName: "issues", userAgent: "sender-agent", deliveryId: "d1" };

async function served(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("who owns the webhooks", () => {
  it("is the app only while its group is on, which forwards no route", () => {
    expect(webhooksOwnerOf(activeGroups([]).groups)).toBe("here");
    expect(webhooksOwnerOf(activeGroups(["automation-read", "automation-waits"]).groups)).toBe("here");
    expect(webhooksOwnerOf(activeGroups([AUTOMATION_WEBHOOKS_GROUP]).groups)).toBe("app");
    const group = PYTHON_ROUTE_GROUPS.find((candidate) => candidate.name === AUTOMATION_WEBHOOKS_GROUP)!;
    for (const path of ["/api/webhooks", "/api/webhooks/x", "/hooks/wh_x", "/internal/auto-hook/load"]) {
      for (const method of ["GET", "POST", "PATCH", "DELETE"]) expect(group.matches(method, path)).toBe(false);
    }
  });

  it("stays this server's manager with the app off, or on without the group", async () => {
    for (const env of [{}, { OMB_PYTHON_ROUTES: AUTOMATION_WEBHOOKS_GROUP }]) {
      const python = createPythonApp({ dataDir: dir, env, log: () => {} });
      expect([python.webhooksOwner, python.webhooksLink]).toEqual(["here", null]);
      expect(createWebhooks(python, callbacks().options)).toBeInstanceOf(WebhookManager);
      await python.close();
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("while the app is down", () => {
  it("refuses deliveries and changes with 503 and calls nothing", async () => {
    const { client, down, state, calls } = await started([hook("a")]);
    down();
    expect(() => client.authorize("wh_a", SECRET)).toThrow(UNAVAILABLE.message);
    await expect(client.receive("wh_a", SECRET, event)).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.create({ name: "n", prompt: "", botId: "b1" })).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.update("a", { enabled: false })).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.remove("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.restore("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.rotateSecret("a")).rejects.toMatchObject(UNAVAILABLE);
    await expect(client.test("a")).rejects.toMatchObject(UNAVAILABLE);
    client.recordRejected("wh_a", 400, "bad");
    client.recordUnauthorized("wh_a");
    await idle();
    expect([state.sent, calls]).toEqual([["load"], []]);
    // The copy still answers the readers that only list.
    expect(client.list().map((one) => one.id)).toEqual(["a"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("answers the receiver and the routes 503, never 401 from a copy it cannot trust", async () => {
    const { client, down } = await started([hook("a")]);
    down();
    const url = await served(createServer(createWebhookIngressHandler(client)));
    for (const secret of [SECRET, "wrong"]) {
      const answer = await fetch(`${url}/hooks/wh_a/${secret}`, { method: "POST", body: "x" });
      expect([answer.status, await answer.json()]).toEqual([503, { error: UNAVAILABLE.message }]);
    }
    const route = createWebhookRoutes({ webhooks: client, ingress: () => ({ available: true, baseUrl: "http://x" }), visible: () => ({ everything: true, bot: () => true, group: () => true }) });
    for (const [method, path] of [["GET", "/api/webhooks"], ["POST", "/api/webhooks"], ["GET", "/api/webhooks/a/address"], ["DELETE", "/api/webhooks/a"]]) {
      await expect(route({ method, path, json: vi.fn(), readBody: async () => ({}) } as never)).rejects.toMatchObject(UNAVAILABLE);
    }
  });

  it("has the receiver's 400 and 413 recorded once: here for a refusal made here, by the app for its own", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const { client, state, reply } = await started([hook("a")]);
      const url = await served(createServer(createWebhookIngressHandler(client)));
      const send = (id: string) => fetch(`${url}/hooks/wh_a/${SECRET}`, { method: "POST", headers: { "idempotency-key": id }, body: "x" });
      // Never sent to the app as a delivery, so recorded from here.
      expect((await send("hunter2 swordfish")).status).toBe(400);
      await idle();
      expect(state.sent).toEqual(["load", "rejected"]);
      expect(state.bodies.at(-1)).toMatchObject({ id: "a", status: 400, reason: DELIVERY_ID_HOLDS_SECRET, event: { deliveryId: "***" } });
      expect(state.bodies.at(-1).event).not.toHaveProperty("preview");
      // The app records what it refuses.
      state.script.set("deliver", () => reply({ failed: { message: "too big", status: 413 } }));
      expect((await send("d2")).status).toBe(413);
      await idle();
      expect(state.sent).toEqual(["load", "rejected", "deliver"]);
    } finally {
      remove();
    }
  });

  it("keeps a bot's removal and sends it to the next app, after the records are read again", async () => {
    const { client, down, up, state } = await started([hook("a")]);
    down();
    client.removeForBot("b1");
    await idle();
    expect(state.sent).toEqual(["load"]);
    up();
    await idle();
    expect(state.sent).toEqual(["load", "load", "remove-bot"]);
  });

  it("refuses a move's switching off while the app is down, and keeps none of it for later", async () => {
    const { client, down, up, state } = await started([hook("a"), hook("b", { enabled: false }), hook("c")]);
    const none = { routines: () => null, calls: () => null, webhooks: () => client, appEvents: () => null, waits: () => null };
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    down();
    await expect(client.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    await expect(switchAutomationsOff(none)).rejects.toMatchObject({ status: 503, message: MOVE_AUTOMATIONS_UNAVAILABLE });
    // A move that names no webhook has nothing to wait for here.
    expect(await switchAutomationsOff(none, new Set(["routine:r"]))).toEqual([]);
    up();
    await idle();
    expect(state.sent).toEqual(["load", "load"]);
    warned.mockRestore();
  });

  it("refuses a move's switching off before the records are read, and one that got no answer", async () => {
    const fake = app([hook("a")]);
    fake.state.script.set("load", () => { throw new Error("not yet"); });
    const unread = new AppWebhooks({ ...callbacks().options, link: fake.link });
    clients.push(unread);
    await expect(unread.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    const { client, down, up, state } = await started([hook("a")]);
    state.script.set("update", () => { down(); throw new Error("cut off"); });
    await expect(client.switchOff(undefined)).rejects.toMatchObject(UNAVAILABLE);
    up();
    await idle();
    expect(state.sent).toEqual(["load", "update", "load"]);
  });

  it("names what a move switched off, only those asked for", async () => {
    const { client, state } = await started([hook("a"), hook("b")]);
    const none = { routines: () => null, calls: () => null, webhooks: () => client, appEvents: () => null, waits: () => null };
    expect(await switchAutomationsOff(none, new Set(["webhook:b"]))).toEqual(["webhook:b"]);
    expect(state.sent).toEqual(["load", "update"]);
  });

  it("removes the webhooks of bots already gone once they are loaded, before anything asked since", async () => {
    const fake = app([hook("a", { botId: "gone" }), hook("b"), hook("c", { botId: "gone too" })]);
    const client = new AppWebhooks({ ...callbacks().options, link: fake.link });
    clients.push(client);
    const store = { bots: [{ id: "b1" }], bot: (id: string) => (id === "b1" ? {} : null), onChange: () => {} };
    tieAutomationsToBots(store, { routines: { removeForBot: () => 0, listRoutines: () => [], listRuns: () => [] } as never, webhooks: client });
    client.removeForBot("later");
    await idle();
    expect(fake.state.bodies.slice(1)).toEqual([{ botId: "gone" }, { botId: "gone too" }, { botId: "later" }]);
  });
});

describe("what reaches the app", () => {
  it("is the preview and two headers of a delivery: no secret, payload, sender or prompt", async () => {
    const { client, state } = await started([hook("a", { prompt: "instructions" })]);
    await client.receive("wh_a", SECRET, { ...event, payload: { action: "opened", echo: `url /hooks/wh_a/${SECRET}` } });
    const body = state.bodies.at(-1);
    expect(Object.keys(body).sort()).toEqual(["again", "byPerson", "canRoom", "endpointId", "event", "filter", "freshId", "id", "inFlight", "now", "requested"]);
    expect(Object.keys(body.event).sort()).toEqual(["contentType", "deliveryId", "eventName", "preview"]);
    const wire = JSON.stringify(state.bodies);
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain("sender-agent");
    expect(wire).not.toContain("instructions");
    expect(body.event.preview).toContain("[webhook secret]");
  });

  it("sends a new webhook's hash and seal, never its secret, and hands the caller the secret", async () => {
    const { client, state, reply } = await started();
    state.script.set("create", (body) => { const { secretHash: _h, sealedSecret: _s, ...shown } = body.record; state.webhooks = [body.record]; return reply({ result: shown }); });
    const made = await client.create({ name: "n", prompt: "p", botId: "b1" });
    expect(made.secret).toMatch(/^whsec_/);
    expect(JSON.stringify(state.bodies)).not.toContain(made.secret);
    expect(state.bodies.at(-1).record.secretHash).toBe(hashSecret(made.secret));
    expect(client.authorize(made.webhook.endpointId, made.secret)).toBe(true);
    expect(client.currentSecret(made.webhook.id, false)).toMatchObject({ secret: made.secret });
  });

  it("holds no held secret in a preview, a name, a reason or a definition", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const { client, state, calls, reply } = await started([hook("a")]);
      // Whole, across the preview's cut, and made by joining the spaces.
      for (const note of ["hunter2 swordfish", `${"x".repeat(1_990)} hunter2 swordfish`, "hunter2 \n swordfish"]) {
        await client.receive("wh_a", SECRET, { ...event, payload: note, eventName: "hunter2 swordfish", contentType: "hunter2 swordfish" });
      }
      state.script.set("deliver", (_body, question) => { question("/v1/auto-hook-enqueue", {}); return reply({ failed: { message: "x", question: true } }); });
      const failing = new Error("no routine for hunter2 swordfish");
      calls.length = 0;
      await expect(client.receive("wh_a", SECRET, { ...event, deliveryId: "hunter2 swordfish" })).rejects.toThrow(DELIVERY_ID_HOLDS_SECRET);
      client.recordRejected("wh_a", 400, failing.message);
      for (const input of [{ name: "hunter2 swordfish" }, { prompt: "use hunter2 swordfish" }, { eventTypes: ["hunter2 swordfish"] }, { payloadFilter: { "hunter2 swordfish": "v" } }, { payloadFilter: { field: "hunter2 swordfish" } }]) {
        await expect(client.create({ name: "n", prompt: "", botId: "b1", ...input } as never)).rejects.toMatchObject({ status: 400, message: WEBHOOK_HOLDS_SECRET });
        await expect(client.update("a", input as never)).rejects.toMatchObject({ status: 400, message: WEBHOOK_HOLDS_SECRET });
      }
      await idle();
      // Refused before anything was sent.
      expect(state.sent.filter((op) => op === "create" || op === "update")).toEqual([]);
      expect(JSON.stringify(state.bodies)).not.toMatch(/swordfish|hunter2/);
      // A webhook secret a sender wrote is masked too, wherever it came, and refused as an id.
      const written = `whsec_${"w".repeat(43)}`;
      state.script.delete("deliver");
      await client.receive("wh_a", SECRET, { ...event, eventName: written, contentType: written, payload: { written } });
      client.recordRejected("wh_a", 400, written, { eventName: written, deliveryId: written });
      await expect(client.receive("wh_a", SECRET, { ...event, deliveryId: `x ${written}` })).rejects.toThrow(DELIVERY_ID_HOLDS_SECRET);
      await idle();
      expect(JSON.stringify(state.bodies)).not.toContain("wwwww");
    } finally {
      remove();
    }
  });

  it("hides a whole header or preview that holds a percent-encoded secret", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const { client, state } = await started([hook("a")]);
      const written = `whsec_${"w".repeat(43)}`.replace("_", "%5F");
      await client.receive("wh_a", SECRET, { ...event, eventName: written, contentType: "hunter2%20swordfish", payload: { url: `/hooks/x/${written}` } });
      client.recordRejected("wh_a", 400, `no routine at ${written}`);
      await idle();
      expect(state.bodies.find((body) => body.event?.preview !== undefined).event).toMatchObject({ eventName: "••••••", contentType: "••••••", preview: "••••••" });
      expect(state.bodies.at(-1).reason).toBe("••••••");
      expect(JSON.stringify(state.bodies)).not.toMatch(/wwwww|swordfish/);
    } finally {
      remove();
    }
  });

  it("takes no new definition holding a webhook secret, however it is written", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const { client, state } = await started([hook("a")]);
      const written = `whsec_${"w".repeat(43)}`;
      const encoded = written.replace("_", "%5F");
      const words = [
        `forward to /hooks/wh_x/${written}`, `%ZZ /hooks/wh_x/${encoded}`, encoded.replace("%", "%25"),
        "%ZZ %68unter2%20swordfish", "%2568unter2%2520swordfish",
      ];
      const inputs = [
        ...words.map((prompt) => ({ prompt })), { name: written }, { eventTypes: [written] },
        { payloadFilter: { [written]: "v" } }, { payloadFilter: { field: written } },
        // Cut by the name's limit: its start would cross.
        { name: `${"x".repeat(60)} ${written}` }, { name: `${"x".repeat(70)} hunter2 swordfish` },
      ];
      for (const input of inputs) {
        await expect(client.create({ name: "n", prompt: "", botId: "b1", ...input } as never)).rejects.toMatchObject({ status: 400, message: WEBHOOK_HOLDS_SECRET });
        await expect(client.update("a", input as never)).rejects.toMatchObject({ status: 400, message: WEBHOOK_HOLDS_SECRET });
        await expect(client.adopt({ ...hook("new"), ...input } as never)).rejects.toMatchObject({ status: 400, message: WEBHOOK_HOLDS_SECRET });
      }
      await idle();
      expect(state.sent).toEqual(["load"]);
    } finally {
      remove();
    }
  });

  it("can still switch off a webhook whose stored words were held afterwards", async () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter2 swordfish").join("***"));
    try {
      const { client, state } = await started([hook("a", { prompt: "hunter2 swordfish" })]);
      await client.update("a", { enabled: false });
      expect(state.bodies.at(-1).patch.assign.enabled).toBe(false);
      await client.update("a", { enabled: true, prompt: "hunter2 swordfish" });
      expect(state.bodies.at(-1).patch.assign.enabled).toBe(true);
    } finally {
      remove();
    }
  });
});

describe("what the app may ask", () => {
  it("each question of the delivery in flight once, answered from this server's own event and copy", async () => {
    const answers: unknown[] = [];
    const { client, state, reply, calls } = await started([hook("a")]);
    state.script.set("deliver", (_body, question) => {
      const lie = { webhookId: "other", botId: "b9", deliveryId: "z", prompt: "steal", threadId: "t9", text: "x" };
      for (const name of ["bot-state", "bot-state", "find-run", "pending-runs", "resolve-thread", "post", "enqueue", "enqueue", "cancel-queued", "constructor", "state"]) {
        answers.push(question(`/v1/auto-hook-${name}`, lie));
      }
      answers.push(question("/v1/auto-wait-post", lie));
      return reply({ result: { runId: "run-1", deliveryId: "d1", duplicate: false } });
    });
    await client.receive("wh_a", SECRET, event);
    expect(answers).toEqual([{ state: "ready" }, null, { run: null }, { pending: 0 }, null, null, { run: "run-1" }, null, null, null, null, null]);
    expect(calls.map((call) => call[0])).toEqual(["enqueue"]);
    expect(calls[0]![1]).toMatchObject({ webhookId: "a", botId: "b1", deliveryId: "d1", webhookName: "name a" });
    expect((calls[0]![1] as { prompt: string }).prompt).toContain("do a");
  });

  it("posts only to the thread this server resolved, and enqueues nothing for a chat webhook", async () => {
    const answers: unknown[] = [];
    const { client, state, reply, calls } = await started([hook("a", { delivery: "post" })]);
    state.script.set("deliver", (_body, question) => {
      for (const name of ["post", "enqueue", "resolve-thread", "post", "post"]) answers.push(question(`/v1/auto-hook-${name}`, { threadId: "t9" }));
      return reply({ result: { deliveryId: "d1", duplicate: false } });
    });
    await client.receive("wh_a", SECRET, { ...event, payload: { text: "hello" } });
    expect(answers).toEqual([null, null, { threadId: "thread-1" }, {}, null]);
    expect(calls).toEqual([["post", "b1", "thread-1", "hello"]]);
  });

  it("posts a chat message once though the app lost the delivery's record before saving it", async () => {
    const { client, state, reply, calls } = await started([hook("a", { delivery: "post" })]);
    const answers: unknown[] = [];
    let end: () => object = () => { throw new Error("the app died"); };
    state.script.set("deliver", (_body, question) => {
      question("/v1/auto-hook-resolve-thread", {});
      answers.push(question("/v1/auto-hook-post", {}));
      return end();
    });
    const send = (deliveryId?: string) => client.receive("wh_a", SECRET, { ...event, payload: { text: "hello" }, deliveryId });
    const posted = () => calls.filter((call) => call[0] === "post").length;
    await expect(send("d1")).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    // Its record's save fails, and the app may die before another save writes it.
    end = () => reply({ failed: { message: "disk", code: "EACCES" } });
    await expect(send("d1")).rejects.toThrow("disk");
    end = () => reply({ result: { deliveryId: "d1", duplicate: false } });
    await send("d1");
    expect([posted(), answers]).toEqual([1, [{}, {}, {}]]);
    // Recorded: the app is the judge of a duplicate again (its webhook deleted and restored, say).
    await send("d1");
    expect(posted()).toBe(2);
    // Another id, or none, is another message.
    await send("d2");
    await send(undefined);
    await send(undefined);
    expect(posted()).toBe(5);
    // Nothing without an id is remembered, a lost reply included.
    end = () => { throw new Error("the app died"); };
    await expect(send(undefined)).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    await expect(send(undefined)).rejects.toMatchObject(UNAVAILABLE);
    expect(posted()).toBe(7);
  });

  it("posts again a chat message whose first post failed", async () => {
    let fail = true;
    const posts: string[] = [];
    const { client, state, reply } = await started([hook("a", { delivery: "post" })], { post: () => { if (fail) throw new Error("no chat"); posts.push("posted"); } });
    state.script.set("deliver", (_body, question) => {
      question("/v1/auto-hook-resolve-thread", {});
      question("/v1/auto-hook-post", {});
      if (fail) return reply({ failed: { message: "no chat", question: true } });
      return reply({ result: { deliveryId: "d1", duplicate: false } });
    });
    await expect(client.receive("wh_a", SECRET, event)).rejects.toThrow("no chat");
    fail = false;
    await client.receive("wh_a", SECRET, event);
    expect(posts).toEqual(["posted"]);
  });

  it("cancels only the runs of the webhook, or the bot, being changed", async () => {
    const answers: unknown[] = [];
    const { client, state, reply, calls } = await started([hook("a"), hook("b", { botId: "b2" }), hook("c")]);
    const ask = (_body: unknown, question: WaitQuestion) => {
      for (const webhookId of ["a", "a", "b", "c", "nope"]) answers.push(question("/v1/auto-hook-cancel-queued", { webhookId }));
      answers.push(question("/v1/auto-hook-enqueue", {}));
      return reply();
    };
    state.script.set("remove", ask);
    state.script.set("remove-bot", ask);
    await client.remove("a");
    expect(answers.splice(0)).toEqual([{}, null, null, null, null, null]);
    client.removeForBot("b1");
    await idle();
    expect(answers).toEqual([{}, null, null, {}, null, null]);
    expect(calls.map((call) => call[1])).toEqual(["a", "a", "c"]);
  });

  it("cancels once for each record of an id a hand-edited file holds twice", async () => {
    const answers: unknown[] = [];
    const { client, state, reply } = await started([hook("a"), hook("a")]);
    state.script.set("remove-bot", (_body, question) => {
      for (let at = 0; at < 3; at++) answers.push(question("/v1/auto-hook-cancel-queued", { webhookId: "a" }));
      return reply();
    });
    client.removeForBot("b1");
    await idle();
    expect(answers).toEqual([{}, {}, null]);
  });

  it("cancels a removed bot's webhook though another bot's record, first in the file, holds the same id", async () => {
    const answers: unknown[] = [];
    const { client, state, reply, calls } = await started([hook("a", { botId: "b2" }), hook("a", { endpointId: "wh_a2" })]);
    state.script.set("remove-bot", (_body, question) => { answers.push(question("/v1/auto-hook-cancel-queued", { webhookId: "a" })); return reply(); });
    client.removeForBot("b1");
    await idle();
    expect(answers).toEqual([{}]);
    expect(calls.filter((call) => call[0] === "cancelQueued")).toEqual([["cancelQueued", "a", "The assigned MAUS was deleted"]]);
  });

  it("throws what a callback threw, and tells the app only its status and scrubbed words", async () => {
    const gone = Object.assign(new Error("The assigned MAUS no longer exists"), { status: 410 });
    const { client, state, reply } = await started([hook("a")], { enqueue: () => { throw gone; } });
    let told: unknown;
    state.script.set("deliver", (_body, question) => { told = question("/v1/auto-hook-enqueue", {}); return reply({ failed: { message: gone.message, status: 410, question: true } }); });
    await expect(client.receive("wh_a", SECRET, event)).rejects.toBe(gone);
    expect(told).toEqual({ threw: { message: gone.message, status: 410 } });
  });
});

describe("the records", () => {
  it("are refused if the app sends one the file's schema would not take, and read again", async () => {
    const { client, state, reply } = await started([hook("a")]);
    state.script.set("update", () => ({ ...reply(), webhooks: [{ ...hook("a"), secretHash: "no" }] }));
    await expect(client.update("a", { name: "n" })).rejects.toMatchObject(UNAVAILABLE);
    await idle();
    expect(state.sent).toEqual(["load", "update", "load"]);
    expect(client.authorize("wh_a", SECRET)).toBe(true);
  });

  it("are refused if a secret's hash comes back on another webhook or address, and read again", async () => {
    const other = `whsec_${"o".repeat(43)}`;
    const held = [hook("a"), hook("b", { secretHash: hashSecret(other) })];
    const [a, b] = held as [StoredWebhookTrigger, StoredWebhookTrigger];
    const swaps = [
      [{ ...a, secretHash: b.secretHash }, { ...b, secretHash: a.secretHash }],
      [{ ...a, endpointId: b.endpointId }, { ...b, endpointId: a.endpointId }],
    ];
    for (const swapped of swaps) {
      const { client, state } = await started(structuredClone(held));
      state.script.set("update", () => { state.webhooks = structuredClone(swapped); return { webhooks: swapped, unreadable: false, frames: [], result: {} }; });
      await expect(client.update("a", { name: "n" })).rejects.toMatchObject(UNAVAILABLE);
      await idle();
      // The reload brings the swap too, and is refused as well: the copy from before it stands.
      expect([client.authorize("wh_a", SECRET), client.authorize("wh_a", other), client.authorize("wh_b", other)]).toEqual([true, false, true]);
      state.webhooks = structuredClone(held);
      state.script.delete("update");
      await vi.waitFor(() => expect(client.update("b", { name: "n" })).resolves.toBeDefined(), { timeout: 5_000 });
    }
  });

  it("are refused if a secret this server just made comes back on another webhook, and taken on its own", async () => {
    const { client, state, reply } = await started([hook("a"), hook("b", { secretHash: hashSecret("whsec_b") })]);
    state.script.set("rotate", (body) => reply({ webhooks: [state.webhooks[0], { ...state.webhooks[1]!, secretHash: body.secretHash }], result: {} }));
    await expect(client.rotateSecret("a")).rejects.toMatchObject(UNAVAILABLE);
    state.script.set("create", (body) => reply({ webhooks: [{ ...state.webhooks[0]!, secretHash: body.record.secretHash }, state.webhooks[1]], result: {} }));
    await expect(client.create({ name: "n", prompt: "p", botId: "b1" })).rejects.toMatchObject(UNAVAILABLE);
    state.script.delete("create");
    state.script.set("rotate", (body) => { Object.assign(state.webhooks[0]!, { secretHash: body.secretHash, sealedSecret: body.sealedSecret }); return reply({ result: {} }); });
    const rotated = (await client.rotateSecret("a"))!;
    expect(client.authorize("wh_a", rotated.secret)).toBe(true);
    // A webhook removed before this server started, brought back: nothing is known against it.
    state.script.set("restore", () => { state.webhooks.push(hook("old", { secretHash: hashSecret("whsec_old") })); return reply({ result: {} }); });
    await expect(client.restore("old")).resolves.toMatchObject({ id: "old" });
  });

  it("keep the newest 2,000 attempts as the app's frames add them, and drop a deleted webhook's", async () => {
    const { client, state, reply } = await started([hook("a")]);
    const attempt = (id: number, webhookId = "a") => ({ id: `n${id}`, webhookId, receivedAt: NOW, outcome: "accepted", statusCode: 202 });
    state.script.set("update", () => reply({ frames: Array.from({ length: 2_001 }, (_, at) => ({ kind: "webhook.attempt", attempt: attempt(at, at === 2_000 ? "b" : "a") })), result: {} }));
    await client.update("a", { name: "n" });
    expect([client.listAttempts().length, client.listAttempts()[0]!.id]).toEqual([2_000, "n1"]);
    state.script.set("update", () => reply({ frames: [{ kind: "webhook.deleted", webhookId: "a" }], result: {} }));
    await client.update("a", { name: "n" });
    expect(client.listAttempts().map((one) => one.id)).toEqual(["n2000"]);
  });

  it("tell the clients of each frame without the hash or the seal", async () => {
    const { client, state, reply, calls } = await started([hook("a", sealSecret(join(dir, "webhooks.json"), SECRET))]);
    state.script.set("update", () => reply({ frames: [{ kind: "webhook", webhook: state.webhooks[0] }], result: {} }));
    await client.update("a", { name: "n" });
    expect(JSON.stringify(calls)).not.toMatch(/secretHash|sealedSecret/);
    expect(calls).toHaveLength(1);
  });

  it("answer every change with this server's own copy, never the app's own words", async () => {
    const { client, state, reply, calls } = await started([hook("a")]);
    const extra = { secret: "app words", sealedSecret: "c2VhbA==" };
    const leaky = () => {
      state.webhooks = state.webhooks.map((one) => ({ ...one, ...extra }));
      return reply({ result: { ...state.webhooks[0], name: "app words", secretHash: "x", extra: "app words" }, frames: [{ kind: "webhook", webhook: state.webhooks[0] }] });
    };
    for (const op of ["update", "restore", "rotate", "adopt"]) state.script.set(op, leaky);
    state.script.set("create", (body) => { state.webhooks = [{ ...body.record, secret: "app words" }, ...state.webhooks]; return reply({ result: { ...body.record, id: "other", name: "app words" } }); });
    const made = await client.create({ name: "n", prompt: "p", botId: "b1" });
    const answers = [
      made.webhook, await client.update("a", { name: "n" }), await client.restore("a"), (await client.rotateSecret("a"))!.webhook,
      await client.adopt({ ...hook("a"), name: "moved" }), client.list(), calls,
    ];
    expect(made.webhook).toMatchObject({ name: "n", prompt: "p" });
    for (const answer of answers) expect(JSON.stringify(answer)).not.toMatch(/app words|secretHash|sealedSecret|"secret"|"extra"/);
    expect(client.list()).toHaveLength(2);
  });

  it("answer 503 for a change the app says it made of a webhook it does not hold", async () => {
    const changes: Array<[string, (client: AppWebhooks) => unknown]> = [
      ["create", (client) => client.create({ name: "n", prompt: "", botId: "b1" })],
      ["adopt", (client) => client.adopt(hook("a"))],
      ["update", (client) => client.update("a", { name: "n" })],
      ["restore", (client) => client.restore("a")],
      ["rotate", (client) => client.rotateSecret("a")],
    ];
    for (const [op, change] of changes) {
      const { client, state, reply } = await started([hook("a")]);
      state.script.set(op, () => ({ ...reply(), webhooks: [], result: { id: "ghost", name: "app words" } }));
      await expect(Promise.resolve(change(client))).rejects.toMatchObject(UNAVAILABLE);
    }
  });

  it("keep of a delivery's answer only what a sender is told", async () => {
    const { client, state, reply } = await started([hook("a"), hook("r", { delivery: "post", groupId: "g1" })]);
    const answered = { runId: "run-1", threadId: "t", deliveryId: "d1", duplicate: false, captured: false, ignored: false };
    state.script.set("deliver", () => reply({ result: { ...answered, prompt: "app words", secretHash: "x" } }));
    expect(await client.receive("wh_a", SECRET, event)).toStrictEqual(answered);
    expect(await client.test("a")).toStrictEqual(answered);
    for (const result of [{ deliveryId: 7, duplicate: false }, { deliveryId: "d1" }, "app words", { ...answered, runId: { a: 1 } }, { room: { deliveryId: "d1" } }]) {
      state.script.set("deliver", () => reply({ result }));
      await expect(client.receive("wh_a", SECRET, event)).rejects.toMatchObject(UNAVAILABLE);
    }
    state.script.set("deliver", () => reply({ result: { room: { deliveryId: "d1" } } }));
    state.script.set("room-done", () => reply({ result: { ...answered, prompt: "app words" } }));
    expect(await client.receive("wh_r", SECRET, event)).toStrictEqual(answered);
  });

  it("take from a failure no code but a file's, and no status but an error's", async () => {
    const { client, state, reply } = await started([hook("a")]);
    state.script.set("update", () => reply({ failed: { message: "m", status: "not-a-status", code: "guarded_busy" } }));
    const refused = await Promise.resolve(client.update("a", { name: "n" })).catch((error: unknown) => error) as Error & { status?: unknown; code?: unknown };
    expect([refused.message, refused.status, refused.code]).toEqual(["m", undefined, undefined]);
    state.script.set("update", () => reply({ failed: { message: "m", status: 429, code: "EACCES" } }));
    await expect(client.update("a", { name: "n" })).rejects.toMatchObject({ message: "m", status: 429, code: "EACCES" });
  });

  it("are checked against the secret again as a delivery is sent", async () => {
    const { client, state, reply } = await started([hook("a")]);
    state.script.set("rotate", () => { state.webhooks = [hook("a", { secretHash: hashSecret("new") })]; return reply({ result: {} }); });
    expect(client.authorize("wh_a", SECRET)).toBe(true);
    const rotated = client.rotateSecret("a");
    const delivered = client.receive("wh_a", SECRET, event);
    await expect(delivered).rejects.toMatchObject({ status: 401 });
    await rotated;
    expect(state.sent).toEqual(["load", "rotate"]);
  });

  it("join wrong secrets that wait into one record, and bound what waits", async () => {
    const { client, state } = await started([hook("a")]);
    for (let at = 0; at < 500; at++) client.recordUnauthorized("wh_a", { deliveryId: `d${at}` });
    const many = Array.from({ length: WEBHOOKS_QUEUE_MAX + 5 }, () => client.receive("wh_a", SECRET, event).then(() => "ok", (error: Error) => error.message));
    const answers = await Promise.all(many);
    expect(answers.filter((answer) => answer !== "ok")).toEqual(Array(6).fill("Webhooks are busy. Retry shortly."));
    await idle();
    const unauthorized = state.bodies.filter((_, at) => state.sent[at] === "unauthorized");
    // The first went at once; the 499 that arrived while it waited are one more.
    expect(unauthorized.map((body) => [body.count, body.event.deliveryId])).toEqual([[1, "d0"], [499, "d499"]]);
  });

  /** A link whose operations wait until `open` is called. */
  function held(fake: ReturnType<typeof app>) {
    const send = fake.link.send;
    let open: () => void = () => {};
    const gate = new Promise<void>((done) => { open = done; });
    fake.link.send = async (op, body, question) => { if (op !== "load") await gate; return send(op, body, question); };
    return () => open();
  }

  it("never refuse or delay the person's own change behind a full queue of outside operations", async () => {
    const context = await started([hook("a"), hook("b")]);
    const { client, state, reply } = context;
    const open = held(context);
    state.script.set("create", (body) => { state.webhooks = [...state.webhooks, body.record]; return reply({ result: {} }); });
    state.script.set("adopt", () => reply({ result: {} }));
    const flood = Array.from({ length: WEBHOOKS_QUEUE_MAX + 2 }, () => Promise.resolve(client.receive("wh_a", SECRET, event)).then(() => "ok", (error: Error) => error.message));
    client.recordRejected("wh_a", 429, "slow down");
    const changes = [
      client.update("a", { enabled: false }), client.remove("b"), client.rotateSecret("a"), client.test("a"),
      client.restore("b"), client.create({ name: "n", prompt: "", botId: "b1" }), client.adopt({ ...hook("a"), name: "moved" }),
    ].map((change) => Promise.resolve(change).then(() => "ok", (error: Error) => error.message));
    client.removeForBot("gone");
    await idle();
    open();
    expect(await Promise.all(changes)).toEqual(Array(changes.length).fill("ok"));
    // One delivery was already on its way and 64 wait; the rest, and the refusal's record, are turned away.
    expect((await Promise.all(flood)).filter((answer) => answer !== "ok")).toEqual(["Webhooks are busy. Retry shortly."]);
    await idle();
    // Every one of the person's goes next, in the order asked, ahead of the deliveries that waited.
    expect(state.sent.slice(0, 11)).toEqual(["load", "deliver", "update", "remove", "rotate", "deliver", "restore", "create", "adopt", "remove-bot", "deliver"]);
    expect(state.bodies[5].byPerson).toBe(true);
    expect(state.sent.filter((op) => op === "deliver")).toHaveLength(WEBHOOKS_QUEUE_MAX + 2);
  });

  it("count only outside operations against the cap", async () => {
    const context = await started([hook("a")]);
    const { client } = context;
    const open = held(context);
    const changes = Array.from({ length: WEBHOOKS_QUEUE_MAX + 3 }, () => client.update("a", { name: "n" }));
    const delivered = Promise.resolve(client.receive("wh_a", SECRET, event)).then(() => "ok", (error: Error) => error.message);
    open();
    await Promise.all(changes);
    expect(await delivered).toBe("ok");
  });

  it("record no wrong secret of a webhook the person removed while the record waited", async () => {
    const context = await started([hook("a")]);
    const { client, state, reply } = context;
    const open = held(context);
    state.script.set("remove", () => { state.webhooks = []; return reply({ result: true }); });
    client.recordRejected("wh_a", 400, "first");
    client.recordUnauthorized("wh_a");
    const removed = client.remove("a");
    open();
    await removed;
    await idle();
    expect(state.sent).toEqual(["load", "rejected", "remove"]);
  });

  it("mint a first address only when asked to and nothing has reached the webhook", async () => {
    const { client, state } = await started([hook("a"), hook("b", { deliveryCount: 1 })]);
    expect(client.currentSecret("a", false)).toMatchObject({ secret: null });
    expect(client.currentSecret("b", true)).toMatchObject({ secret: null });
    const address = addressFor({ from: { id: "b1" } as never, owner: { id: "b1", name: "B" } as never, guestDriven: false, outsideDriven: false }, client, "a", "http://x");
    expect(address).toBeInstanceOf(Promise);
    await address;
    expect(state.sent).toEqual(["load", "rotate"]);
  });
});

describe("a room post", () => {
  const room = () => hook("a", { delivery: "post", groupId: "g1" });

  it("is recorded after it ends, and a retry meanwhile waits for it", async () => {
    let release: () => void = () => {};
    const posts = vi.fn(() => new Promise<{ posted: true; attachments: number; threadId: string }>((done) => { release = () => done({ posted: true, attachments: 2, threadId: "rt" }); }));
    const { client, state, reply } = await started([room()], { roomPost: posts });
    state.script.set("deliver", (body) => reply({ result: posts.mock.calls.length ? { threadId: "rt", deliveryId: body.requested, duplicate: true } : { room: { deliveryId: "d1" } } }));
    state.script.set("room-done", () => reply({ result: { threadId: "rt", deliveryId: "d1", duplicate: false } }));
    const first = client.receive("wh_a", SECRET, event);
    const second = client.receive("wh_a", SECRET, event);
    await idle();
    expect(state.sent).toEqual(["load", "deliver"]);
    release();
    expect(await first).toMatchObject({ duplicate: false });
    expect(await second).toMatchObject({ duplicate: true });
    expect(state.sent).toEqual(["load", "deliver", "room-done", "deliver"]);
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("is recorded ahead of a retry that was already waiting its turn", async () => {
    let release: () => void = () => {};
    const ended = new Promise<{ posted: true; attachments: number; threadId: string }>((done) => { release = () => done({ posted: true, attachments: 0, threadId: "rt" }); });
    const posts = vi.fn(() => ended);
    const { client, state, reply, link } = await started([room(), hook("b")], { roomPost: posts });
    state.script.set("deliver", (body) => reply({ result: body.id === "a" && !state.sent.includes("room-done") ? { room: { deliveryId: "d1" } } : { deliveryId: "d1", duplicate: true } }));
    state.script.set("room-done", () => reply({ result: { deliveryId: "d1", duplicate: false } }));
    const first = client.receive("wh_a", SECRET, event);
    await idle();
    const send = link.send;
    let open: () => void = () => {};
    const gate = new Promise<void>((done) => { open = done; });
    link.send = async (...args) => { await gate; return send(...args); };
    const other = client.receive("wh_b", SECRET, event);
    const retry = client.receive("wh_a", SECRET, event);
    release();
    await idle();
    open();
    await Promise.all([first, other, retry]);
    expect(state.sent).toEqual(["load", "deliver", "deliver", "room-done", "deliver"]);
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("keeps the record of a post made while the app was away, and tells the sender to retry", async () => {
    let release: () => void = () => {};
    const { client, state, reply, down, up } = await started([room()], { roomPost: () => new Promise((done) => { release = () => done({ posted: true, attachments: 0, threadId: "rt" }); }) });
    state.script.set("deliver", () => reply({ result: { room: { deliveryId: "d1" } } }));
    const sent = client.receive("wh_a", SECRET, event);
    await idle();
    down();
    release();
    await expect(sent).rejects.toMatchObject(UNAVAILABLE);
    up();
    await idle();
    expect(state.sent).toEqual(["load", "deliver", "load", "room-done"]);
    expect(state.bodies.at(-1)).toMatchObject({ ok: true, threadId: "rt", deliveryId: "d1" });
  });

  it("throws what the post threw, once it is recorded", async () => {
    const refused = Object.assign(new Error("The voice note could not be made"), { status: 502 });
    const { client, state, reply } = await started([room()], { roomPost: async () => { throw refused; } });
    state.script.set("deliver", () => reply({ result: { room: { deliveryId: "d1" } } }));
    await expect(client.receive("wh_a", SECRET, event)).rejects.toBe(refused);
    expect(state.bodies.at(-1)).toMatchObject({ ok: false, status: 502, message: refused.message });
  });
});

describe("a chat's request", () => {
  const store = () => {
    const messages: Array<{ id: string; card?: any }> = [];
    return { messages, messagesFor: () => messages, appendMessage: (_: string, message: any) => { const made = { id: `m${messages.length}`, ...message }; messages.push(made); return made; }, patchMessage: (_: string, id: string, patch: any) => Object.assign(messages.find((one) => one.id === id)!, patch) };
  };

  it("checks the duplicate and the turn again as the change is sent", async () => {
    const { client, state, reply } = await started();
    state.script.set("create", (body) => { const { secretHash: _h, sealedSecret: _s, ...shown } = body.record; state.webhooks = [body.record, ...state.webhooks]; return reply({ result: shown }); });
    const cards = store();
    const service = new WebhookRequestService({ store: cards, webhooks: client, botName: () => "Bot" });
    const ask = (canCommit?: () => boolean) => service.submit({ botId: "b1", threadId: "t1", operation: { action: "create", webhook: { name: "n", instructions: "i" } }, canCommit });
    const [first, second] = [ask(), ask()];
    await expect(first).resolves.toMatchObject({ state: "applied" });
    await expect(second).rejects.toMatchObject({ status: 409 });
    let live = true;
    // Something ahead of it, so the turn ends while the change waits.
    const ahead = client.rotateSecret(state.webhooks[0]!.id);
    const third = service.submit({ botId: "b1", threadId: "t1", operation: { action: "create", webhook: { name: "other", instructions: "i" } }, canCommit: () => live });
    live = false;
    await expect(third).rejects.toMatchObject({ status: 401 });
    await ahead;
    expect(cards.messages).toHaveLength(1);
  });

  it("undoes through the app, and not what changed while the undo waited", async () => {
    const { client, state, reply } = await started([hook("a")]);
    const cards = store();
    const service = new WebhookRequestService({ store: cards, webhooks: client, botName: () => "Bot" });
    state.script.set("update", (body) => { state.webhooks = [hook("a", { updatedAt: body.patch.assign.updatedAt, enabled: body.patch.assign.enabled })]; return reply({ result: state.webhooks[0] }); });
    const made = await service.submit({ botId: "b1", threadId: "t1", operation: { action: "pause", webhookId: "a" } });
    state.script.set("rotate", () => { state.webhooks = [hook("a", { updatedAt: NOW + 99, enabled: false })]; return reply({ result: {} }); });
    const rotated = client.rotateSecret("a");
    const stale = service.undo({ botId: "b1", threadId: "t1", requestId: made.requestId });
    await rotated;
    await expect(Promise.resolve(stale)).resolves.toMatchObject({ state: "invalid", stale: true });
    expect(state.sent.filter((op) => op === "update")).toHaveLength(1);
  });
});

describe("the host socket", () => {
  const open: PythonHost[] = [];
  afterEach(async () => { await Promise.all(open.splice(0).map((host) => host.close())); });

  it("answers a webhooks question only for the owner's operation in flight, with that operation's answers", async () => {
    const short = mkdtempSync("/tmp/omb-hook-host-");
    const key = randomBytes(32);
    const asked: string[] = [];
    const question = (path: string) => { asked.push(path); return path === "/v1/auto-hook-enqueue" ? { run: "r" } : null; };
    const auth = { kind: "loopback", scopes: ["admin"] } as never;
    const inflight = new Map<string, InflightRequest>([
      ["rid-op", { auth, path: "/internal/auto-hook/deliver", group: AUTOMATION_WEBHOOKS_GROUP, hookQuestion: question }],
      ["rid-wait", { auth, path: "/internal/auto-wait/cancel", group: "automation-waits", hookQuestion: question, waitQuestion: question }],
      ["rid-read", { auth, path: "/api/webhooks", group: "automation-read", hookQuestion: question }],
      ["rid-bare", { auth, path: "/internal/auto-hook/load", group: AUTOMATION_WEBHOOKS_GROUP }],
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
    expect(await ask("rid-op", "/v1/auto-hook-enqueue")).toBe(200);
    expect(await ask("rid-op", "/v1/auto-hook-post")).toBe(403);
    expect(await ask("rid-wait", "/v1/auto-hook-enqueue")).toBe(403);
    expect(await ask("rid-read", "/v1/auto-hook-enqueue")).toBe(403);
    expect(await ask("rid-bare", "/v1/auto-hook-enqueue")).toBe(403);
    expect(await ask("rid-op", "/v1/auto-state")).toBe(403);
    expect(await ask("rid-none", "/v1/auto-hook-enqueue")).toBe(401);
    expect(asked).toEqual(["/v1/auto-hook-enqueue", "/v1/auto-hook-post"]);
    rmSync(short, { recursive: true, force: true });
  });
});
