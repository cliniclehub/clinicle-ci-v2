// Slice 7e: while the group `automation-webhooks` is on, the Python app owns webhooks.json
// (be/app/src/clinicle_app/automation/webhooks_owner.py) and this server builds no WebhookManager: nothing here loads or
// writes that file. This server keeps the 8800 listener and its claim, the secrets (webhook-key, every plaintext secret
// and the check of a delivery's), the prompts, the posts, the room posts and the routine runs, and sends the app one
// operation at a time, in its own order. Fixed at start, never switched while it runs: rolling back is taking the group
// out of OMB_PYTHON_ROUTES and restarting.
//
// - Every reply holds the app's webhooks, and its attempts when they are read; after that this server's copy follows the
//   reply's frames, which it then broadcasts. Its synchronous readers see that copy, one reply behind.
// - While the app is not running, deliveries and changes, a move's switching off among them, are refused (503) and
//   nothing here writes in its place. A deleted bot's webhooks and a posted room message's record are kept and sent once
//   it runs.
// - A delivery whose operation got no reply is answered 503: the sender's retry finds the run it may have started, and
//   a chat message already posted for its id is not posted again.
// - The person's own changes are never refused for what waits, and go ahead of the operations from outside.
//
// Security invariants:
// - On the app's own socket under this server's own principal (`s1.`), and the app refuses unless launched as owner.
// - No webhook secret, no webhook key, no delivery's payload and no sender header but its event name and content type
//   reach the app. It gets the preview TypeScript keeps, and the field a payload filter missed.
// - No held secret, and no webhook secret a sender wrote, reaches the app in anything new: previews, names and reasons
//   are masked; a new definition or a delivery id holding either, plain or percent-encoded, is refused.
// - A secret is checked here, against this server's copy, before a delivery's body is read and again as it is sent.
// - After the first load, a secret's hash is taken only on the webhook and address it came with or was sent for, so a
//   faulty reply cannot let one webhook's secret open another's address. A seal that does not match its record's hash
//   is not read (unsealSecret).
// - The app asks only about an operation in flight, only what that operation does, each question once, and gives no
//   argument this server uses but a restored webhook's bot id: runs, prompts, posts and messages are made from this
//   server's own event and copy.
// - A reply's records are checked against the file's own schema and keep only its fields, a caller is answered from this
//   server's copy (a sender with the result's own fields), and a reply is read up to WEBHOOKS_REPLY_MAX bytes.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { z } from "zod";

import { HELD_SECRET_MASK, scrubHeldSecretsBeside, type Stretch } from "../../shared/redact.ts";
import { DATA_DIR } from "../config.ts";
import type { JsonValue } from "../schema.ts";
import {
  ADOPT_REPLACES, adoptedInput, assertRoomMember, cleanInput, clearedFields, eventPrompt, hashSecret, MAX_ATTEMPTS, MAX_DELIVERIES, newEndpointId,
  newSecret, parseTriggerInput, parseTriggerPatch, patchedInput, postText, previewPayload, publicTrigger, sealSecret, secretMatches,
  storedWebhookSchema, TEST_PAYLOAD, testEvent, unmatchedPayloadField, UNREADABLE_WEBHOOKS, unsealSecret, webhookAttemptSchema, webhookResultSchema,
  WebhookManager, webhookReached,
  type CreatedWebhook, type StoredWebhookTrigger, type WebhookAttempt, type WebhookEvent, type WebhookManagerOptions,
  type WebhookReceiveResult, type Webhooks, type WebhookTrigger, type WebhookTriggerInput,
} from "../webhooks.ts";
import { PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { appFailure, holdsHeld, type WaitQuestion, type WaitsLink } from "./waits-owner.ts";

export const WEBHOOKS_OWNER_PATH = "/internal/auto-hook";
export const WEBHOOKS_REPLY_MAX = 64 * 1024 * 1024;
/** Operations from outside (deliveries and the records of refused ones) that may wait their turn; more are refused. */
export const WEBHOOKS_QUEUE_MAX = 64;
export const WEBHOOK_HOLDS_SECRET = "This webhook holds a saved password or key, which stays in this server. Save it without that value.";
export const DELIVERY_ID_HOLDS_SECRET = "This delivery id holds a saved password or key. Send another id.";
/** How long this server's stop waits for operations it already began or kept. */
const DRAIN_MS = 2_000;
const RETRY_MS = 500;
const RETRY_MAX_MS = 5_000;
/** Tries of a kept operation while the app runs but does not answer it, before it is dropped and logged. */
const KEPT_TRIES = 5;

type Row = Record<string, unknown>;

interface Reply {
  webhooks: StoredWebhookTrigger[];
  unreadable: boolean;
  /** Every attempt the app holds: on a load, and after an operation that failed. */
  attempts?: WebhookAttempt[];
  frames: Array<{ kind: "webhook"; webhook: StoredWebhookTrigger } | { kind: "webhook.deleted"; webhookId: string } | { kind: "webhook.attempt"; attempt: WebhookAttempt }>;
  result?: unknown;
  failed?: { message: string; status?: number; code?: string; question?: true };
}

/** A webhook's own secret (webhooks.ts newSecret), wherever a sender wrote it. */
const WEBHOOK_SECRET = /whsec_[A-Za-z0-9_-]{43}/g;
const plain = (text: string) => scrubHeldSecretsBeside(text,
  Array.from(text.matchAll(WEBHOOK_SECRET), (match): Stretch => [match.index, match.index + match[0].length]), () => "[webhook secret]");
/** A held value or a webhook secret, as written or percent-encoded. */
export const holdsSecret = (word: string) => holdsHeld(word, (text) => plain(text) !== text);
/** A text as it may be sent: held values and webhook secrets masked, and the whole text hidden where it still holds one
 * percent-encoded. */
export const scrub = (text: string) => {
  const masked = plain(text);
  return holdsSecret(masked) ? HELD_SECRET_MASK : masked;
};

const record = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? value as Row : {});
const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
const unavailable = () => refusal(503, PYTHON_APP_UNAVAILABLE);
const statusOf = (error: unknown): number | undefined => {
  const status = record(error).status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
};

/** The record as the app sent it (its key order is TypeScript's), once it passes `schema`, with only its fields. */
function checked<T>(schema: z.ZodObject, value: unknown): T {
  if (!schema.safeParse(value).success) throw new Error("the Python app's webhooks reply holds a record this server cannot read");
  return Object.fromEntries(Object.entries(value as Row).filter(([key]) => Object.hasOwn(schema.shape, key))) as T;
}

/** A delivery's answer as the app gave it, or nothing; one this server cannot read is a 503. */
function received(result: unknown): WebhookReceiveResult | null {
  if (result === null) return null;
  try { return checked<WebhookReceiveResult>(webhookResultSchema, result); } catch { throw unavailable(); }
}

function readReply(value: unknown): Reply {
  const reply = record(value);
  if (!Array.isArray(reply.webhooks) || !Array.isArray(reply.frames) || typeof reply.unreadable !== "boolean" || (reply.attempts !== undefined && !Array.isArray(reply.attempts))) {
    throw new Error("the Python app's webhooks reply cannot be read");
  }
  const webhook = (row: unknown) => checked<StoredWebhookTrigger>(storedWebhookSchema, row);
  const attempt = (row: unknown) => checked<WebhookAttempt>(webhookAttemptSchema, row);
  return {
    ...(reply as unknown as Reply),
    webhooks: reply.webhooks.map(webhook),
    ...(reply.attempts ? { attempts: (reply.attempts as unknown[]).map(attempt) } : {}),
    frames: (reply.frames as unknown[]).map((frame) => {
      const { kind, webhook: row, attempt: one, webhookId } = record(frame);
      if (kind === "webhook") return { kind, webhook: webhook(row) };
      if (kind === "webhook.attempt") return { kind, attempt: attempt(one) };
      if (kind === "webhook.deleted" && typeof webhookId === "string") return { kind, webhookId };
      throw new Error("the Python app's webhooks reply holds a frame this server cannot read");
    }),
  };
}

type Owned = Pick<StoredWebhookTrigger, "id" | "endpointId" | "secretHash">;
const ownerOf = (trigger: Owned) => JSON.stringify([trigger.id, trigger.endpointId]);

interface Op {
  name: string;
  /** Read as the operation is sent, from the copy the one before it left. Null: nothing is sent. A throw refuses it. */
  body: () => object | null;
  /** Kept while the app is not running, and tried again if it goes away; else refused. */
  kept: boolean;
  /** Asked from outside: at most WEBHOOKS_QUEUE_MAX wait, behind everything else. */
  outside: boolean;
  /** What this operation may be asked (asking), built anew for each try. */
  steps: Steps;
  thrown: Thrown;
  /** Run as the reply is read, before anything else is sent. */
  onReply?: (reply: Reply) => void;
  tries: number;
  resolve(reply: Reply | null): void;
  reject(error: unknown): void;
}

/** What a question's own step threw, kept to be thrown to the caller as TypeScript's manager would. */
interface Thrown { error?: unknown }
/** The answer to each question an operation may be asked; null refuses it. */
type Steps = Record<string, (ask: Row) => object | null>;

/** What of an event reaches the app: the preview TypeScript keeps, two headers and the id, secrets masked. */
function shownEvent(event: Partial<WebhookEvent>): Row {
  return {
    ...(event.eventName !== undefined ? { eventName: scrub(event.eventName) } : {}),
    ...(event.contentType !== undefined ? { contentType: scrub(event.contentType) } : {}),
    ...(event.deliveryId !== undefined ? { deliveryId: scrub(event.deliveryId) } : {}),
    // Masked before it is cut: a held value at the preview's end is never sent in part.
    ...(event.payload !== undefined ? { preview: previewPayload(event.payload, scrub) } : {}),
  };
}

/** Whether an input brings a held or webhook secret the stored webhook does not already have. Asked of the input as it
 * came too: a limit's cut would leave a secret's start. */
function addsHeld(input: object, stored: object | undefined): boolean {
  return Object.entries(input).some(([key, value]) => {
    if (JSON.stringify(value) === JSON.stringify(record(stored)[key])) return false;
    const words = typeof value === "string" ? [value] : value && typeof value === "object" ? Object.entries(value).flat() : [];
    return words.some((word) => typeof word === "string" && holdsSecret(word));
  });
}

export class AppWebhooks implements Webhooks {
  private readonly options: WebhookManagerOptions;
  private readonly link: WaitsLink;
  private readonly file: string;
  private readonly now: () => number;
  /** The app's records as its replies left them. */
  private mirror: StoredWebhookTrigger[] = [];
  private attempts: WebhookAttempt[] = [];
  private unreadable = false;
  /** The webhook and address each secret hash has come with, or was sent for. */
  private readonly secretOwners = new Map<string, Set<string>>();
  /** An app's records have been read at least once; and the running app's, since it started or last failed. */
  private loaded = false;
  private fresh = false;
  private readonly queue: Op[] = [];
  private pumping: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private loadFailures = 0;
  /** Room posts under way, by `endpoint:deliveryId`, as TypeScript's manager keeps them. */
  private readonly roomInFlight = new Map<string, Promise<unknown>>();
  /** Chat messages posted whose record the app has not confirmed, by `endpoint:deliveryId`: an app that died before
   * saving it asks again at the sender's retry. */
  private readonly unrecorded = new Set<string>();
  /** Wrong secrets waiting to be recorded, one operation each webhook however many arrive. */
  private readonly refusedSecrets = new Map<string, { count: number; event: Row }>();
  private orphaned: ((botId: string) => boolean) | null = null;
  private closed = false;

  constructor(options: WebhookManagerOptions & { link: WaitsLink }) {
    const { link, ...own } = options;
    this.options = own;
    this.link = link;
    this.file = options.file ?? join(DATA_DIR, "webhooks.json");
    this.now = options.now ?? Date.now;
    link.onReady(() => {
      this.fresh = false;
      this.loadFailures = 0;
      this.pump();
    });
    this.pump();
  }

  // ---- Operations, one at a time in this server's order ----

  private send(name: string, body: () => object | null, { kept = false, outside = false, first = false, steps = {} as Steps, thrown = {} as Thrown, onReply }: Partial<Pick<Op, "kept" | "outside" | "steps" | "thrown" | "onReply">> & { first?: boolean } = {}): Promise<Reply | null> {
    if (this.closed || (!kept && !this.link.ready())) return Promise.reject(unavailable());
    if (outside && this.queue.filter((op) => op.outside).length >= WEBHOOKS_QUEUE_MAX) return Promise.reject(refusal(503, "Webhooks are busy. Retry shortly."));
    return new Promise((resolve, reject) => {
      const op: Op = { name, body, kept, outside, steps, thrown, onReply, tries: 0, resolve, reject };
      const waiting = outside ? -1 : this.queue.findIndex((one) => one.outside);
      // `first`: ahead of anything asked since (the removals a start makes).
      if (first) this.queue.unshift(op);
      else this.queue.splice(waiting === -1 ? this.queue.length : waiting, 0, op);
      this.pump();
    });
  }

  private pump(): void {
    if (this.pumping || this.retry || this.closed) return;
    this.pumping = this.drain().finally(() => {
      this.pumping = null;
      if (this.queue.length && this.link.ready()) this.pump();
    });
  }

  private refuseUnkept(): void {
    for (let at = this.queue.length - 1; at >= 0; at--) {
      if (!this.queue[at]!.kept) this.queue.splice(at, 1)[0]!.reject(unavailable());
    }
  }

  private later(ms: number): void {
    this.retry = setTimeout(() => { this.retry = null; this.pump(); }, ms);
    this.retry.unref?.();
  }

  private async drain(): Promise<void> {
    while (!this.closed) {
      if (!this.link.ready()) return this.refuseUnkept();
      // The running app's records first: what it holds now decides what comes after.
      if (!this.fresh) {
        try {
          const reply = readReply(await this.link.send("load", { now: this.now() }, () => null));
          if (!reply.attempts) throw new Error("the Python app's load has no attempts");
          this.apply(reply);
          this.loadFailures = 0;
        } catch (error) {
          if (++this.loadFailures === 1) console.error(`webhooks: the Python app has not loaded them (${(error as Error).message}); trying again`);
          this.refuseUnkept();
          return this.later(Math.min(RETRY_MS * this.loadFailures, RETRY_MAX_MS));
        }
        continue;
      }
      const op = this.queue.shift();
      if (!op) return;
      let body: object | null;
      try { body = op.body(); } catch (error) { op.reject(error); continue; }
      if (body === null) { op.resolve(null); continue; }
      try {
        op.thrown.error = undefined;
        const reply = readReply(await this.link.send(op.name, body, this.asking(op.thrown, op.steps)));
        this.apply(reply);
        op.onReply?.(reply);
        op.resolve(reply);
      } catch (error) {
        // It may or may not have happened: the records are read again before anything else is sent.
        this.fresh = false;
        if (op.kept && (!this.link.ready() || ++op.tries < KEPT_TRIES)) {
          this.queue.unshift(op);
          if (this.link.ready()) return this.later(RETRY_MS * op.tries);
        } else {
          console.error(`webhooks: ${op.name} got no answer (${(error as Error).message})`);
          op.reject(unavailable());
        }
      }
    }
  }

  /** After the first load, a reply that gives a secret's hash to another webhook or address is refused whole. */
  private apply(reply: Reply): void {
    if (this.loaded && reply.webhooks.some((trigger) => this.secretOwners.get(trigger.secretHash)?.has(ownerOf(trigger)) === false)) {
      throw new Error("the Python app's webhooks reply gives a webhook's secret to another record");
    }
    for (const trigger of reply.webhooks) this.owns(trigger);
    this.mirror = reply.webhooks;
    this.unreadable = reply.unreadable;
    for (const frame of reply.frames) {
      if (frame.kind === "webhook.deleted") this.attempts = this.attempts.filter((attempt) => attempt.webhookId !== frame.webhookId);
      if (frame.kind !== "webhook.attempt") continue;
      const at = this.attempts.findLastIndex((attempt) => attempt.id === frame.attempt.id);
      if (at === -1) this.attempts.push(frame.attempt);
      else this.attempts[at] = frame.attempt;
      if (this.attempts.length > MAX_ATTEMPTS) this.attempts.splice(0, this.attempts.length - MAX_ATTEMPTS);
    }
    if (reply.attempts) this.attempts = reply.attempts;
    this.fresh = true;
    if (!this.loaded) {
      this.loaded = true;
      this.sweep();
    }
    for (const frame of reply.frames) {
      try {
        this.options.emit?.(frame.kind === "webhook" ? { kind: "webhook", webhook: publicTrigger(frame.webhook) }
          : frame.kind === "webhook.attempt" ? { kind: "webhook.attempt", attempt: { ...frame.attempt } } : frame);
      } catch (error) { console.error("webhooks: could not tell the clients", error); }
    }
  }

  private owns(trigger: Owned): void {
    const owners = this.secretOwners.get(trigger.secretHash) ?? new Set<string>();
    this.secretOwners.set(trigger.secretHash, owners.add(ownerOf(trigger)));
  }

  /** Throws the app's failure as the manager would have thrown it. */
  private ended(reply: Reply | null, thrown: Thrown = {}): unknown {
    if (!reply) return null;
    const failed = reply.failed;
    if (!failed) return reply.result ?? null;
    if (failed.question && thrown.error !== undefined) throw thrown.error;
    throw appFailure(failed);
  }

  /** Each question this operation may be asked, once (a webhook's cancellation once for each record that has its id: a
   * hand-edited file may hold two); a throw goes back to the app, scrubbed, and is kept for the caller. */
  private asking(thrown: Thrown, steps: Steps): WaitQuestion {
    const asked = new Map<string, number>();
    return (path, ask) => {
      const name = path.startsWith("/v1/auto-hook-") ? path.slice("/v1/auto-hook-".length) : "";
      const { webhookId } = record(ask);
      const key = name === "cancel-queued" ? `${name}:${String(webhookId)}` : name;
      const times = name === "cancel-queued" ? this.mirror.filter((trigger) => trigger.id === webhookId).length : 1;
      const count = asked.get(key) ?? 0;
      if (!Object.hasOwn(steps, name) || count >= times) return null;
      try {
        const answer = steps[name]!(record(ask));
        if (answer) asked.set(key, count + 1);
        return answer;
      } catch (error) {
        asked.set(key, count + 1);
        thrown.error = error;
        const status = statusOf(error);
        return { threw: { message: scrub(error instanceof Error ? error.message : String(error)), ...(status ? { status } : {}) } };
      }
    };
  }

  /** The `cancel-queued` question of an operation that may cancel the queued runs of these webhooks. */
  private cancelling(allowed: (webhookId: string) => boolean, message: string): Steps {
    return {
      "cancel-queued": ({ webhookId }) => {
        if (typeof webhookId !== "string" || !allowed(webhookId)) return null;
        this.options.cancelQueued?.(webhookId, message);
        return {};
      },
    };
  }

  private async change(name: string, body: () => object | null, options: { steps?: Steps; kept?: boolean; outside?: boolean; first?: boolean; onReply?: Op["onReply"] } = {}): Promise<unknown> {
    const thrown: Thrown = {};
    return this.ended(await this.send(name, body, { ...options, thrown }), thrown);
  }

  /** A change that answers with a webhook: this server's copy of it as that reply left it, never the app's own words.
   * Null: the app changed nothing. */
  private async changed(name: string, id: () => string, body: () => object | null, options: { steps?: Steps; kept?: boolean } = {}): Promise<WebhookTrigger | null> {
    let held: StoredWebhookTrigger | undefined;
    const result = await this.change(name, body, { ...options, onReply: () => { held = this.held(id()); } });
    if (!result) return null;
    if (!held) throw unavailable();
    return publicTrigger(held);
  }

  /** `changed` where there is always a webhook to answer with. */
  private async made(name: string, id: () => string, body: () => object): Promise<WebhookTrigger> {
    const webhook = await this.changed(name, id, body);
    if (!webhook) throw unavailable();
    return webhook;
  }

  assertAvailable(): void {
    if (this.closed || !this.link.ready() || !this.loaded) throw unavailable();
  }

  private assertWritable(): void {
    if (this.unreadable) throw refusal(503, UNREADABLE_WEBHOOKS);
  }

  private held(id: string): StoredWebhookTrigger | undefined {
    return this.mirror.find((candidate) => candidate.id === id);
  }

  // ---- The manager's methods ----

  list(): WebhookTrigger[] {
    return this.mirror.map(publicTrigger);
  }

  listAttempts(): WebhookAttempt[] {
    return this.attempts.map((attempt) => ({ ...attempt }));
  }

  /** A new record with a secret and address of its own, as `create` and `adopt` make one. */
  private minted(head: { id: string }, definition: object, times: { createdAt: number; updatedAt: number }): { record: StoredWebhookTrigger; secret: string } {
    const secret = newSecret();
    const record = { ...head, endpointId: newEndpointId(), ...definition, secretHash: hashSecret(secret), ...sealSecret(this.file, secret), ...times, deliveryCount: 0 } as StoredWebhookTrigger;
    this.owns(record);
    return { secret, record };
  }

  async create(input: JsonValue, check?: () => void): Promise<CreatedWebhook> {
    this.assertAvailable();
    let secret = "";
    let id = "";
    const webhook = await this.made("create", () => id, () => {
      this.assertWritable();
      check?.();
      const parsed = parseTriggerInput(input);
      const clean = cleanInput(parsed);
      if (this.options.botState(clean.botId) === "missing") throw refusal(400, "That MAUS no longer exists");
      if (clean.groupId) assertRoomMember(this.options.roomMember, clean.botId, clean.groupId);
      if (addsHeld(parsed, undefined) || addsHeld(clean, undefined)) throw refusal(400, WEBHOOK_HOLDS_SECRET);
      const now = this.now();
      id = randomUUID();
      const made = this.minted({ id }, clean, { createdAt: now, updatedAt: now });
      secret = made.secret;
      return { record: made.record };
    });
    return { webhook, secret };
  }

  async adopt(incoming: WebhookTrigger): Promise<WebhookTrigger> {
    this.assertAvailable();
    return this.made("adopt", () => incoming.id, () => {
      this.assertWritable();
      const held = this.held(incoming.id);
      const came = adoptedInput(incoming, held);
      const clean = cleanInput(came);
      if (this.options.botState(clean.botId) === "missing") throw refusal(409, "Its bot is not on this server yet");
      if (clean.groupId) assertRoomMember(this.options.roomMember, clean.botId, clean.groupId);
      const definition = { ...clean, ...(incoming.resultsThreadId ? { resultsThreadId: incoming.resultsThreadId } : {}) };
      if (addsHeld(came, held) || addsHeld(definition, held)) throw refusal(400, WEBHOOK_HOLDS_SECRET);
      if (!held) return { record: this.minted({ id: incoming.id }, definition, { createdAt: incoming.createdAt, updatedAt: this.now() }).record };
      return { patch: {
        id: held.id, drop: ADOPT_REPLACES, assign: { ...definition, verificationPending: held.verificationPending ?? null, updatedAt: this.now() },
        unset: held.verificationPending === undefined ? ["verificationPending"] : [],
      } };
    });
  }

  async update(id: string, value: JsonValue, check?: () => void): Promise<WebhookTrigger | null> {
    this.assertAvailable();
    return this.patch(id, value, check);
  }

  private async patch(id: string, value: JsonValue, check?: () => void): Promise<WebhookTrigger | null> {
    return this.changed("update", () => id, () => {
      this.assertWritable();
      check?.();
      const trigger = this.held(id);
      if (!trigger) return null;
      const patch: Partial<WebhookTriggerInput> = parseTriggerPatch(value);
      const clean = cleanInput(patchedInput(trigger, patch));
      if (this.options.botState(clean.botId) === "missing") throw refusal(400, "That MAUS no longer exists");
      if (clean.groupId) assertRoomMember(this.options.roomMember, clean.botId, clean.groupId);
      if (addsHeld(patch, trigger) || addsHeld(clean, trigger)) throw refusal(400, WEBHOOK_HOLDS_SECRET);
      return { patch: { id, assign: { ...clean, updatedAt: this.now() }, thenDrop: clearedFields(clean), cancel: patch.enabled === false } };
    }, { steps: this.cancelling((webhookId) => webhookId === id, "The webhook was paused before this delivery started") });
  }

  async remove(id: string, check?: () => void): Promise<boolean> {
    this.assertAvailable();
    return await this.change("remove", () => {
      this.assertWritable();
      check?.();
      return this.held(id) ? { id, now: this.now() } : null;
    }, { steps: this.cancelling((webhookId) => webhookId === id, "The webhook was deleted before this delivery started") }) === true;
  }

  async restore(id: string, check?: () => void): Promise<WebhookTrigger | null> {
    this.assertAvailable();
    return this.changed("restore", () => id, () => {
      this.assertWritable();
      check?.();
      return { id, now: this.now() };
    }, { steps: { "bot-state": ({ botId }) => (typeof botId === "string" ? { state: this.options.botState(botId) } : null) } });
  }

  async rotateSecret(id: string): Promise<CreatedWebhook | null> {
    this.assertAvailable();
    return this.rotate(id);
  }

  /** `unless` the webhook has been reached by then: a reader's mint of a first address (currentSecret). */
  private async rotate(id: string, unlessReached = false): Promise<CreatedWebhook | null> {
    let secret = "";
    const webhook = await this.changed("rotate", () => id, () => {
      this.assertWritable();
      const trigger = this.held(id);
      if (!trigger || (unlessReached && webhookReached(trigger, this.attempts))) return null;
      secret = newSecret();
      const secretHash = hashSecret(secret);
      this.owns({ id, endpointId: trigger.endpointId, secretHash });
      return { id, secretHash, ...sealSecret(this.file, secret), now: this.now() };
    });
    return webhook ? { webhook, secret } : null;
  }

  currentSecret(id: string, mintIfUnreached: boolean): { webhook: WebhookTrigger; secret: string | null } | null | Promise<{ webhook: WebhookTrigger; secret: string | null } | null> {
    if (!this.loaded) throw unavailable();
    const trigger = this.held(id);
    if (!trigger) return null;
    const kept = unsealSecret(this.file, trigger);
    if (kept) return { webhook: publicTrigger(trigger), secret: kept };
    const unread = { webhook: publicTrigger(trigger), secret: null };
    if (!mintIfUnreached || webhookReached(trigger, this.attempts)) return unread;
    this.assertAvailable();
    return this.rotate(id, true).then((rotated) => {
      const now = this.held(id);
      return rotated ?? (now ? { webhook: publicTrigger(now), secret: null } : null);
    });
  }

  removeForBot(botId: string): void {
    this.removal(botId).catch((error: unknown) => console.error(`automations: could not remove deleted bot ${botId}'s webhooks yet`, error));
  }

  private removal(botId: string, first = false): Promise<unknown> {
    // Any record of the id, not the first: the app removes by id, and a hand-edited file may give two bots' webhooks one.
    const mine = (webhookId: string) => this.mirror.some((trigger) => trigger.id === webhookId && trigger.botId === botId);
    return this.change("remove-bot", () => ({ botId }), { kept: true, first, steps: this.cancelling(mine, "The assigned MAUS was deleted") });
  }

  sweepOrphans(exists: (botId: string) => boolean): void {
    this.orphaned = exists;
    if (!this.loaded) return;
    this.sweep();
    this.pump();
  }

  private sweep(): void {
    const exists = this.orphaned;
    if (!exists) return;
    this.orphaned = null;
    const gone = [...new Set(this.mirror.map((trigger) => trigger.botId))].filter((botId) => !exists(botId));
    for (const botId of gone.reverse()) {
      this.removal(botId, true).catch((error: unknown) => console.error(`automations: could not remove deleted bot ${botId}'s webhooks yet`, error));
    }
  }

  /** move-freeze.ts: each webhook that is on switched off, all asked for at once so nothing asked since runs before.
   * Refused (503) while the app is away or gives no answer; none is kept to be switched off later. */
  async switchOff(only: ReadonlySet<string> | undefined): Promise<string[]> {
    if (only && ![...only].some((key) => key.startsWith("webhook:"))) return [];
    this.assertAvailable();
    const on = this.mirror.filter((trigger) => trigger.enabled && (!only || only.has(`webhook:${trigger.id}`))).map((trigger) => trigger.id);
    const done = await Promise.all(on.map((id) => this.patch(id, { enabled: false }).then(() => `webhook:${id}`, (error: Error) => {
      if (statusOf(error) === 503) throw error;
      console.warn(`move freeze: could not switch webhook ${id} off (${error.message})`);
      return null;
    })));
    return done.filter((key): key is string => key !== null);
  }

  authorize(endpointId: string, secret: string): boolean {
    this.assertAvailable();
    const trigger = this.mirror.find((candidate) => candidate.endpointId === endpointId);
    return Boolean(trigger && secretMatches(secret, trigger.secretHash));
  }

  async receive(endpointId: string, secret: string, event: WebhookEvent): Promise<WebhookReceiveResult> {
    this.assertAvailable();
    return await this.deliver(endpointId, event, { secret, byPerson: false }) as WebhookReceiveResult;
  }

  async test(id: string, payload: JsonValue = TEST_PAYLOAD, check?: () => void): Promise<WebhookReceiveResult | null> {
    this.assertAvailable();
    return this.deliver(id, testEvent({}, payload), { secret: "", byPerson: true, check });
  }

  /** One delivery: `to` is its endpoint, or for the person's own test the webhook's id. `again` is the webhook a room
   * delivery first came to, once the post of the same id it waited for has ended. */
  private async deliver(
    to: string, sent: WebhookEvent, how: { secret: string; byPerson: boolean; check?: () => void; again?: StoredWebhookTrigger },
  ): Promise<WebhookReceiveResult | null> {
    const { secret, byPerson, again } = how;
    const thrown: Thrown = {};
    let trigger!: StoredWebhookTrigger;
    let event = sent;
    let key = "";
    let requested = "";
    let now = 0;
    let freshId = "";
    let waiting: Promise<unknown> | undefined;
    let posting: Promise<WebhookReceiveResult> | undefined;
    const steps = {
      "bot-state": () => ({ state: this.options.botState(trigger.botId) }),
      "find-run": () => (requested ? { run: this.options.findRun?.(trigger.id, requested)?.id ?? null } : null),
      "pending-runs": () => ({ pending: this.options.pendingRuns?.(trigger.id) ?? 0 }),
    };
    let threadId = "";
    const effects = {
      "resolve-thread": () => {
        if (trigger.delivery !== "post") return null;
        if (!this.options.post) throw refusal(503, "This server cannot post webhook messages to chat");
        threadId = this.options.resolvePostThread?.(publicTrigger(trigger), false) ?? "";
        return { threadId: threadId || null };
      },
      post: () => {
        if (!threadId) return null;
        if (!this.unrecorded.has(key)) {
          this.options.post!(trigger.botId, threadId, postText(event.payload));
          if (requested) this.unrecorded.add(key);
          if (this.unrecorded.size > MAX_DELIVERIES) this.unrecorded.delete(this.unrecorded.values().next().value!);
        }
        return {};
      },
      enqueue: () => {
        if (trigger.delivery === "post") return null;
        const deliveryId = requested || freshId;
        const run = this.options.enqueue({
          webhookId: trigger.id, webhookName: trigger.name, prompt: eventPrompt(trigger, event, now, deliveryId), botId: trigger.botId,
          runOn: trigger.runOn, deliveryId, receivedAt: now, sameConversation: trigger.sameConversation,
        });
        return { run: run.id };
      },
    };
    const reply = await this.send("deliver", () => {
      how.check?.();
      const found = byPerson ? this.held(to) : this.mirror.find((candidate) => candidate.endpointId === to);
      if (byPerson) {
        if (!found) return null;
        if (found.delivery === "post" && found.groupId) throw refusal(400, "a room webhook posts through its webhook URL, not the test button");
        event = { ...sent, eventName: testEvent(found, sent.payload).eventName };
      } else if (!found || !secretMatches(secret, found.secretHash) || (again && found.id !== again.id)) {
        throw refusal(401, "Invalid webhook URL or secret");
      }
      trigger = found!;
      const sentId = String(event.deliveryId ?? "").trim();
      // The id is the duplicate key, so it cannot be masked. Refused before the app has the delivery, so recorded here.
      if (holdsSecret(sentId)) {
        const { contentType, eventName, deliveryId } = event;
        if (!byPerson) this.recordRejected(trigger.endpointId, 400, DELIVERY_ID_HOLDS_SECRET, { contentType, eventName, deliveryId });
        throw refusal(400, DELIVERY_ID_HOLDS_SECRET);
      }
      requested = sentId.slice(0, 200);
      key = `${trigger.endpointId}:${requested}`;
      const captured = !byPerson && !again && trigger.verificationPending && !trigger.enabled;
      const room = trigger.delivery === "post" && Boolean(trigger.groupId);
      if (room && !captured && (waiting = this.roomInFlight.get(key))) return null;
      now = this.now();
      freshId = randomUUID();
      let filter: { field: string } | { threw: string } | null = null;
      if (!byPerson) {
        try {
          const field = unmatchedPayloadField(trigger.payloadFilter, event.payload);
          if (field !== null) filter = { field };
        } catch (error) { filter = { threw: (error as Error).message }; }
      }
      return {
        id: trigger.id, endpointId: trigger.endpointId, byPerson, again: Boolean(again), requested, freshId, now, filter,
        event: shownEvent(event), canRoom: Boolean(this.options.roomPost), inFlight: Boolean(requested) && this.roomInFlight.has(key),
      };
    }, { outside: !byPerson, steps: { ...steps, ...effects }, thrown, onReply: (answered) => {
      if (!answered.failed) this.unrecorded.delete(key);
      // Before anything else is sent: the post starts and is known as under way.
      const room = record(record(answered.result).room);
      if (!answered.failed && typeof room.deliveryId === "string" && trigger.delivery === "post" && trigger.groupId) {
        posting = this.postToRoom(trigger, event, room.deliveryId, now);
        // Awaited below, a turn later.
        posting.catch(() => undefined);
      }
    } });
    if (waiting) {
      await waiting.catch(() => undefined);
      try { return await this.deliver(to, sent, { ...how, again: again ?? trigger }); }
      catch (error) {
        // TypeScript records a refusal after the wait against the webhook the delivery came to.
        if (!again && statusOf(error) === 401) await this.rejected(trigger.id, 401, (error as Error).message, sent, true).catch(() => undefined);
        throw error;
      }
    }
    const result = this.ended(reply, thrown);
    return posting ?? received(result);
  }

  /** The rest of a room delivery: the post, then its record, which is kept until the app has it. */
  private postToRoom(trigger: StoredWebhookTrigger, event: WebhookEvent, deliveryId: string, at: number): Promise<WebhookReceiveResult> {
    const key = `${trigger.endpointId}:${deliveryId}`;
    const posting = new Promise<{ attachments: number; threadId: string }>((resolve) => resolve(this.options.roomPost!(publicTrigger(trigger), event.payload)));
    this.roomInFlight.set(key, posting);
    const recorded = (outcome: Row): Promise<WebhookReceiveResult> => {
      const sent = this.send("room-done", () => ({
        id: trigger.id, endpointId: trigger.endpointId, deliveryId, at, now: this.now(), event: shownEvent(event),
        snapshot: this.held(trigger.id) ?? trigger, ...outcome,
      }), { kept: true });
      // Queued ahead of any retry from here on, which finds the record: no longer under way.
      if (this.roomInFlight.get(key) === posting) this.roomInFlight.delete(key);
      // The app away: the sender is told to retry, and the record is made when it returns.
      if (!this.link.ready()) {
        sent.catch((error: unknown) => console.error("webhooks: could not record a room delivery", error));
        return Promise.reject(unavailable());
      }
      return sent.then((reply) => received(this.ended(reply)) as WebhookReceiveResult);
    };
    return posting.then(
      (outcome) => recorded({ ok: true, threadId: outcome.threadId, attachments: outcome.attachments }),
      async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const noted = recorded({ ok: false, status: statusOf(error) ?? 500, message: scrub(message) });
        // The app away: the post's own failure is the answer, and its record is made when it returns.
        await (this.link.ready() ? noted : noted.catch(() => undefined));
        throw error;
      },
    );
  }

  /** `gone` too records against a webhook since removed, as TypeScript does for a delivery that waited on a room post. */
  private async rejected(id: string, status: number, reason: string, event: Partial<WebhookEvent>, gone = false): Promise<void> {
    await this.change("rejected", () => (gone || this.held(id) ? { id, status, reason: scrub(reason), event: shownEvent(event), now: this.now() } : null), { outside: true });
  }

  recordRejected(endpointId: string, statusCode: number, reason: string, event: Partial<WebhookEvent> = {}): void {
    const trigger = this.mirror.find((candidate) => candidate.endpointId === endpointId);
    if (!trigger) return;
    this.rejected(trigger.id, statusCode, reason, event).catch((error: unknown) => console.error("webhooks: could not record a refused delivery", (error as Error).message));
  }

  recordUnauthorized(endpointId: string, event: Partial<WebhookEvent> = {}): void {
    const trigger = this.mirror.find((candidate) => candidate.endpointId === endpointId);
    if (!trigger) return;
    const id = trigger.id;
    const waiting = this.refusedSecrets.get(id);
    const shown = shownEvent(event);
    if (waiting) {
      waiting.count++;
      waiting.event = shown;
      return;
    }
    this.refusedSecrets.set(id, { count: 1, event: shown });
    this.change("unauthorized", () => {
      const counted = this.refusedSecrets.get(id);
      this.refusedSecrets.delete(id);
      return counted && this.held(id) ? { id, ...counted, now: this.now() } : null;
    }, { outside: true }).catch(() => { this.refusedSecrets.delete(id); });
  }

  /** Lets what was already asked finish, while the app runs. */
  async close(): Promise<void> {
    if (this.link.ready() && (this.pumping || this.queue.length)) {
      const until = Date.now() + DRAIN_MS;
      while (this.link.ready() && (this.pumping || this.queue.length) && Date.now() < until) await new Promise((done) => setTimeout(done, 10));
    }
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    for (const op of this.queue.splice(0)) op.reject(unavailable());
  }
}

/** The server's webhooks: its own manager, or, while the Python app owns webhooks.json, the client of that app. */
export function createWebhooks(app: { webhooksOwner: "here" | "app"; webhooksLink: WaitsLink | null; onClose(close: () => Promise<void>): void }, options: WebhookManagerOptions): Webhooks {
  if (app.webhooksOwner !== "app" || !app.webhooksLink) return new WebhookManager(options);
  const webhooks = new AppWebhooks({ ...options, link: app.webhooksLink });
  app.onClose(() => webhooks.close());
  return webhooks;
}
