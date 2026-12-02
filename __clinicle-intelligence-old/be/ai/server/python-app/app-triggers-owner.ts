// Slice 7f: while the group `automation-app-events` is on, the Python app owns app-triggers.json
// (be/app/src/clinicle_app/automation/app_events_owner.py) and nothing here loads or writes that file. This server keeps
// the connected-apps service, its token, the long-poll and reconciliation (app-triggers.ts's own control flow, run over
// this server's copy), the input checks, the prompts and the routine runs, and sends the app one operation at a time, in
// its own order. Each polled batch goes to the app (`receive`); the cursor in its reply is what this server next acks.
// Fixed at start, never switched while it runs: rolling back is taking the group out of OMB_PYTHON_ROUTES and
// restarting.
//
// - Every reply holds the app's records, and its attempts when they are read; this server's copy is one reply behind.
// - While the app is not running, nothing is polled, changes, a move's switching off among them, are refused (503) and
//   nothing here writes in its place. A deleted bot's automations wait, and are removed once it runs.
// - A batch whose operation got no reply is not acked: the app's file is read again, and what it had not saved comes
//   back from the service, where each event's run receipt stops a second run.
//
// Security invariants:
// - On the app's own socket under this server's own principal (`s1.`), and the app refuses unless launched as owner.
// - The service's token and address never reach the app, and the app calls nothing outside this server.
// - An event's data never reaches the app. It gets the event's place in the queue, kind, id and time, the one-line
//   preview TypeScript keeps, and which of its own records the event names.
// - No held secret reaches the app in anything new: previews, ids and the service's words are masked, and a new
//   definition holding a held value or a webhook secret, plain or percent-encoded, is refused.
// - The app asks only about a batch in flight, only about an event and a switched-on automation bound to it, each
//   question once and each after the answer that lets it be asked (a run only for an event that matched, has no run
//   yet, joined none and is under the waiting limit), and gives no argument this server uses: runs and prompts are made
//   from this server's own event and copy.
// - The server acks no further than the batches it sent, and a frame names the bot of its record.
// - A reply's records are checked against the file's own schema, and a reply is read up to APP_EVENTS_REPLY_MAX bytes.
import { HELD_SECRET_MASK } from "../../shared/redact.ts";
import { eventBlock, eventPreview, eventPrompt, matchesFilter, mergeEventBlock } from "../app-events.ts";
import {
  AppTriggerError, AppTriggerManager, attemptSchema, DEFAULT_MAX_PENDING_RUNS, DELETED_RUN_CANCELLED, MAX_ATTEMPTS, PAUSED_RUN_CANCELLED, POLL_WAIT_S, storedSchema,
  type AppTriggerInput, type AppTriggerManagerOptions, type AppTriggerPatch, type AppTriggers, type StoredTrigger,
} from "../app-triggers.ts";
import type { BrokerEvent } from "../app-trigger-broker.ts";
import { GMAIL_APP, type AppEventAttempt, type AppTriggersSnapshot } from "../../shared/app-triggers.ts";
import { PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { appFailure, type WaitQuestion, type WaitsLink } from "./waits-owner.ts";
import { holdsSecret, scrub } from "./webhooks-owner.ts";

export const APP_EVENTS_OWNER_PATH = "/internal/auto-app";
export const APP_EVENTS_REPLY_MAX = 64 * 1024 * 1024;
/** The deepest a new definition's settings may nest: the app reads and writes them by recursion. */
export const APP_CONFIG_DEPTH_MAX = 64;
export const APP_TRIGGER_HOLDS_SECRET = "This automation holds a saved password or key, which stays in this server. Save it without that value.";
export const APP_TRIGGER_TOO_DEEP = "This automation's settings are nested too deeply.";
/** How long this server's stop waits for operations already asked. */
const DRAIN_MS = 2_000;
const RETRY_MS = 500;
const RETRY_MAX_MS = 5_000;

type Row = Record<string, unknown>;
type Deleted = { at: number; trigger: StoredTrigger };

interface Reply {
  pollerId: string;
  cursor: number;
  unreadable: boolean;
  /** Unreadable to the app alone: a record nests deeper than it walks. */
  tooDeep?: true;
  triggers: StoredTrigger[];
  deleted: Deleted[];
  /** Every attempt the app holds: on a load, and after an operation that failed. */
  attempts?: AppEventAttempt[];
  frames: Array<{ kind: "app-trigger"; botId: string; trigger: StoredTrigger } | { kind: "app-trigger.attempt"; botId: string; attempt: AppEventAttempt }>;
  failed?: { message: string; code?: string; question?: true };
}

const record = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? value as Row : {});
const unavailable = () => new AppTriggerError(PYTHON_APP_UNAVAILABLE, 503);

/** The record as the app holds it (its key order is TypeScript's), once it passes the file's schema. */
function checked<T>(schema: { safeParse(value: unknown): { success: boolean } }, value: unknown): T {
  if (!schema.safeParse(value).success) throw new Error("the Python app's app-events reply holds a record this server cannot read");
  return value as T;
}

function readReply(value: unknown): Reply {
  const reply = record(value);
  const { pollerId, cursor, unreadable, triggers, deleted, attempts, frames } = reply;
  if (typeof pollerId !== "string" || typeof cursor !== "number" || typeof unreadable !== "boolean" || !Array.isArray(triggers) ||
    !Array.isArray(deleted) || !Array.isArray(frames) || (attempts !== undefined && !Array.isArray(attempts))) {
    throw new Error("the Python app's app-events reply cannot be read");
  }
  const trigger = (row: unknown) => checked<StoredTrigger>(storedSchema, row);
  const attempt = (row: unknown) => checked<AppEventAttempt>(attemptSchema, row);
  const records = (triggers as unknown[]).map(trigger);
  // A frame's bot decides who is told of it: it must be the bot of a record in this reply.
  const owned = (id: string, botId: unknown): botId is string => records.some((one) => one.id === id && one.botId === botId);
  return {
    ...(reply as unknown as Reply),
    triggers: records,
    deleted: (deleted as unknown[]).map((row) => {
      const { at, trigger: held } = record(row);
      if (typeof at !== "number") throw new Error("the Python app's app-events reply holds a removal this server cannot read");
      return { at, trigger: trigger(held) };
    }),
    ...(attempts ? { attempts: (attempts as unknown[]).map(attempt) } : {}),
    frames: (frames as unknown[]).map((frame) => {
      const { kind, botId, trigger: row, attempt: one } = record(frame);
      if (kind === "app-trigger") {
        const shown = trigger(row);
        if (shown.botId === botId && owned(shown.id, botId)) return { kind, botId, trigger: shown };
      }
      if (kind === "app-trigger.attempt") {
        const shown = attempt(one);
        if (owned(shown.triggerId, botId)) return { kind, botId, attempt: shown };
      }
      throw new Error("the Python app's app-events reply holds a frame this server cannot read");
    }),
  };
}

/** Every string of a value, keys included, with held secrets and webhook secrets masked. */
function masked<T>(value: T): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) return value.map(masked) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), masked(item)])) as T;
}

/** Refuses a new definition's value that holds a secret (a number too), or nests too deep. Walked without recursion. */
function assertSendable(value: unknown): void {
  const left: Array<[unknown, number]> = [[value, 0]];
  while (left.length) {
    const [item, depth] = left.pop()!;
    if (depth > APP_CONFIG_DEPTH_MAX) throw new AppTriggerError(APP_TRIGGER_TOO_DEEP, 400);
    const words = typeof item === "string" || typeof item === "number" ? [String(item)] : item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : [];
    if (words.some(holdsSecret)) throw new AppTriggerError(APP_TRIGGER_HOLDS_SECRET, 400);
    if (item && typeof item === "object") for (const inner of Object.values(item)) left.push([inner, depth + 1]);
  }
}

/** What each question is asked after, in the app's order (a filtered event's receipt: after `matches`). */
const ASKED_AFTER: Record<string, string> = { matches: "bot-state", receipt: "bot-state", merge: "receipt", pending: "merge", enqueue: "pending" };

/** The same record object with another's keys, in the other's order. */
function replaceWith(target: Row, source: Row): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, structuredClone(source));
}

/** A record's changed fields as they may be sent. What a person or bot wrote is refused where it holds a secret, never
 * altered; the service's words are masked. */
function outgoing(assign: Row): Row {
  for (const key of ["name", "prompt", "config", "filter"]) if (key in assign) assertSendable(assign[key]);
  return masked(assign);
}

/** What changed from one record to another, as the app applies it: keys removed (or moved to the end, as a delete and a
 * later set leave them), then keys set, new ones in their order. */
function patchOf(before: object, after: object): { assign: Row; drop: string[] } {
  const was = Object.keys(before), assign: Row = {};
  const drop = was.filter((key) => (after as Row)[key] === undefined);
  let last = -1;
  for (const [key, value] of Object.entries(after)) {
    if (value === undefined) continue;
    const at = was.indexOf(key);
    if (at !== -1 && at < last) drop.push(key);
    else if (at !== -1) {
      last = at;
      if (JSON.stringify((before as Row)[key]) === JSON.stringify(value)) continue;
    }
    assign[key] = value;
  }
  return { assign, drop };
}

/** A working copy's own changes since `sent`, to be made on the record `held` as it is now. A field a batch changed
 * meanwhile is not removed: TypeScript's manager looks at the live record before it removes one. */
function changesOn(held: object, sent: object, copy: object): { assign: Row; drop: string[] } {
  const { assign, drop } = patchOf(sent, copy);
  return { assign, drop: drop.filter((key) => key in assign || JSON.stringify((held as Row)[key]) === JSON.stringify((sent as Row)[key])) };
}

/** Of a failure's words only its message and a file's error code are taken (appFailure): this owner sends no status. */
const failure = ({ message, code }: NonNullable<Reply["failed"]>) => appFailure({ message, code });

export class AppOwnedTriggers extends AppTriggerManager {
  private readonly link: WaitsLink;
  /** Operations, one at a time in this server's order. */
  private lane: Promise<unknown> = Promise.resolve();
  /** The app's records have been read at least once; and the running app's, since it started or last failed. */
  private loaded = false;
  private fresh = false;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private loadFailures = 0;
  private waiting: Array<{ resolve(): void; reject(error: Error): void }> = [];
  /** The poll is waiting for the app: its next load cuts that wait short. A load after a failed operation does not
   * cut a failed batch's backoff. */
  private awaited = true;
  /** Deleted bots whose automations are being removed. */
  private readonly removing = new Set<string>();
  private tooDeep = false;
  /** The furthest batch ack sent: records read again may hold no cursor past it. */
  private ackSent = 0;
  /** Switchings off asked and not yet made: nothing is polled meanwhile. */
  private switching = 0;
  /** Automations being switched off, and by how many callers: a run a batch queues for one is cancelled. */
  private readonly pausing = new Map<string, number>();
  /** Each working copy's record in this server's copy, and as the app last had it. */
  private readonly drafts = new WeakMap<StoredTrigger, { held: StoredTrigger; sent: StoredTrigger; unset: string[] }>();

  constructor({ link, ...options }: AppTriggerManagerOptions & { link: WaitsLink }) {
    super(options, { read: false });
    this.link = link;
    link.onReady(() => {
      this.fresh = false;
      this.awaited = true;
      this.loadFailures = 0;
      this.refresh();
    });
    this.refresh();
  }

  // ---- Operations ----

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lane.then(work);
    this.lane = next.catch(() => undefined);
    return next;
  }

  private current(): boolean {
    return !this.closed && this.fresh && this.link.ready();
  }

  private async load(): Promise<void> {
    const reply = readReply(await this.link.send("load", { now: this.now(), pollerId: this.pollerId }, () => null));
    if (!reply.attempts) throw new Error("the Python app's load has no attempts");
    this.apply(reply, this.loaded ? Math.max(this.cursor, this.ackSent) : reply.cursor);
    this.loadFailures = 0;
    this.loaded = this.fresh = true;
    for (const one of this.waiting.splice(0)) one.resolve();
    if (this.awaited) {
      this.awaited = false;
      this.wake();
    }
  }

  /** Reads the running app's records, trying again until it has. */
  private refresh(): void {
    if (this.closed || this.retry) return;
    this.queued(async () => { if (!this.fresh && !this.closed && this.link.ready()) await this.load(); }).catch((error: unknown) => {
      if (++this.loadFailures === 1) console.error(`app events: the Python app has not loaded them (${(error as Error).message}); trying again`);
      if (this.closed || this.retry) return;
      this.retry = setTimeout(() => { this.retry = null; this.refresh(); }, Math.min(RETRY_MS * this.loadFailures, RETRY_MAX_MS));
      this.retry.unref?.();
    });
  }

  /** One operation, after those asked before it, with the running app's records read first. `body` is made as it is
   * sent, from the copy the operation before it left; null sends nothing, and what it throws is the caller's. */
  private send(name: string, body: () => object | null, question: WaitQuestion = () => null): Promise<Reply | null> {
    return this.queued(async () => {
      if (this.closed || !this.link.ready()) throw unavailable();
      if (!this.fresh) await this.load().catch((error: unknown) => this.unanswered(name, error));
      let sent: object | null;
      try {
        sent = body();
      } catch (error) {
        // It may have changed this copy before it threw.
        this.readAgain();
        throw error;
      }
      if (sent === null) return null;
      const ack = (sent as { ack?: number }).ack ?? 0;
      this.ackSent = Math.max(this.ackSent, ack);
      let reply: Reply;
      try {
        reply = readReply(await this.link.send(name, sent, question));
      } catch (error) {
        return this.unanswered(name, error);
      }
      this.apply(reply, Math.max(this.cursor, ack));
      return reply;
    });
  }

  /** The records are read from the app again before anything else is sent. */
  private readAgain(): void {
    this.fresh = false;
    queueMicrotask(() => this.refresh());
  }

  /** An operation that got no answer may or may not have happened. */
  private unanswered(name: string, error: unknown): never {
    this.readAgain();
    console.error(`app events: ${name} got no answer (${(error as Error).message})`);
    throw unavailable();
  }

  private async change(name: string, body: () => object | null): Promise<void> {
    const failed = (await this.send(name, body))?.failed;
    if (failed) throw failure(failed);
  }

  /** `furthest`: no cursor past it is taken, so the service is never told of events as handled that were not sent. */
  private apply(reply: Reply, furthest: number): void {
    this.pollerId = reply.pollerId;
    this.cursor = Math.min(reply.cursor, furthest);
    this.unreadable = reply.unreadable;
    this.tooDeep = reply.tooDeep === true;
    // A record keeps its object, as TypeScript's manager changes it in place.
    const known = new Map<string, StoredTrigger[]>();
    for (const trigger of this.triggers) known.set(trigger.id, [...known.get(trigger.id) ?? [], trigger]);
    this.triggers = reply.triggers.map((next) => {
      const held = known.get(next.id)?.shift();
      if (!held) return next;
      replaceWith(held, next);
      return held;
    });
    this.deleted = reply.deleted;
    for (const frame of reply.frames) if (frame.kind === "app-trigger.attempt") this.attemptLog.push(frame.attempt);
    if (this.attemptLog.length > MAX_ATTEMPTS) this.attemptLog.splice(0, this.attemptLog.length - MAX_ATTEMPTS);
    if (reply.attempts) this.attemptLog = reply.attempts;
    for (const frame of reply.frames) {
      try { this.options.emit?.(frame); } catch (error) { console.error("app events: could not tell the clients", error); }
    }
  }

  // ---- The manager's changes, each an operation ----

  /** Throws (503) unless the app runs and its records have been read. */
  assertReachable(): void {
    if (this.closed || !this.link.ready() || !this.loaded) throw unavailable();
  }

  protected override assertWritable(): void {
    this.assertReachable();
    super.assertWritable();
  }

  override snapshot(): AppTriggersSnapshot {
    this.assertReachable();
    return super.snapshot();
  }

  override async runNow(id: string) {
    this.assertReachable();
    return super.runNow(id);
  }

  override async create(input: AppTriggerInput) {
    this.assertWritable();
    const { name, prompt, filter, config, sourceThreadId, id } = input;
    assertSendable([name, prompt, filter, config, sourceThreadId, id]);
    return super.create(input);
  }

  /** A Gmail search composed from the filter may hold a value the filter's fields did not show: refused, as they are. */
  protected override assertDefinition(config: Record<string, unknown>): void {
    assertSendable(config);
  }

  override async update(id: string, patch: AppTriggerPatch) {
    this.assertWritable();
    const held: Row = this.triggers.find((candidate) => candidate.id === id) ?? {};
    const next: Row = { name: patch.name, prompt: patch.prompt, filter: patch.filter, config: patch.restoreConfig ?? patch.config };
    for (const [key, value] of Object.entries(next)) if (value !== undefined && JSON.stringify(value) !== JSON.stringify(held[key])) assertSendable(value);
    return super.update(id, patch);
  }

  protected override async keepNew(trigger: StoredTrigger): Promise<void> {
    try {
      await this.change("insert", () => ({ record: masked(trigger) }));
    } catch (error) {
      // The service's copy may have no record here: reconciliation removes it.
      this.releasePending = true;
      this.nextReconcileAt = this.now();
      throw error;
    }
  }

  protected override async keepRemoved(trigger: StoredTrigger, id: string): Promise<void> {
    await this.change("remove", () => {
      const at = this.triggers.indexOf(trigger);
      // Left out of this copy now, so that the reply's records keep their own objects when two share an id.
      this.triggers = this.triggers.filter((candidate) => candidate !== trigger);
      this.options.runs.cancelQueued(id, DELETED_RUN_CANCELLED);
      return { id, at, now: this.now() };
    });
  }

  protected override async keepRestored(trigger: StoredTrigger, entry: Deleted): Promise<void> {
    await this.change("restore", () => {
      const { assign, drop } = patchOf(entry.trigger, trigger);
      return { id: entry.trigger.id, at: entry.at, assign: outgoing(assign), drop };
    });
  }

  protected override draft(held: StoredTrigger): StoredTrigger {
    const copy = structuredClone(held);
    this.drafts.set(copy, { held, sent: structuredClone(held), unset: [] });
    return copy;
  }

  /** Marks an automation as being switched off; the returned function takes this caller's mark away. */
  private switchingOff(id: string): () => void {
    this.pausing.set(id, (this.pausing.get(id) ?? 0) + 1);
    return () => {
      const left = this.pausing.get(id)! - 1;
      if (left) this.pausing.set(id, left);
      else this.pausing.delete(id);
    };
  }

  /** Sends what a working copy changed since the app last had it, then takes the record as the app now holds it. */
  private async push(copy: StoredTrigger, save: boolean): Promise<void> {
    const draft = this.drafts.get(copy)!;
    let gone = false;
    await this.change("edit", () => {
      const at = this.triggers.indexOf(draft.held);
      // Removed since: nothing of it is written, as TypeScript's save writes none of a record no longer in its list.
      gone = at === -1;
      const { assign, drop } = gone ? { assign: {}, drop: [] } : changesOn(draft.held, draft.sent, copy);
      if (!gone) drop.push(...draft.unset);
      if (!save && !Object.keys(assign).length && !drop.length) return null;
      return { at, id: copy.id, assign: outgoing(assign), drop, save };
    });
    if (!gone) replaceWith(copy, draft.held);
    draft.sent = structuredClone(copy);
    draft.unset = [];
  }

  protected override staged(copy: StoredTrigger): Promise<void> {
    return this.push(copy, false);
  }

  protected override keepEdit(copy: StoredTrigger): Promise<void> {
    return this.push(copy, true);
  }

  protected override async edit(held: StoredTrigger, patch: AppTriggerPatch, next: Parameters<AppTriggerManager["edit"]>[2]): Promise<void> {
    const copy = this.draft(held);
    // What TypeScript removes whether or not it reads as set: the app may keep the place of a value it could not read.
    this.drafts.get(copy)!.unset = [...(next.filter ? [] : ["filter"]), ...(patch.sameConversation === false ? ["sameConversation"] : [])];
    // Until the app has the pause, a batch in flight still sees it on: what that batch queues is cancelled too.
    const done = patch.enabled === false ? this.switchingOff(held.id) : undefined;
    try {
      await super.edit(copy, patch, next);
    } finally {
      done?.();
    }
    // Removed meanwhile: the caller still answers with the record as changed.
    if (!this.triggers.includes(held)) replaceWith(held, copy);
  }

  protected override async save(): Promise<void> {
    await this.change("save", () => ({}));
  }

  protected override noteDrops(copy: StoredTrigger, dropped: Parameters<AppTriggerManager["noteDrops"]>[1]): void {
    // Batches may have changed the record since the copy was made (its counts of skipped events too).
    const draft = this.drafts.get(copy)!;
    const { assign, drop } = changesOn(draft.held, draft.sent, copy);
    const now = structuredClone(draft.held) as Row;
    for (const key of drop) delete now[key];
    draft.sent = structuredClone(draft.held);
    replaceWith(copy, Object.assign(now, assign));
    super.noteDrops(copy, dropped);
  }

  protected override emitTrigger(trigger: StoredTrigger): void {
    // A working copy's record as it is now, which batches may have changed since the copy's last push.
    super.emitTrigger(this.drafts.get(trigger)?.held ?? trigger);
  }

  protected override async reconcileNow(): Promise<void> {
    // A copy that is not the app's latest, or empty only because the app cannot walk the file, would have the service's
    // wanted automations removed as strays.
    if (!this.current() || this.tooDeep) throw unavailable();
    await super.reconcileNow();
  }

  // ---- The poll ----

  protected override pollable(): boolean {
    if (!this.current()) this.awaited = true;
    return this.switching === 0 && this.current() && super.pollable();
  }

  override async pollOnce(signal?: AbortSignal, waitS = POLL_WAIT_S): Promise<number> {
    const { events, cursor } = await this.options.broker.poll({ after: this.cursor, waitS, poller: this.pollerId, signal });
    if (events.length || cursor > this.cursor) await this.receive(events, cursor);
    return events.length;
  }

  override async receive(events: BrokerEvent[], cursor: number): Promise<void> {
    const thrown: { error?: unknown } = {};
    const reply = await this.send("receive", () => ({ now: this.now(), ack: cursor, events: events.map((event) => this.shownEvent(event)) }), this.asking(events, thrown));
    const failed = reply?.failed;
    if (!failed) return;
    if (failed.question && thrown.error !== undefined) throw thrown.error;
    throw failure(failed);
  }

  /** What of an event reaches the app. Its data stays here. */
  private shownEvent(event: BrokerEvent): Row {
    const remote = event.triggerId && this.triggers.some((trigger) => trigger.remote.triggerId === event.triggerId) ? event.triggerId : null;
    const account = event.kind === "account_expired" ? event.event.data?.connected_account_id : undefined;
    const id = scrub(event.id);
    return {
      // The app counts a failing event by its id: two ids hidden whole stay apart by their place in the queue.
      seq: event.seq, id: id === HELD_SECRET_MASK ? `${id}#${event.seq}` : id, kind: event.kind, trigger: remote, receivedAt: event.receivedAt,
      account: this.triggers.some((trigger) => trigger.accountId === account) ? account : null,
      // Only an event some automation is bound to is ever recorded.
      preview: remote ? eventPreview(event.event.data ?? {}, scrub) ?? null : null,
    };
  }

  /** The questions a batch's operation may be asked, each once about one event and one automation bound to it. */
  private asking(events: readonly BrokerEvent[], thrown: { error?: unknown }): WaitQuestion {
    const asked = new Set<string>(), passed = new Set<string>();
    return (path, ask) => {
      const name = path.startsWith("/v1/auto-app-") ? path.slice("/v1/auto-app-".length) : "";
      const at = record(ask);
      const event = typeof at.event === "number" ? events[at.event] : undefined;
      const trigger = typeof at.trigger === "number" ? this.triggers[at.trigger] : undefined;
      if (!event || !trigger || (event.kind !== "message" && event.kind !== "test") || !event.triggerId ||
        trigger.remote.triggerId !== event.triggerId || !trigger.enabled) return null;
      const pair = `${String(at.event)}:${String(at.trigger)}`, key = `${name}:${pair}`;
      const before = name === "receipt" && trigger.filter && trigger.app !== GMAIL_APP ? "matches" : ASKED_AFTER[name];
      if (asked.has(key) || (before && !passed.has(`${before}:${pair}`))) return null;
      /** The answer lets the next question be asked. */
      const goOn = (go: boolean) => { if (go) passed.add(key); };
      const data = event.event.data ?? {};
      const block = () => eventBlock(trigger, { id: event.id, receivedAt: event.receivedAt, test: event.kind === "test", data });
      const { runs } = this.options;
      const steps: Record<string, () => object> = {
        "bot-state": () => { const state = this.options.botState(trigger.botId); goOn(state !== "missing"); return { state }; },
        matches: () => { const matches = matchesFilter(trigger.app, trigger.filter, data); goOn(matches); return { matches }; },
        receipt: () => { const run = runs.receipt(trigger.id, event.id)?.id ?? null; goOn(run === null); return { run }; },
        merge: () => {
          const added = block();
          const run = runs.merge(trigger.id, event.id, trigger.sameConversation === true, (prompt) => mergeEventBlock(prompt, added))?.id ?? null;
          goOn(run === null);
          return { run };
        },
        pending: () => { const pending = runs.pending(trigger.id); goOn(pending < DEFAULT_MAX_PENDING_RUNS); return { pending }; },
        enqueue: () => {
          const run = runs.enqueue({
            webhookId: trigger.id, webhookName: trigger.name, prompt: eventPrompt(trigger.prompt, block()), botId: trigger.botId,
            runOn: trigger.runOn, deliveryId: event.id, receivedAt: event.receivedAt, eventSource: "app",
            sameConversation: trigger.sameConversation,
          }).id;
          // Cancelled before it can start: a run is started a turn after it is queued.
          if (this.pausing.has(trigger.id)) runs.cancelQueued(trigger.id, PAUSED_RUN_CANCELLED);
          return { run };
        },
      };
      if (!Object.hasOwn(steps, name)) return null;
      asked.add(key);
      try {
        return steps[name]!();
      } catch (error) {
        thrown.error = error;
        return { threw: { message: scrub(error instanceof Error ? error.message : String(error)) } };
      }
    };
  }

  // ---- What waits for the app ----

  /** Once the running app's records are held; refused when this server closes. */
  private ready(): Promise<void> {
    if (this.current()) return Promise.resolve();
    if (this.closed) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => { this.waiting.push({ resolve, reject }); });
  }

  removeForBot(botId: string): void {
    if (this.removing.has(botId)) return;
    this.removing.add(botId);
    void this.removal(botId).catch((error: unknown) => console.error(`automations: could not remove deleted bot ${botId}'s app event yet`, error))
      .finally(() => this.removing.delete(botId));
  }

  private async removal(botId: string): Promise<void> {
    for (;;) {
      await this.ready();
      try {
        // Asked at once, as TypeScript's are: two records under one id are removed as it removes them.
        await Promise.all(this.list().filter((candidate) => candidate.botId === botId).map((trigger) => this.remove(trigger.id)));
        return;
      } catch (error) {
        if (this.current()) throw error;
      }
    }
  }

  sweepOrphans(exists: (botId: string) => boolean): void {
    this.ready().then(() => {
      for (const botId of new Set(this.list().map((trigger) => trigger.botId))) if (!exists(botId)) this.removeForBot(botId);
    }, () => undefined);
  }

  /** move-freeze.ts: each automation that is on switched off. Refused (503) while the app is away or gives no answer;
   * none is kept to be switched off later. */
  async switchOff(only: ReadonlySet<string> | undefined): Promise<string[]> {
    if (only && ![...only].some((key) => key.startsWith("app-event:"))) return [];
    this.switching++;
    try {
      // The running app's records, read now if need be; with current ones the marks below are made at once.
      if (!this.current()) await this.send("switch-off", () => null);
      const done: string[] = [];
      const on = this.list().filter((trigger) => trigger.enabled && (!only || only.has(`app-event:${trigger.id}`)));
      // Marked all at once: a batch in flight may queue a run for one whose turn has not come.
      const marked = on.map((trigger) => this.switchingOff(trigger.id));
      try {
        for (const trigger of on) {
          try { await this.update(trigger.id, { enabled: false }); done.push(`app-event:${trigger.id}`); }
          catch (error) {
            if ((error as { status?: number }).status === 503) throw error;
            console.warn(`move freeze: could not switch app-event ${trigger.id} off (${(error as Error).message})`);
          }
        }
      } finally {
        for (const unmark of marked) unmark();
      }
      return done;
    } finally {
      this.switching--;
      this.wake();
    }
  }

  /** Stops the poll, and while the app runs lets what was already asked finish. */
  async close(): Promise<void> {
    void this.stop();
    if (this.link.ready()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.lane, new Promise((done) => { timer = setTimeout(done, DRAIN_MS); })]);
      clearTimeout(timer);
    }
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    for (const one of this.waiting.splice(0)) one.reject(unavailable());
  }
}

/** The server's app triggers: its own manager, or, while the Python app owns app-triggers.json, the client of that app. */
export function createAppTriggers(
  app: { appEventsOwner: "here" | "app"; appEventsLink: WaitsLink | null; onClose(close: () => Promise<void>): void } | undefined,
  options: AppTriggerManagerOptions,
): AppTriggers {
  if (app?.appEventsOwner !== "app" || !app.appEventsLink) return new AppTriggerManager(options);
  const triggers = new AppOwnedTriggers({ ...options, link: app.appEventsLink });
  app.onClose(() => triggers.close());
  return triggers;
}
