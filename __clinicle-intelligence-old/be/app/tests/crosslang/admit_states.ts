// Seeded states for the Node server's own WebhookManager, AppTriggerManager and WaitManager, shared by
// test_admit_parity.py's driver (admit_driver.ts) and the contract driver (../contract/admit_shadow_driver.ts).
// Synthetic data only. `runState` sets the given shadow hook for the state's life and calls `after` after each step;
// its transcript (every stub call with what it was given, each result or error, the file after each step) is what the
// shadow must leave unchanged.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AppTrigger } from "../../../ai/shared/app-triggers.ts";
import { BLOCK_OPEN } from "../../../ai/server/app-events.ts";
import type { BrokerEvent } from "../../../ai/server/app-trigger-broker.ts";
import { AppTriggerManager, type AppTriggerManagerOptions } from "../../../ai/server/app-triggers.ts";
import { setShadowHook, type ShadowHook } from "../../../ai/server/shadow-hook.ts";
import { WaitManager, type WaitManagerOptions, type WaitRecord } from "../../../ai/server/waits.ts";
import { WebhookManager, type WebhookEvent, type WebhookManagerOptions } from "../../../ai/server/webhooks.ts";

export interface StateRequest { seed: number }
export type Kind = "webhook" | "app" | "wait";
export interface StateResult { transcript: string[]; secrets: string[] }

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 10, 24, 23, 58, 30);
const BOTS = ["bot-a", "bot-b", "bot-c"];
const ROUTINE_ERRORS = ["Webhook retry history is full; try again later", "The assigned MAUS no longer exists"];

function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
type Gen = ReturnType<typeof generator>;

/** A comparison is shown on the turn after its decision, and never to a hook taken away before then. */
const turnOfTheLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await turnOfTheLoop(); };

function failure(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function transcriber() {
  const lines: string[] = [];
  const log = (...parts: unknown[]) => lines.push(JSON.stringify(parts));
  const outcome = async (label: string, work: () => unknown) => {
    try {
      const value = await work();
      log(label, "ok", value ?? null);
    } catch (error) {
      log(label, "threw", (error as { status?: unknown }).status ?? null, error instanceof Error ? error.message : String(error));
    }
  };
  return { lines, log, outcome };
}

const disk = (log: (...parts: unknown[]) => void, file: string) => {
  try {
    log("file", readFileSync(file, "utf8"));
  } catch {
    log("file", null);
  }
};

const WORDS = ["opened", "Opened", "  OPENED ", "closed", "merged", "Ünïcode", "İstanbul", "ΣΊΣΥΦΟΣ", "ß", "42", "-0", "1e21", "true", "null", ""];
const FIELDS = ["action", "status", "repository.name", "items.0.state", "items.state", "data.tags", "count", "flag", "nil", "1", "a.b.c", "missing", "__proto__", "items.01.state", "items.\u0660.state"];
export const HELD = ["heldsecret-alpha", "subject\":\"re: acme"];

function scalar(g: Gen): unknown {
  const roll = g.next();
  if (roll < 0.45) return g.pick(WORDS);
  if (roll < 0.65) return g.pick([0, 1, 42, -1, 2.5, 1e21, 123456789012, -0]);
  if (roll < 0.8) return g.chance(0.5);
  if (roll < 0.9) return null;
  return `Synthetic note ${g.int(0, 9)}`;
}

function payload(g: Gen, depth = 0): unknown {
  if (depth > 3 || g.chance(0.2)) return scalar(g);
  if (g.chance(0.3)) return Array.from({ length: g.int(0, 4) }, () => payload(g, depth + 1));
  const out: Record<string, unknown> = {};
  if (g.chance(0.4)) out["\u0660"] = { state: g.pick(WORDS) };
  for (const key of ["action", "status", "repository", "items", "data", "count", "flag", "nil", "1", "a", "name", "tags", "state", "b", "c"]) {
    if (g.chance(0.35)) out[key] = payload(g, depth + 1);
  }
  return out;
}

function rawPayload(g: Gen): WebhookEvent["payload"] {
  const roll = g.next();
  if (roll < 0.08) return "plain text body";
  if (roll < 0.11) return { action: g.pick(["opened", "Opened"]), items: [{ state: "x", "\u0660": { state: g.pick(["opened", "closed"]) } }, { "\u0660": { state: "closed" } }] };
  if (roll < 0.14) return JSON.parse(`{"__proto__":{"state":"${g.pick(["opened", "closed"])}"},"action":"${g.pick(WORDS)}"}`) as WebhookEvent["payload"];
  if (roll < 0.2) return Object.fromEntries([["action", g.pick(WORDS)], ["status", "Synthetic form"]]) as WebhookEvent["payload"];
  return payload(g) as WebhookEvent["payload"];
}

function filterOf(g: Gen): Record<string, string> {
  if (g.chance(0.15)) return { action: g.pick([" Opened ", "opened"]), "items.\u0660.state": g.pick(["opened", " OPENED "]) };
  const out: Record<string, string> = {};
  for (let index = g.int(1, 3); index > 0; index -= 1) out[g.pick(FIELDS)] = g.pick(WORDS.filter(Boolean));
  return out;
}

/** `text` under the fields the filters read, so a payload filter of any of them shows it. */
function everywhere(text: string): Record<string, unknown> {
  return { action: text, status: text, count: text, flag: text, nil: text, "1": text, missing: text, items: [{ state: text }], repository: { name: text },
    data: { tags: [text] }, a: { b: { c: text } } };
}

let bytes = 0;
export function seededBytes(size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) out[index] = (bytes = (bytes * 1103515245 + 12345) >>> 0) >>> 16;
  return out;
}
export function resetBytes(): void { bytes = 0; }

export async function runWebhookState(request: StateRequest, index: number, hook: ShadowHook | null, after: () => Promise<void> = async () => {}): Promise<StateResult> {
  const g = generator(request.seed * 1_000_003 + index);
  const dir = mkdtempSync(join(tmpdir(), "omb-admit-wh-"));
  const file = join(dir, "webhooks.json");
  const { lines, log, outcome } = transcriber();
  let now = BASE + g.int(-DAY, DAY);
  const moving = g.chance(0.15);
  const flood = g.chance(0.12);
  const accepted = new Map<string, string>();
  let runs = 0;
  const botStates = Object.fromEntries(BOTS.map((bot) => [bot, flood ? "ready" as const : g.pick(["ready", "ready", "busy", "missing"] as const)]));
  const throwAt = !flood && g.chance(0.04) ? { name: g.pick(["botState", "findRun", "pendingRuns", "emit"] as const), at: g.int(1, 8) } : null;
  let calls = 0;
  const maybeThrow = (name: string) => {
    if (throwAt?.name === name && ++calls === throwAt.at) throw failure(g.pick([500, 503]), `Synthetic ${name} failure`);
  };
  const options: WebhookManagerOptions & { states: typeof botStates } = {
    file, now: () => (moving ? now++ : now), states: botStates,
    botState(botId) { maybeThrow("botState"); const state = !flood && g.chance(0.08) ? g.pick(["ready", "busy", "missing"] as const) : this.states[botId] ?? "missing"; log("botState", botId, state); return state; },
    enqueue: (input) => {
      if (g.chance(0.04)) throw failure(429, ROUTINE_ERRORS[0]!);
      const id = `run-${++runs}`;
      accepted.set(`${input.webhookId}:${input.deliveryId}`, id);
      log("enqueue", input.webhookId, input.deliveryId, input.receivedAt, input.botId, id);
      return { id };
    },
    cancelQueued: (webhookId, message) => log("cancelQueued", webhookId, message),
    post: (botId, threadId) => log("post", botId, threadId),
    resolvePostThread: (trigger) => (g.chance(0.9) ? trigger.resultsThreadId ?? `updates-${trigger.botId}` : undefined),
    roomMember: () => ({ ok: true }),
    roomPost: (trigger) => new Promise((resolve, reject) => {
      log("roomPost", trigger.id);
      const fails = g.chance(0.2);
      setImmediate(() => (fails ? reject(failure(502, "Synthetic room post failure")) : resolve({ posted: true, attachments: g.int(0, 2), threadId: "room-thread-1" })));
    }),
  };
  if (g.chance(0.85)) options.findRun = (webhookId, deliveryId) => {
    maybeThrow("findRun");
    const known = accepted.get(`${webhookId}:${deliveryId}`);
    const found = known && g.chance(0.75) ? { id: known } : g.chance(0.03) ? { id: "run-elsewhere" } : null;
    log("findRun", webhookId, deliveryId, found);
    return found;
  };
  if (g.chance(0.85)) options.pendingRuns = (webhookId) => {
    maybeThrow("pendingRuns");
    const count = flood ? 0 : g.chance(0.05) ? (undefined as unknown as number) : g.pick([0, 0, 0, 1, 2, 3, 3, 4, 50]);
    log("pendingRuns", webhookId, count ?? "undefined");
    return count;
  };
  if (g.chance(0.85)) options.emit = (event) => { maybeThrow("emit"); log("emit", event.kind); };

  const secrets: string[] = [];
  const secretOf = new Map<string, string>();
  if (!flood && g.chance(0.3)) {
    const stored = Array.from({ length: g.int(1, 3) }, (_, slot) => {
      const secret = g.chance(0.5) ? `whsec_stored${index}x${slot}${"A".repeat(30)}` : `Plain-Stored-Key-${index}x${slot}`;
      secrets.push(secret);
      secretOf.set(`wh_stored${index}x${slot}`, secret);
      return {
        id: `stored-${slot}`, endpointId: `wh_stored${index}x${slot}`, name: `Synthetic stored ${slot}`, prompt: "", botId: g.pick(BOTS),
        runOn: "maus", enabled: g.chance(0.8), createdAt: now - DAY, updatedAt: now - DAY, deliveryCount: 0,
        secretHash: createHash("sha256").update(secret).digest("hex"),
        ...(g.chance(0.5) ? { eventTypes: g.chance(0.2) ? [] : [g.pick(["push", "issues", "Push", " push"]), "ping"] } : {}),
        ...(g.chance(0.6) ? { payloadFilter: g.chance(0.3) ? { "1": "x", a: " Opened ", "items.0.state": "OPENED" } : filterOf(g) } : {}),
        ...(g.chance(0.4) ? { maxPendingRuns: g.pick([1, 2, 3, 50, 0, 51, 2.5]) } : {}),
      };
    });
    writeFileSync(file, JSON.stringify({ version: 1, webhooks: stored, deliveries: [], attempts: [] }));
  }
  setShadowHook(hook);
  const pending: Promise<unknown>[] = [];
  try {
    const manager = new WebhookManager(options);
    for (let made = g.int(1, 3); made > 0; made -= 1) {
      const room = g.chance(0.15);
      await outcome("create", () => {
        const created = manager.create({
          name: `Synthetic hook ${made}`, prompt: g.chance(0.5) ? "Summarize the synthetic event" : "", botId: g.pick(BOTS.slice(0, 2)),
          ...(flood ? {} : room ? { delivery: "post", groupId: "group-1" } : g.chance(0.1) ? { delivery: "post" } : {}),
          ...(!flood && g.chance(0.4) ? { eventTypes: [g.pick(["push", "issues", "pull_request"]), g.pick(["ping", "release"])] } : {}),
          ...(!flood && g.chance(0.5) ? { payloadFilter: filterOf(g) } : {}),
          ...(!flood && g.chance(0.3) ? { maxPendingRuns: g.int(1, 5) } : {}),
          ...(!flood && g.chance(0.1) ? { enabled: false, verificationPending: g.chance(0.5) } : {}),
        });
        secrets.push(created.secret);
        secretOf.set(created.webhook.endpointId, created.secret);
        return created.webhook.id;
      });
    }
    const hooks = () => manager.list();
    const ids = ["", "  ", "d-1", " d-1 ", "d-2", "D-1", "d-3", "x".repeat(205), "d-4", "d-5", "😀".repeat(101)];
    const steps = g.int(6, 30);
    for (let step = 0; step < steps; step += 1) {
      now += g.pick([0, 0, 1, 1_000, 5_000, 59_999, 60_000, 60_001, 10 * MIN, HOUR]);
      for (const bot of BOTS) if (g.chance(0.05)) botStates[bot] = g.pick(["ready", "busy", "missing"] as const);
      const list = hooks();
      if (!list.length) break;
      const trigger = g.pick(list);
      const roll = g.next();
      if (flood) {
        for (let shot = g.int(8, 15); shot > 0; shot -= 1) {
          const event: WebhookEvent = { payload: { action: "opened" }, ...(g.chance(0.8) ? { deliveryId: `f-${step}-${shot}` } : {}) };
          await outcome(`flood ${step}.${shot}`, () => manager.receive(trigger.endpointId, secretOf.get(trigger.endpointId) ?? "", event));
          await after();
          now += g.pick([1, 1_000, 6_000, 20_000]);
        }
      } else if (roll < 0.06) await outcome("test", () => manager.test(trigger.id, g.chance(0.5) ? undefined : rawPayload(g)));
      else if (roll < 0.1) await outcome("update", () => manager.update(trigger.id, g.pick([{ enabled: !trigger.enabled }, { eventTypes: [] }, { payloadFilter: null },
        { payloadFilter: filterOf(g) }, { delivery: "run", groupId: null }, { maxPendingRuns: g.int(1, 4) }]))?.id);
      else if (roll < 0.11) await outcome("remove", () => manager.remove(trigger.id));
      else {
        const burst = g.chance(0.2) ? g.int(2, 12) : 1;
        for (let shot = 0; shot < burst; shot += 1) {
          const secret = g.chance(0.97) ? secretOf.get(trigger.endpointId) ?? "" : "whsec_wrong";
          const eventName = g.chance(0.3) ? undefined : g.pick(["push", "issues", "ping", "Push", "", "release", "pull_request"]);
          const deliveryId = g.chance(0.15) ? undefined : g.pick(ids);
          const told = g.next();
          const body = told < 0.03 ? everywhere(secret.toUpperCase()) : told < 0.05 ? everywhere("WHSEC_ANOTHER_WEBHOOK")
            : told < 0.07 ? everywhere(HELD[0]!.toUpperCase()) : told < 0.08 ? everywhere(secret.replace(/^whsec_/, "")) : rawPayload(g);
          const event: WebhookEvent = { payload: body as WebhookEvent["payload"], contentType: "application/json", ...(eventName === undefined ? {} : { eventName }), ...(deliveryId === undefined ? {} : { deliveryId }) };
          const label = `receive ${step}.${shot}`;
          if (trigger.delivery === "post" && trigger.groupId && g.chance(0.5)) {
            pending.push(outcome(label, () => manager.receive(trigger.endpointId, secret, event)));
          } else {
            await outcome(label, () => manager.receive(trigger.endpointId, secret, event));
            await after();
          }
          if (g.chance(0.3)) now += g.pick([1, 1_000, 6_000]);
        }
      }
      if (g.chance(0.5)) { await Promise.all(pending.splice(0)); await settle(); }
      await after();
      disk(log, file);
    }
    await Promise.all(pending.splice(0));
    await settle();
    await after();
    disk(log, file);
  } catch (error) {
    log("state threw", error instanceof Error ? error.message : String(error));
  } finally {
    await turnOfTheLoop();
    setShadowHook(null);
    rmSync(dir, { recursive: true, force: true });
  }
  return { transcript: lines, secrets };
}

const APPS = ["gmail", "slack", "github", "notion"];
const SENDERS = ["Ada <ada@acme.com>", "bo@ACME.com", "Zoë <zoe@example.org>", "İrem", "Synthetic Sender"];
const SUBJECTS = ["Where is order #1042?", "Synthetic invoice", "ΣΊΣΥΦΟΣ update", "Re: acme"];

function appData(g: Gen): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (g.chance(0.7)) out[g.pick(["sender", "from", "from_email", "author", "user", "user_name", "username", "email"])] = g.chance(0.85) ? g.pick(SENDERS) : g.pick([42, ["Ada", "bo@acme.com"], null]);
  if (g.chance(0.7)) out[g.pick(["subject", "title", "name", "summary"])] = g.pick(SUBJECTS);
  if (g.chance(0.4)) out[g.pick(["label_ids", "labels", "label", "channel", "channel_name", "tags"])] = g.chance(0.5) ? ["INBOX", g.pick(["Urgent", "billing"])] : g.pick(["general", "Billing"]);
  if (g.chance(0.5)) out.message_text = g.pick(["Hi", "Synthetic message about ACME billing", "Ünïcode body"]);
  return out;
}

function appFilter(g: Gen): AppTrigger["filter"] {
  const out: NonNullable<AppTrigger["filter"]> = {};
  if (g.chance(0.5)) out.from = g.pick(["acme", "ACME.com", " zoë ", "İrem", ""]);
  if (g.chance(0.4)) out.subject = g.pick(["order", "Synthetic", "σίσυφος", "  "]);
  if (g.chance(0.3)) out.label = g.pick(["urgent", "billing", "general"]);
  if (g.chance(0.3)) out.text = g.pick(["acme billing", "\"sender\":", "ünïcode", "hi"]);
  return out;
}

function prompt(g: Gen): string | undefined {
  if (g.chance(0.05)) return undefined;
  const blocks = g.pick([0, 1, 2, 19, 20, 21]);
  const filler = "x".repeat(g.pick([10, 1_000, 30_000, 47_000]));
  return blocks === 0 ? `Synthetic prompt ${filler}` : `Synthetic prompt\n${Array.from({ length: blocks }, () => `${BLOCK_OPEN}\n${filler.slice(0, 40_000 / blocks)}`).join("\n")}`;
}

export async function runAppState(request: StateRequest, index: number, hook: ShadowHook | null, after: () => Promise<void> = async () => {}): Promise<StateResult> {
  const g = generator(request.seed * 7_919 + index);
  const dir = mkdtempSync(join(tmpdir(), "omb-admit-app-"));
  const file = join(dir, "app-triggers.json");
  const { lines, log, outcome } = transcriber();
  let now = BASE + g.int(-HOUR, HOUR);
  const moving = g.chance(0.2);
  const remotes = ["ti_1", "ti_2", "ti_3", ""];
  const accounts = ["ca_1", "ca_2", "ca_3"];
  const triggers: AppTrigger[] = Array.from({ length: g.int(1, 6) }, (_, slot) => {
    const app = g.pick(APPS);
    const trigger: AppTrigger = {
      id: `trigger-${slot}`, name: `Synthetic automation ${slot}`, prompt: "Synthetic instructions", botId: g.pick(BOTS), runOn: g.pick(["maus", "cloud"] as const),
      enabled: g.chance(0.85), app, appName: app, event: "SYNTHETIC_EVENT", eventName: "Synthetic event", delivery: "instant", accountId: g.pick(accounts),
      config: {}, remote: g.chance(0.9) ? { triggerId: g.pick(remotes), state: "active" } : { state: "pending" }, received: g.int(0, 3), filtered: g.int(0, 2),
      createdAt: now - DAY, updatedAt: now - DAY,
    };
    if (g.chance(0.6)) trigger.filter = appFilter(g);
    if (g.chance(0.3)) trigger.sameConversation = g.chance(0.7);
    if (g.chance(0.3)) trigger.skipped = { day: g.pick(["2026-11-24", "2026-11-25", "2026-11-23"]), dailyLimit: 0, queueFull: 1, expired: 0, tooMany: g.int(0, 3) };
    if (g.chance(0.3)) trigger.problem = g.chance(0.6) ? { kind: "reconnect", at: now - HOUR } : { kind: "error", text: "Synthetic problem", at: now - HOUR };
    if (g.chance(0.3)) { trigger.lastEventAt = now - HOUR; trigger.lastRunId = `run-old-${slot}`; }
    return trigger;
  });
  const poison = g.chance(0.15) ? `evt-${g.int(0, 4)}` : null;
  if (poison) {
    triggers[0] = { ...triggers[0]!, enabled: true, remote: { triggerId: "ti_1", state: "active" } };
    delete triggers[0].filter;
  }
  writeFileSync(file, JSON.stringify({ version: 1, pollerId: "synthetic-poller", cursor: 10, triggers, attempts: [], deleted: [] }));
  const queued = new Map<string, { id: string; prompt: string | undefined; same: boolean }>();
  const receipts = new Map<string, string>();
  let runs = 0;
  const botStates = Object.fromEntries(BOTS.map((bot) => [bot, poison && bot === triggers[0]!.botId ? "ready" as const : g.pick(["ready", "ready", "busy", "missing"] as const)]));
  const options: AppTriggerManagerOptions = {
    file, now: () => (moving ? now++ : now),
    broker: { triggerTypes: async () => ({}), triggerType: async () => null, create: async () => ({ triggerId: "unused" }), setEnabled: async () => {}, remove: async () => {},
      inventory: async () => { throw new Error("unused"); }, poll: async () => ({ events: [], cursor: 0 }), testEvent: async () => {} },
    service: () => ({ available: false, reason: "off" }),
    connectedApps: async () => ({}),
    botState: (botId) => { const state = g.chance(0.05) ? g.pick(["ready", "missing"] as const) : botStates[botId] ?? "missing"; log("botState", botId, state); return state; },
    runs: {
      enqueue: (input) => {
        if (poison === input.deliveryId && g.chance(0.85)) throw failure(429, g.chance(0.7) ? ROUTINE_ERRORS[0]! : "Synthetic disk failure");
        if (g.chance(0.02)) throw failure(410, ROUTINE_ERRORS[1]!);
        const id = `run-${++runs}`;
        receipts.set(`${input.webhookId}:${input.deliveryId}`, id);
        if (g.chance(0.6)) queued.set(input.webhookId, { id, prompt: prompt(g), same: input.sameConversation === true });
        log("enqueue", input.webhookId, input.deliveryId, input.receivedAt, input.botId, input.runOn, input.sameConversation ?? "absent", id);
        return { id };
      },
      merge: (triggerId, eventId, same, merge) => {
        const seen = receipts.get(`${triggerId}:${eventId}`);
        if (seen && g.chance(0.5)) { log("merge seen", triggerId, eventId); return { id: seen }; }
        if (g.chance(0.03)) throw failure(429, ROUTINE_ERRORS[0]!);
        const run = queued.get(triggerId);
        if (!run || run.same !== same) { log("merge none", triggerId, eventId); return null; }
        const merged = run.prompt === undefined ? null : merge(run.prompt);
        log("merge", triggerId, eventId, merged === null ? null : merged.length);
        if (merged === null) return null;
        run.prompt = merged;
        receipts.set(`${triggerId}:${eventId}`, run.id);
        return { id: run.id };
      },
      receipt: (triggerId, eventId) => {
        if (poison === eventId && g.chance(0.9)) throw failure(429, ROUTINE_ERRORS[0]!);
        const seen = receipts.get(`${triggerId}:${eventId}`); const found = seen && g.chance(0.8) ? { id: seen } : null; log("receipt", triggerId, eventId, found); return found;
      },
      pending: (triggerId) => { const count = g.pick([0, 0, 1, 2, 3, 4]); log("pending", triggerId, count); return count; },
      cancelQueued: (triggerId) => log("cancelQueued", triggerId),
    },
  };
  if (g.chance(0.85)) options.emit = (frame) => log("emit", frame.kind);
  setShadowHook(hook);
  try {
    const manager = new AppTriggerManager(options);
    let seq = 10;
    const steps = poison ? 8 : g.int(3, 8);
    for (let step = 0; step < steps; step += 1) {
      now += g.pick([0, 1_000, MIN, HOUR, 2 * MIN, DAY]);
      for (const bot of BOTS) if (!poison && g.chance(0.05)) botStates[bot] = g.pick(["ready", "busy", "missing"] as const);
      const events: BrokerEvent[] = Array.from({ length: g.int(0, 8) }, () => {
        seq += g.pick([1, 1, 2, 0]);
        const kind = g.pick(["message", "message", "message", "message", "test", "trigger_disabled", "account_expired"] as const);
        return {
          seq, id: g.chance(0.05) ? `e${"x".repeat(210)}` : `evt-${g.int(0, 12)}`, kind, triggerId: g.chance(0.9) ? g.pick(remotes) : null, receivedAt: now - g.int(0, 5_000),
          event: g.chance(0.95) ? { data: kind === "account_expired" ? { connected_account_id: g.pick([...accounts, 9]) } : appData(g) } : {},
        };
      });
      if (poison) events.unshift({ seq: (seq += 1), id: poison, kind: "message", triggerId: "ti_1", receivedAt: now, event: { data: appData(g) } });
      const cursor = g.chance(0.3) ? seq + g.int(0, 3) : g.chance(0.5) ? seq : seq - g.int(1, 3);
      await outcome(`receive ${step}`, () => manager.receive(events, cursor));
      await after();
      disk(log, file);
    }
  } catch (error) {
    log("state threw", error instanceof Error ? error.message : String(error));
  } finally {
    await turnOfTheLoop();
    setShadowHook(null);
    rmSync(dir, { recursive: true, force: true });
  }
  return { transcript: lines, secrets: [] };
}

const KINDS = ["url_contains", "url_missing", "file_exists", "file_missing", "file_changed", "process_running", "process_gone", "bot_idle"] as const;

function waitRecord(g: Gen, slot: number, now: number): WaitRecord {
  const kind = g.pick(KINDS);
  const condition: WaitRecord["condition"] = kind === "url_contains" ? { kind, url: "https://example.test/status", text: "Ready" }
    : kind === "url_missing" ? { kind, url: "https://example.test/queue", text: "Pending", sawText: g.chance(0.5) }
      : kind === "file_changed" ? { kind, path: `/synthetic/file-${slot}`, before: g.chance(0.5) ? { size: 10, mtimeMs: 1 } : null }
        : kind === "file_exists" || kind === "file_missing" ? { kind, path: `/synthetic/file-${slot}` }
          : kind === "bot_idle" ? { kind, botId: g.pick(BOTS), botName: "Synthetic peer", sawBusy: g.chance(0.5) }
            : { kind, process: g.pick(["synthd", "1234", "Synth.exe"]) };
  const createdAt = now - g.pick([HOUR, 2 * HOUR, 23.5 * HOUR, 1.5 * HOUR, 0.5 * HOUR, DAY]);
  const wait: WaitRecord = {
    id: `wait-${slot}`, botId: g.pick(BOTS), threadId: `thread-${g.int(1, 3)}`, label: `Synthetic wait ${slot}`, condition,
    createdAt, expiresAt: g.chance(0.3) ? now + g.pick([-1, 0, 1, 5_000, 60_000]) : createdAt + g.pick([1, 2, 24, 0.5, 1.5, 2.5]) * HOUR,
    nextCheckAt: now + g.pick([-5_000, 0, 1, 5_000, 60_000, 900_000]), errors: g.pick([0, 0, 1, 3, 9, 2_000, 1.5]),
  };
  if (g.chance(0.5)) wait.followUp = g.chance(0.9) ? "Tell the synthetic team" : "";
  if (g.chance(0.4)) wait.cardMessageId = `card-${slot}`;
  if (g.chance(0.15)) wait.ending = g.pick([{ status: "fired", text: "Synthetic wait: done." }, { status: "expired", text: "Stopped waiting for Synthetic wait after 3 hours." },
    { status: "expired", text: "Stopped waiting for x after 1 hour." }, { status: "stopped", text: "Stopped waiting." }, { status: "expired", text: "Hand-edited" }] as const);
  return wait;
}

export async function runWaitState(request: StateRequest, index: number, hook: ShadowHook | null, after: () => Promise<void> = async () => {}): Promise<StateResult> {
  const g = generator(request.seed * 104_729 + index);
  const dir = mkdtempSync(join(tmpdir(), "omb-admit-wait-"));
  const file = join(dir, "waits.json");
  const { lines, log, outcome } = transcriber();
  let now = BASE + g.int(-HOUR, HOUR);
  writeFileSync(file, JSON.stringify({ version: 1, waits: Array.from({ length: g.int(1, 12) }, (_, slot) => waitRecord(g, slot, now)) }, null, 2));
  const options: WaitManagerOptions = {
    file, now: () => now,
    probes: {
      page: async (url) => { log("page", url); return g.chance(0.7) ? { ok: true, text: g.pick(["Ready now", "pending items", "nothing", "READY"]) } : { ok: false, refused: g.chance(0.3), error: "Synthetic page failure" }; },
      stamp: async (path) => { log("stamp", path); return g.chance(0.5) ? null : { size: g.pick([10, 11]), mtimeMs: g.pick([1, 2]) }; },
      processes: async () => { log("processes"); if (g.chance(0.1)) throw new Error("Synthetic ps failure"); return [{ pid: 1234, name: g.pick(["synthd", "other"]) }]; },
    },
    sourceAlive: (botId, threadId) => { const alive = g.chance(0.95); log("sourceAlive", botId, threadId, alive); return alive; },
    botBusy: (botId) => { const busy = g.chance(0.1) ? undefined : g.chance(0.4); log("botBusy", botId, busy ?? "gone"); return busy; },
    post: (wait, notice) => {
      if (g.chance(0.05)) throw new Error("Synthetic post failure");
      const posted = g.chance(0.75);
      log("post", wait.id, notice.status, notice.text, posted);
      return posted;
    },
    followUp: (wait) => { log("followUp", wait.id, wait.followUp); if (g.chance(0.05)) throw new Error("Synthetic follow-up failure"); },
    showCard: () => undefined,
    settleCard: (wait, how) => { log("settleCard", wait.id, how); if (g.chance(0.05)) throw new Error("Synthetic card failure"); },
  };
  const quiet = console.error;
  console.error = () => {};
  setShadowHook(hook);
  try {
    const manager = new WaitManager(options);
    const steps = g.int(3, 8);
    for (let step = 0; step < steps; step += 1) {
      now += g.pick([0, 1, 5_000, 60_000, 30 * MIN, HOUR, 6 * HOUR, DAY]);
      const all = manager.all();
      const roll = g.next();
      if (roll < 0.08 && all.length) await outcome("cancel", () => manager.cancel(g.pick(all).id, g.pick(BOTS))?.id ?? null);
      else if (roll < 0.14) await outcome("noteBotBusy", () => manager.noteBotBusy(g.pick(BOTS)));
      await outcome(`tick ${step}`, () => manager.tick());
      await after();
      disk(log, file);
    }
  } catch (error) {
    log("state threw", error instanceof Error ? error.message : String(error));
  } finally {
    await turnOfTheLoop();
    setShadowHook(null);
    console.error = quiet;
    rmSync(dir, { recursive: true, force: true });
  }
  return { transcript: lines, secrets: [] };
}

export function runState(kind: Kind, request: StateRequest, index: number, hook: ShadowHook | null, after?: () => Promise<void>): Promise<StateResult> {
  return kind === "webhook" ? runWebhookState(request, index, hook, after) : kind === "app" ? runAppState(request, index, hook, after) : runWaitState(request, index, hook, after);
}

export function numbered(lines: string[]): string {
  const ids = new Map<string, number>();
  return lines.join("\n").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return `#${ids.get(id)}`;
  });
}
