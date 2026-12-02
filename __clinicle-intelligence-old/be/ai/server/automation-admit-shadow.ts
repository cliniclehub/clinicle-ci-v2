// Security invariants of the `admit` shadow (webhook admission, an app-event batch, a wait's settling):
// - Never shown: a webhook's secret, its hash or sealed copy, the webhook key; an endpoint, webhook, trigger, bot,
//   account, event, delivery, wait or run id (each a small number); a name, prompt, label, follow-up, notice text or
//   error text other than the routine manager's own fixed ones; a wait's page, file, program or bot. The app-event
//   broker's token is never read.
// - A webhook payload is shown only as what its payload filter's paths read (under()): a list on the way keeps its
//   places, and what no path reads is null or {}. An app event's data is shown only as the fields the set keys of the
//   filters bound to it name, a value no filter can match as null; whole only when one of them has a `text` filter, which
//   reads all of it. Either may be a patient's (demo workspace only).
// - A comparison is not shown, only counted skipped, when any text in it, as it is or lower-cased as the port compares it
//   (and an app event's data as JSON), holds "whsec_" in any case, the secret the delivery came with (with or without
//   that mark, in any case) or 12 or more characters in a row of it, a held secret, or a run of 32 or more base64url
//   characters, which any webhook's secret, a webhook id and most tokens are (none is unsealed to be looked for). All
//   but the run is also looked for in the texts read on from one field into the next, with nothing or a space between.
// - Nor when what it shows of a payload, event name or filter, or of an app event's data, holds an endpoint id, this
//   webhook's id, this delivery's or an event of this batch's id, a trigger's id, a connected account's or a remote
//   trigger's (one of eight characters or more anywhere in a text, a shorter one as a whole text), or is as a whole text
//   an earlier delivery's id of this endpoint.
// - Only the projection and one JSON.stringify happen inside the decision; checking, counting and sending run on the next
//   turn of the event loop, on that copy (shadowLater): a hook taken away before then is never shown it and counts it
//   dropped. One past 256 KiB is counted dropped too, and so is one whose projection would cost more than 64 Ki units
//   (budget()), where it stops.
// - A recorder that fails counts its decision skipped and gives the manager its own options back.
import type { AppTrigger, AppEventAttempt, AppTriggerFilter } from "../shared/app-triggers.ts";
import { filtersAtSource } from "../shared/app-triggers.ts";
import { heldSecretsState, scrubHeldSecrets } from "../shared/redact.ts";
import { BLOCK_OPEN, FIELDS } from "./app-events.ts";
import type { BrokerEvent } from "./app-trigger-broker.ts";
import type { AppTriggerManagerOptions } from "./app-triggers.ts";
import { holdsHeldSecret } from "./python-app/held-body.ts";
import { shadowed, shadowLater, shadowRoom, shadowSkipped, type HeldCheck, type ShadowSkip } from "./shadow-hook.ts";
import type { Verdict, WaitManagerOptions, WaitNotice, WaitRecord } from "./waits.ts";
import type { WebhookAttempt, WebhookEvent, WebhookManagerOptions, WebhookReceiveResult } from "./webhooks.ts";

type Call = unknown[];
type Row = Record<string, unknown>;

export const SECRET_MARK = "whsec_";
/** The most a comparison's JSON may be, in bytes. */
export const ADMIT_BODY_MAX = 256 * 1024;
const TOKEN_RUN = /[A-Za-z0-9_-]{32,}/;
const ENDPOINT_ID = /wh_[a-z0-9_-]{16}/;
const INDEX = /^\d+$/;
/** The most units a decision's projection may cost: a payload that fits adds at most about 2 ms of Node's loop inside
 * the decision (DECISIONS 55). */
const PROJECTION_UNITS_MAX = 64 * 1024;
/** The units each place in a list costs a projection, charged for the whole list before it is walked, on top of what
 * is read there: it leaves about 2,000 places a decision. */
const LIST_PLACE = 31;
/** The units each step into an object costs a payload's projection, on top of what is read there: a step is a few
 * characters of a body and far more work than one character of a text. */
const OBJECT_STEP = 4;
/** This many characters in a row of the delivery's own secret are taken for a piece of it. */
const SECRET_PART = 12;
const POISONED = "Could not be handled: ";
/** Errors the routine manager throws at an event with these texts and nothing of the event's in them. */
export const KNOWN_ERRORS: ReadonlySet<string> = new Set([
  "Webhook retry history is full; try again later",
  "The assigned MAUS no longer exists",
  "Saved routines could not be read. Repair routines.json before changing them.",
]);

class Tape {
  readonly calls: Call[] = [];
  broken = false;
  thrown: unknown = undefined;
  private readonly maps = new Map<string, Map<unknown, number>>();

  key(kind: string, id: unknown): number {
    let map = this.maps.get(kind);
    if (!map) this.maps.set(kind, (map = new Map()));
    let key = map.get(id);
    if (key === undefined) map.set(id, (key = map.size + 1));
    return key;
  }

  note(make: () => Call): void {
    if (this.broken) return;
    try {
      this.calls.push(make());
    } catch {
      this.broken = true;
    }
  }

  threw(error: unknown, make: () => Call): void {
    this.thrown = error;
    this.note(make);
  }
}

const threwMark = (error: unknown) => ({ threw: error instanceof Error && KNOWN_ERRORS.has(error.message) ? error.message : null });

function recorded<O extends object>(own: O, wrapped: O, tape: Tape, name: keyof O, call: (args: unknown[], answer: unknown) => Call, before = false): void {
  const fn = own[name] as unknown;
  if (typeof fn !== "function") return;
  const original = fn as (...args: unknown[]) => unknown;
  Object.defineProperty(wrapped, name, {
    value: function (this: unknown, ...args: unknown[]): unknown {
      const receiver = this === wrapped ? own : this;
      if (before) tape.note(() => call(args, undefined));
      let answer: unknown;
      try {
        answer = original.apply(receiver, args);
      } catch (error) {
        tape.threw(error, () => (before ? ["threw", threwMark(error).threw] : call(args, threwMark(error))));
        throw error;
      }
      if (!before) tape.note(() => call(args, answer));
      return answer;
    },
    writable: true, enumerable: true, configurable: true,
  });
}

function nothingHeld(): boolean {
  try {
    return heldSecretsState()?.holds === false;
  } catch {
    return false;
  }
}

/** Gives `wrapped` every property `own` has that it does not define, its functions bound to `own`: a method the recorder
 * does not wrap, called while a decision runs, still has its own `this`. Nothing is read until it is asked for. */
function bound<O extends object>(own: O, wrapped: O): void {
  const source = own as Record<PropertyKey, unknown>;
  for (let from: object | null = own; from && from !== Object.prototype; from = Object.getPrototypeOf(from) as object | null) {
    for (const name of Reflect.ownKeys(from)) {
      if (name === "constructor" || Object.hasOwn(wrapped, name)) continue;
      Object.defineProperty(wrapped, name, {
        get: () => { const value = source[name]; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(own) : value; },
        set: (value: unknown) => { source[name] = value; },
        enumerable: true, configurable: true,
      });
    }
  }
}

const primitive = (value: unknown): boolean => value === null || ["string", "number", "boolean"].includes(typeof value);

/** A projection that spent its budget: its comparison is counted dropped, as one too large. */
const OVER_BUDGET = Symbol("admit projection over its budget");

type Spend = (units: number) => void;

/** What a projection may do inside a decision: a unit for each (node, path) it visits and for each character of a text
 * or key it keeps, LIST_PLACE for each place in a list and OBJECT_STEP for each step into an object. Spending more than
 * PROJECTION_UNITS_MAX throws, so the walk stops there. */
function budget(): Spend {
  let left = PROJECTION_UNITS_MAX;
  return (units) => {
    left -= units;
    if (left < 0) throw OVER_BUDGET;
  };
}

const kept = <T>(value: T, spend: Spend): T => {
  if (typeof value === "string") spend(value.length);
  return value;
};

/** What one list of a payload filter's paths does at a node, worked out once for the list however many nodes it reads. */
interface Split {
  /** A path ends here. */
  ends: boolean;
  /** In an object: each first step, and what is left of the paths that take it. */
  steps: ReadonlyArray<[string, string[][]]>;
  /** In a list: the paths that read on in every item, their next step a name. */
  every: ReadonlyArray<readonly string[]>;
  /** In a list: each index a path names, and every path that reads that item. */
  at: ReadonlyMap<number, ReadonlyArray<readonly string[]>>;
}

function split(paths: ReadonlyArray<readonly string[]>): Split {
  const deeper = paths.filter((path) => path.length > 0);
  const every = deeper.filter((path) => !INDEX.test(path[0]!));
  const steps = new Map<string, string[][]>();
  const at = new Map<number, Array<readonly string[]>>();
  for (const [step, ...rest] of deeper) {
    const known = steps.get(step!);
    if (known) known.push(rest);
    else steps.set(step!, [rest]);
    if (!INDEX.test(step!)) continue;
    const named = at.get(Number(step));
    if (named) named.push(rest);
    else at.set(Number(step), [...every, rest]);
  }
  return { ends: deeper.length < paths.length, steps: [...steps], every, at };
}

/** What the payload filter's `paths` read of `node` (webhooks.ts valuesAt): the port finds under each path the values
 * the server does, and no other value of the payload is kept. Throws once it has spent its budget. */
export function under(node: unknown, paths: ReadonlyArray<readonly string[]>, spend: Spend = budget(), splits = new WeakMap<object, Split>()): unknown {
  spend(paths.length || 1);
  let how = splits.get(paths);
  if (!how) splits.set(paths, (how = split(paths)));
  const { ends, steps, every, at } = how;
  if (Array.isArray(node)) {
    // A path ending at a list reads each item itself, a name reads on in every item, an index in one.
    let length = ends || every.length ? node.length : 0;
    for (const index of at.keys()) if (index < node.length && index >= length) length = index + 1;
    spend(length * LIST_PLACE);
    return Array.from({ length }, (_, index) => {
      const item: unknown = node[index];
      const next = at.get(index) ?? every;
      if (!primitive(item) && next.length) return under(item, next, spend, splits);
      spend(next.length || 1);
      if (!primitive(item)) return ends ? {} : null;
      return ends || next.some((path) => path.length === 0) ? kept(item, spend) : null;
    });
  }
  if (node && typeof node === "object") {
    const read: Array<[string, unknown]> = [];
    for (const [step, rest] of steps) {
      if (!Object.prototype.hasOwnProperty.call(node, step)) continue;
      spend(OBJECT_STEP);
      read.push([kept(step, spend), under((node as Row)[step], rest, spend, splits)]);
    }
    return Object.fromEntries(read);
  }
  return ends || !primitive(node) ? kept(node, spend) : null;
}

/** An app event's value as a filter reads it: texts and numbers, in lists too; anything else matches nothing. */
function matchable(value: unknown, spend: Spend): unknown {
  spend(1);
  if (typeof value === "string" || typeof value === "number") return kept(value, spend);
  if (!Array.isArray(value)) return null;
  spend(value.length * LIST_PLACE);
  return value.map((item) => matchable(item, spend));
}

/** The fields of `data` named in `fields`, in its own order, each only as a filter can match it. */
function namedFields(data: unknown, fields: ReadonlySet<string>, spend: Spend): Row {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const named: Array<[string, unknown]> = [];
  for (const key of Object.keys(data)) {
    spend(1);
    if (fields.has(key)) named.push([kept(key, spend), matchable((data as Row)[key], spend)]);
  }
  return Object.fromEntries(named);
}

/** Whether `match` is true of any text in `value`: its strings, object keys, and its numbers', booleans' and nulls' text. */
function anyText(value: unknown, match: (text: string) => boolean): boolean {
  if (typeof value === "string") return match(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return match(String(value));
  if (Array.isArray(value)) return value.some((item) => anyText(item, match));
  if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => match(key) || anyText(inner, match));
  return false;
}

/** Whether `value` holds an endpoint id, or one of `ids`: a long one anywhere in a text, a short one as a whole text. */
function showsId(value: unknown, ids: readonly string[], whole: ReadonlySet<string> = new Set()): boolean {
  const wanted = ids.map((id) => id.trim().toLowerCase()).filter(Boolean);
  const long = wanted.filter((id) => id.length >= 8);
  const short = new Set([...wanted.filter((id) => id.length < 8), ...whole]);
  return anyText(value, (text) => {
    const lower = text.toLowerCase();
    return ENDPOINT_ID.test(lower) || short.has(lower.trim()) || long.some((id) => lower.includes(id));
  });
}

/** Why a comparison is not serialised: `held` when JSON would carry it as something else (routine-shadow.ts
 * notJsonSafe), `large` once its texts and values alone pass the cap, where the walk stops. */
function unsendable(value: unknown): ShadowSkip | null {
  let room = ADMIT_BODY_MAX;
  const walk = (item: unknown, depth: number): ShadowSkip | null => {
    room -= typeof item === "string" ? item.length + 1 : 1;
    if (room < 0) return "large";
    if (typeof item === "string" || typeof item === "boolean" || item === null) return null;
    if (typeof item === "number") return Number.isFinite(item) ? null : "held";
    if (typeof item !== "object" || depth > 32) return "held";
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index += 1) {
        const why = walk(item[index], depth + 1);
        if (why) return why;
      }
      return null;
    }
    for (const key of Object.keys(item)) {
      room -= key.length;
      const why = walk((item as Row)[key], depth + 1);
      if (why) return why;
    }
    return null;
  };
  return walk(value, 0);
}

/** Whether the port could be shown, or build by lower-casing or by joining fields, the webhook secret mark, `secret`
 * (with or without the mark), SECRET_PART characters in a row of it or a held secret from `sent`, or whether a text of
 * it holds a run of characters a secret could be; `asJson` are values whose JSON the port reads as one text. A check
 * that throws says it could. */
export function heldInAdmit(sent: unknown, secret: string, asJson: readonly unknown[] = []): boolean {
  try {
    const lowered = secret.toLowerCase();
    const wanted = lowered.startsWith(SECRET_MARK) ? lowered.slice(SECRET_MARK.length) : lowered;
    const parts = Array.from({ length: Math.max(0, wanted.length - SECRET_PART + 1) }, (_, at) => wanted.slice(at, at + SECRET_PART));
    const scrub = !nothingHeld();
    const shows = (text: string): boolean => {
      const lower = text.toLowerCase();
      if (lower.includes(SECRET_MARK) || (wanted !== "" && lower.includes(wanted)) || (lower.length >= SECRET_PART && parts.some((part) => lower.includes(part)))) return true;
      return scrub && (scrubHeldSecrets(text) !== text || (lower !== text && scrubHeldSecrets(lower) !== lower));
    };
    const holds = (text: string) => TOKEN_RUN.test(text) || shows(text);
    if (holdsHeldSecret([sent, ...asJson], (joined) => shows(joined.replaceAll("\0", "")) || shows(joined.replaceAll("\0", " ")))) return true;
    return anyText(sent, holds) || asJson.some((value) => holds(JSON.stringify(value) ?? ""));
  } catch {
    return true;
  }
}

abstract class Shown<O extends object> {
  readonly options: O;
  protected readonly tape = new Tape();
  private readonly listen: (show: Shown<O> | null) => void;
  private input: Row | null = null;

  protected constructor(own: O, listen: (show: Shown<O> | null) => void) {
    this.listen = listen;
    this.options = Object.create(own) as O;
    this.wrap(own, this.options);
    bound(own, this.options);
  }

  protected abstract wrap(own: O, wrapped: O): void;
  protected abstract project(): Row;
  protected abstract outcome(result: Decided): Row;
  /** The check of what is sent; it holds what it needs, not the recorder, which is gone when it runs. */
  protected abstract held(): HeldCheck;

  protected begin(): void {
    this.input = this.project();
    this.listen(this);
  }

  interrupted(): void {
    this.fault();
  }

  protected guard(work: () => void): void {
    if (this.tape.broken) return;
    try {
      work();
    } catch {
      this.fault();
    }
  }

  private fault(): void {
    this.tape.broken = true;
    try { this.listen(null); } catch { /* nothing more to undo */ }
  }

  end(result: Decided): void {
    try {
      this.listen(null);
    } catch {
      this.tape.broken = true;
    }
    try {
      if (this.tape.broken || !this.input) return shadowSkipped("admit");
      const comparison = { input: this.input, output: this.outcome(result) };
      const why = unsendable(comparison);
      if (why) return shadowSkipped("admit", why);
      showLater(JSON.stringify(comparison), this.held());
    } catch {
      shadowSkipped("admit");
    } finally {
      this.input = null;
    }
  }

  protected threwBy(result: Decided): "call" | "other" | undefined {
    if (!("threw" in result)) return undefined;
    return result.threw === this.tape.thrown && this.tape.thrown !== undefined ? "call" : "other";
  }
}

export type Decided = { returned: unknown } | { threw: unknown };

/** Shows the snapshot `body` on the next turn of the event loop (shadowLater: not to a hook taken away meanwhile). */
function showLater(body: string, held: HeldCheck): void {
  if (Buffer.byteLength(body) > ADMIT_BODY_MAX) return shadowSkipped("admit", "large");
  shadowLater("admit", () => {
    try {
      const { input, output } = JSON.parse(body) as { input: unknown; output: unknown };
      shadowed("admit", input, output, held);
    } catch {
      shadowSkipped("admit", "held");
    }
  });
}

export function decided<T>(show: { end(result: Decided): void } | null, decide: () => T): T {
  if (!show) return decide();
  let value: T;
  try {
    value = decide();
  } catch (error) {
    show.end({ threw: error });
    throw error;
  }
  show.end({ returned: value });
  return value;
}

export function admitShadowed(): boolean {
  return shadowRoom("admit");
}

function opened<S>(make: () => S, undo: () => void): S | null {
  try {
    return make();
  } catch (error) {
    try { undo(); } catch { /* nothing more to undo */ }
    shadowSkipped("admit", error === OVER_BUDGET ? "large" : "held");
    return null;
  }
}

export interface AdmitTrigger { id: string; enabled: boolean; botId: string; endpointId: string; eventTypes?: string[]; payloadFilter?: Record<string, string>; maxPendingRuns?: number }

export interface AdmitView {
  options: WebhookManagerOptions;
  trigger: AdmitTrigger;
  event: WebhookEvent;
  byPerson: boolean;
  now: number;
  secret: string;
  deliveries: readonly { key: string; runId: string }[];
  inFlight: ReadonlyMap<string, unknown>;
  rate: ReadonlyMap<string, readonly number[]>;
  listen(show: WebhookAdmit | null): void;
}

export class WebhookAdmit extends Shown<WebhookManagerOptions> {
  private readonly view: AdmitView;
  private readonly requested: string;

  private constructor(view: AdmitView) {
    super(view.options, (show) => view.listen(show as WebhookAdmit | null));
    this.view = view;
    this.requested = String(view.event.deliveryId ?? "").trim().slice(0, 200);
    this.begin();
  }

  static open(view: AdmitView): WebhookAdmit | null {
    return opened(() => new WebhookAdmit(view), () => view.listen(null));
  }

  attempted(details: Pick<WebhookAttempt, "outcome" | "statusCode"> & Partial<Pick<WebhookAttempt, "deliveryId" | "runId" | "reason">>): void {
    this.tape.note(() => ["attempt", details.outcome, details.statusCode, this.delivery(details.deliveryId),
      details.runId ? this.run(details.runId) : null, details.reason ?? null]);
  }

  saved(): void {
    this.tape.note(() => ["save"]);
  }

  private run(id: string): number | "post" {
    return id === "post" ? "post" : this.tape.key("run", id);
  }

  private delivery(id: string | undefined): number | "new" | null {
    if (id === undefined) return null;
    return id !== "" && id === this.requested ? this.tape.key("delivery", id) : "new";
  }

  private readsPayload(): boolean {
    const filter = this.view.trigger.payloadFilter;
    return !this.view.byPerson && filter != null && Object.keys(filter).length > 0;
  }

  protected wrap(own: WebhookManagerOptions, wrapped: WebhookManagerOptions): void {
    const tape = this.tape;
    recorded(own, wrapped, tape, "botState", ([id], state) => ["botState", tape.key("bot", id), state]);
    recorded(own, wrapped, tape, "findRun", ([, id], found) => ["findRun", tape.key("delivery", id), found && typeof found === "object" && "threw" in found ? found
      : found ? this.run((found as { id: string }).id) : null]);
    recorded(own, wrapped, tape, "pendingRuns", (_args, count) => ["pendingRuns", count === undefined ? null : count]);
    recorded(own, wrapped, tape, "emit", () => ["emit"], true);
  }

  /** The delivery ids of this endpoint's receipts, as they are in a payload that repeats one. */
  private earlier(): Set<string> {
    const prefix = `${this.view.trigger.endpointId}:`;
    return new Set(this.view.deliveries.filter((one) => one.key.startsWith(prefix)).map((one) => one.key.slice(prefix.length).toLowerCase()));
  }

  protected project(): Row {
    const { trigger, event, now, byPerson } = this.view;
    const prefix = `${trigger.endpointId}:`;
    const named = trigger.eventTypes !== undefined && trigger.eventTypes.length > 0;
    const reads = this.readsPayload();
    const ids = this.requested !== "";
    return {
      kind: "webhook", now, byPerson,
      options: (["findRun", "pendingRuns", "emit"] as const).filter((name) => this.view.options[name] != null),
      trigger: {
        enabled: trigger.enabled, bot: this.tape.key("bot", trigger.botId),
        ...(trigger.eventTypes !== undefined ? { eventTypes: trigger.eventTypes } : {}),
        ...(reads ? { payloadFilter: trigger.payloadFilter } : {}),
        ...(trigger.maxPendingRuns != null ? { maxPendingRuns: trigger.maxPendingRuns } : {}),
      },
      event: {
        ...(named && event.eventName !== undefined ? { eventName: event.eventName } : {}),
        delivery: ids ? this.tape.key("delivery", this.requested) : null,
        ...(reads ? { payload: under(event.payload, Object.keys(trigger.payloadFilter ?? {}).map((field) => field.split("."))) } : {}),
      },
      deliveries: ids ? this.view.deliveries.filter((one) => one.key.startsWith(prefix)).map((one) => [this.tape.key("delivery", one.key.slice(prefix.length)), this.run(one.runId)]) : [],
      inFlight: ids ? [...this.view.inFlight.keys()].filter((key) => key.startsWith(prefix)).map((key) => this.tape.key("delivery", key.slice(prefix.length))) : [],
      rate: this.view.rate.get(trigger.endpointId)?.slice() ?? null,
    };
  }

  protected outcome(result: Decided): Row {
    const rate = this.view.rate.get(this.view.trigger.endpointId)?.slice() ?? null;
    const by = this.threwBy(result);
    if (by === "call") return { calls: this.tape.calls, threw: "call", rate };
    if ("threw" in result) {
      const error = result.threw;
      const status = error instanceof Error ? (error as Error & { status?: unknown }).status : undefined;
      return error instanceof Error && typeof status === "number" ? { calls: this.tape.calls, failed: [status, error.message], rate } : { calls: this.tape.calls, threw: "other", rate };
    }
    const value = result.returned as { deliveryId: string } | { receipt: WebhookReceiveResult };
    if ("receipt" in value) {
      const { receipt } = value;
      return { calls: this.tape.calls, receipt: {
        ...(receipt.runId !== undefined ? { run: this.run(receipt.runId) } : {}), delivery: this.delivery(receipt.deliveryId), duplicate: receipt.duplicate,
        ...(receipt.ignored !== undefined ? { ignored: receipt.ignored } : {}) }, rate };
    }
    return { calls: this.tape.calls, admitted: this.delivery(value.deliveryId), rate };
  }

  protected held(): HeldCheck {
    const secret = this.view.secret;
    const ids = [this.requested, this.view.trigger.endpointId, this.view.trigger.id];
    const earlier = this.readsPayload() || this.view.trigger.eventTypes?.length ? this.earlier() : new Set<string>();
    return (sent) => {
      if (heldInAdmit(sent, secret)) return true;
      const { trigger, event } = sent as { trigger: Row; event: Row };
      return showsId([trigger.eventTypes ?? [], trigger.payloadFilter ?? {}, event.eventName ?? "", event.payload ?? ""], ids, earlier);
    };
  }
}

export interface AppEventView {
  options: AppTriggerManagerOptions;
  events: readonly BrokerEvent[];
  ack: number;
  cursor(): number;
  triggers(): readonly AppTrigger[];
  failures: ReadonlyMap<string, number>;
  listen(show: AppEventBatch | null): void;
}

export class AppEventBatch extends Shown<AppTriggerManagerOptions> {
  private readonly view: AppEventView;
  private blockLength: number | null = null;
  private reads: [number, number] | null = null;

  private constructor(view: AppEventView) {
    super(view.options, (show) => view.listen(show as AppEventBatch | null));
    this.view = view;
    this.begin();
  }

  static open(view: AppEventView): AppEventBatch | null {
    return opened(() => new AppEventBatch(view), () => view.listen(null));
  }

  clocked(at: number): void {
    const reads = this.reads;
    if (!reads) this.reads = [at, at];
    else if (at < reads[0]) reads[0] = at;
    else if (at > reads[1]) reads[1] = at;
  }

  block(text: string): void {
    this.blockLength = text.length;
  }

  recorded(attempt: AppEventAttempt): void {
    const tape = this.tape;
    tape.note(() => ["attempt", tape.key("trigger", attempt.triggerId), tape.key("event", attempt.eventId), attempt.outcome,
      attempt.reason === undefined ? null : reasonLabel(attempt.reason), attempt.runId ? tape.key("run", attempt.runId) : null]);
  }

  saved(cursor: number): void {
    this.tape.note(() => ["save", cursor]);
  }

  protected wrap(own: AppTriggerManagerOptions, wrapped: AppTriggerManagerOptions): void {
    const tape = this.tape;
    recorded(own, wrapped, tape, "botState", ([id], state) => ["bot", tape.key("bot", id), state]);
    recorded(own, wrapped, tape, "emit", ([frame]) => {
      const sent = frame as { kind: string; trigger?: { id: string } };
      return sent.kind === "app-trigger" ? ["trigger", tape.key("trigger", sent.trigger!.id)] : ["frame", sent.kind];
    }, true);
    const runs = own.runs;
    const mine = Object.create(runs) as AppTriggerManagerOptions["runs"];
    const run = (answer: unknown) => (answer && typeof answer === "object" ? ("threw" in answer ? answer : tape.key("run", (answer as { id: string }).id)) : null);
    recorded(runs, mine, tape, "receipt", ([trigger, event], seen) => ["receipt", tape.key("trigger", trigger), tape.key("event", event), run(seen)]);
    recorded(runs, mine, tape, "pending", ([trigger], count) => ["pending", tape.key("trigger", trigger), count]);
    recorded(runs, mine, tape, "enqueue", ([input], made) => {
      const one = input as Parameters<AppTriggerManagerOptions["runs"]["enqueue"]>[0];
      return ["enqueue", tape.key("trigger", one.webhookId), tape.key("bot", one.botId), one.runOn, tape.key("event", one.deliveryId), one.receivedAt,
        one.eventSource, one.sameConversation === undefined ? "absent" : one.sameConversation, run(made)];
    });
    const merge = runs.merge;
    Object.defineProperty(mine, "merge", {
      value: (trigger: string, event: string, same: boolean, fold: (prompt: string) => string | null) => {
        let inner: Row | null = null;
        const measured = (prompt: string) => {
          const out = fold(prompt);
          this.guard(() => {
            const start = prompt.indexOf(BLOCK_OPEN);
            inner = { open: start !== -1, events: prompt.split(BLOCK_OPEN).length - 1, tail: prompt.length - start, block: this.blockLength, merged: out !== null };
          });
          return out;
        };
        let joined: ReturnType<typeof merge>;
        try {
          joined = merge.call(runs, trigger, event, same, measured);
        } catch (error) {
          tape.threw(error, () => ["merge", tape.key("trigger", trigger), tape.key("event", event), same, inner, threwMark(error)]);
          throw error;
        }
        tape.note(() => ["merge", tape.key("trigger", trigger), tape.key("event", event), same, inner, run(joined)]);
        return joined;
      },
      writable: true, enumerable: true, configurable: true,
    });
    bound(runs, mine);
    Object.defineProperty(wrapped, "runs", { value: mine, writable: true, enumerable: true, configurable: true });
  }

  protected project(): Row {
    const tape = this.tape;
    const triggers = this.view.triggers();
    // For each remote trigger a filter reads: the fields of its events the set keys name, or null for all of them.
    const read = new Map<string, Set<string> | null>();
    for (const one of triggers) {
      const remote = one.remote.triggerId;
      if (one.filter === undefined || filtersAtSource(one.app) || !remote) continue;
      let fields: Set<string> | null = read.has(remote) ? read.get(remote)! : new Set<string>();
      for (const [key, raw] of Object.entries(one.filter as Record<string, string | undefined>)) {
        if (!raw?.trim()) continue;
        if (key === "text") fields = null;
        else for (const field of FIELDS[key as keyof AppTriggerFilter] ?? []) fields?.add(field);
      }
      read.set(remote, fields);
    }
    const ids = [...new Set(this.view.events.map((event) => event.id))];
    // One budget for the batch; data shown whole is not walked here (unsendable() stops at the cap).
    const spend = budget();
    return {
      kind: "app", cursor: this.view.cursor(), ack: this.view.ack,
      options: this.view.options.emit != null ? ["emit"] : [],
      triggers: triggers.map((one) => this.trigger(one)),
      events: this.view.events.map((event) => {
        const reads = (event.kind === "message" || event.kind === "test") && Boolean(event.triggerId) && read.has(event.triggerId!);
        const fields = reads ? read.get(event.triggerId!)! : null;
        const data = event.event.data ?? {};
        const account = event.event.data?.connected_account_id;
        return {
          seq: event.seq, id: tape.key("event", event.id), ...(event.id.length > 200 ? { cut: tape.key("event", event.id.slice(0, 200)) } : {}),
          kind: event.kind, trigger: event.triggerId ? tape.key("remote", event.triggerId) : null, receivedAt: event.receivedAt,
          ...(event.kind === "account_expired" ? { account: typeof account === "string" ? tape.key("account", account) : null } : {}),
          ...(reads ? { data: fields ? namedFields(data, fields, spend) : data } : {}),
        };
      }),
      failures: ids.filter((id) => this.view.failures.has(id)).map((id) => [tape.key("event", id), this.view.failures.get(id)]),
    };
  }

  private trigger(one: AppTrigger): Row {
    const tape = this.tape;
    return {
      key: tape.key("trigger", one.id), bot: tape.key("bot", one.botId), enabled: one.enabled, app: one.app, runOn: one.runOn,
      remote: one.remote.triggerId === undefined ? null : tape.key("remote", one.remote.triggerId), account: tape.key("account", one.accountId),
      received: one.received, filtered: one.filtered,
      ...(one.filter !== undefined && !filtersAtSource(one.app) ? { filter: one.filter } : {}),
      ...(one.sameConversation !== undefined ? { sameConversation: one.sameConversation } : {}),
      ...(one.skipped !== undefined ? { skipped: one.skipped } : {}),
      ...(one.lastEventAt !== undefined ? { lastEventAt: one.lastEventAt } : {}),
      ...(one.lastRunId !== undefined ? { lastRun: tape.key("run", one.lastRunId) } : {}),
      ...(one.problem !== undefined ? { problem: { kind: one.problem.kind, at: one.problem.at } } : {}),
    };
  }

  protected outcome(result: Decided): Row {
    const ids = [...new Set(this.view.events.map((event) => event.id))];
    const by = this.threwBy(result);
    return {
      calls: this.tape.calls, triggers: this.view.triggers().map((one) => this.trigger(one)), cursor: this.view.cursor(),
      failures: ids.filter((id) => this.view.failures.has(id)).map((id) => [this.tape.key("event", id), this.view.failures.get(id)]),
      clock: this.reads, ...(by ? { threw: by } : {}),
    };
  }

  protected held(): HeldCheck {
    const ids = [...new Set([
      ...this.view.events.flatMap((event) => [event.id, event.triggerId, event.event.data?.connected_account_id]),
      ...this.view.triggers().flatMap((one) => [one.id, one.accountId, one.remote.triggerId]),
    ].filter((id) => typeof id === "string"))];
    return (sent) => {
      const events = (sent as { events?: unknown } | null)?.events;
      if (!Array.isArray(events)) return true;
      const data = events.filter((event) => event && typeof event === "object" && "data" in event).map((event) => event.data as unknown);
      return heldInAdmit(sent, "", data) || showsId(data, ids);
    };
  }
}

function reasonLabel(reason: string): string {
  return reason.startsWith(POISONED) && !KNOWN_ERRORS.has(reason.slice(POISONED.length)) ? "#other" : reason;
}

export interface SettleView {
  options: WaitManagerOptions;
  now: number;
  verdicts: ReadonlyMap<WaitRecord, Verdict>;
  waits(): readonly WaitRecord[];
  listen(show: WaitSettle | null): void;
}

const EXPIRED_HOURS = /after (\S+ hours?)\.$/;

export class WaitSettle extends Shown<WaitManagerOptions> {
  private readonly view: SettleView;

  private constructor(view: SettleView) {
    super(view.options, (show) => view.listen(show as WaitSettle | null));
    this.view = view;
    this.begin();
  }

  static open(view: SettleView): WaitSettle | null {
    return opened(() => new WaitSettle(view), () => view.listen(null));
  }

  saved(): void {
    this.tape.note(() => ["save"]);
  }

  protected wrap(own: WaitManagerOptions, wrapped: WaitManagerOptions): void {
    const tape = this.tape;
    recorded(own, wrapped, tape, "post", ([wait, notice], posted) => ["post", tape.key("wait", wait), (notice as WaitNotice).status,
      posted && typeof posted === "object" && "threw" in posted ? "threw" : Boolean(posted)]);
    recorded(own, wrapped, tape, "followUp", ([wait]) => ["followUp", tape.key("wait", wait)], true);
    recorded(own, wrapped, tape, "settleCard", ([wait, how]) => ["card", tape.key("wait", wait), how], true);
  }

  private row(wait: WaitRecord): Row {
    const ending = wait.ending;
    return {
      key: this.tape.key("wait", wait), kind: wait.condition.kind, createdAt: wait.createdAt, expiresAt: wait.expiresAt, nextCheckAt: wait.nextCheckAt,
      errors: wait.errors, followUp: Boolean(wait.followUp), card: Boolean(wait.cardMessageId),
      ...(ending ? { ending: { status: ending.status, ...(ending.status === "expired" ? { hours: EXPIRED_HOURS.exec(ending.text)?.[1] ?? null } : {}) } } : {}),
    };
  }

  protected project(): Row {
    const waits = this.view.waits();
    const held = new Set(waits);
    return {
      kind: "wait", now: this.view.now, waits: waits.map((wait) => this.row(wait)),
      verdicts: [...this.view.verdicts].filter(([wait]) => held.has(wait)).map(([wait, verdict]) => [this.tape.key("wait", wait), {
        met: verdict.met, ...(verdict.gone !== undefined ? { gone: verdict.gone } : {}), ...(verdict.unlisted !== undefined ? { unlisted: verdict.unlisted } : {}),
        ...(verdict.page ? { page: verdict.page.ok ? { ok: true } : { ok: false, refused: verdict.page.refused } } : {}),
      }]),
    };
  }

  protected outcome(result: Decided): Row {
    const by = this.threwBy(result);
    return { calls: this.tape.calls, waits: this.view.waits().map((wait) => this.row(wait)), ...(by ? { threw: by } : {}) };
  }

  protected held(): HeldCheck {
    return (sent) => heldInAdmit(sent, "");
  }
}
