// Slice 7d: while the group `automation-waits` is on, the Python app owns waits.json (be/app/src/clinicle_app/automation/
// waits_owner.py) and this server builds no WaitManager: nothing here loads or writes that file. This server keeps the
// timer, the probes (the SSRF-guarded page fetch, file stats, `ps`), the posts, cards, notifications and follow-up runs,
// and sends the app one operation at a time, in its own order. Fixed at start, never switched while it runs: rolling back
// is taking the group out of OMB_PYTHON_ROUTES and restarting.
//
// - Every reply holds the app's records as the operation left them: this server's copy, which its synchronous readers
//   use. It is one reply behind what TypeScript's manager would show.
// - A new wait, a cancel, a tick and a move's cancellations are refused (503) while the app is not running, and nothing
//   here writes in its place. A removal and a bot seen busy are kept and sent once it runs again.
// - An app that restarts while this server runs reads the file again; no restart rule applies to waits. An operation
//   that never answered may have removed a wait: once the next reply shows it gone, the follow-up of one posted and
//   fired, and the card of one posted or cancelled, are made if this server has not made them.
//
// Security invariants:
// - On the app's own socket under this server's own principal (`s1.`), and the app refuses unless launched as owner.
// - The app asks only about an operation in flight, and only what that operation does (host.ts `waitQuestion`): it can
//   post, follow up and settle only waits this server's copy holds (a new one only with this server's own input), each
//   once. The follow-up and card are made from this server's record, never from the question's.
// - A new wait whose words hold a held secret, as written, percent-encoded or split across them, is refused here, so no
//   secret this server holds is sent to the app.
// - A tick checks only a condition of a wait in the same reply that named it due, each as often as that reply holds it.
//   This holds the due list to the app's own records, which pass the file's schema; it is no check of them against what
//   this server held before.
// - A reply's records are checked against the file's own schema and an operation's result against its shape; of a
//   failure no code but a file's is taken; a reply is read up to WAITS_REPLY_MAX bytes.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { z } from "zod";

import { WAIT_HOURS } from "../../shared/waits.ts";
import { startDueTimer, type DueTimer } from "../due-timer.ts";
import type { ProcessEntry } from "../wait-probes.ts";
import {
  createdResultSchema, dueWaitSchema, isPage, probesOf, refusedResultSchema, switchedResultSchema, UNREADABLE_WAITS, WaitManager, WaitProber, waitRecordSchema, WAIT_TICK_MS, WAIT_WAKE_MS,
  type CreateWaitResult, type NewWait, type Verdict, type WaitCondition, type WaitManagerOptions, type WaitNotice, type WaitProbes, type WaitRecord, type Waits,
} from "../waits.ts";
import { PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import { AUTOMATION_WAITS_GROUP } from "./groups.ts";
import { holdsHeld } from "./held-body.ts";
import type { InflightRequests } from "./host.ts";
import { PRINCIPAL_HEADER } from "./principal.ts";
import type { PythonSidecar } from "./sidecar.ts";

export { holdsHeld };

export const WAITS_OWNER_PATH = "/internal/auto-wait";
export const WAITS_OP_TIMEOUT_MS = 30_000;
export const WAITS_REPLY_MAX = 32 * 1024 * 1024;
/** How long this server's stop waits for operations it already began or kept. */
const DRAIN_MS = 2_000;
const RETRY_MS = 500;
const RETRY_MAX_MS = 5_000;
/** Tries of a kept operation while the app runs but does not answer it, before it is dropped and logged. */
const KEPT_TRIES = 5;
export const WAIT_HOLDS_SECRET = "This wait holds a saved password or key, which stays in this server. Ask for it without that value.";
const SERVICE_AUTH = { kind: "loopback", scopes: ["admin"], trust: "service" } as const;

/** The app's question about the operation in flight, answered; null for one that operation may not ask. */
export type WaitQuestion = (path: string, ask: unknown) => object | null;

/** How this server reaches the app that owns the waits. */
export interface WaitsLink {
  ready(): boolean;
  /** `listener` each time an app (a restarted one too) becomes ready. */
  onReady(listener: () => void): void;
  /** One operation's reply; throws when there is none to be had (the app gone, too slow, or refusing). */
  send(op: string, body: object, question: WaitQuestion): Promise<unknown>;
}

/** The owner an operation goes to: its path, its group, the entry its questions are answered from, and its longest reply. */
export interface OwnerTarget { path: string; group: string; questions: "waitQuestion" | "hookQuestion" | "appQuestion"; replyMax: number }
const WAITS_TARGET: OwnerTarget = { path: WAITS_OWNER_PATH, group: AUTOMATION_WAITS_GROUP, questions: "waitQuestion", replyMax: WAITS_REPLY_MAX };

export function sidecarWaitsLink({ sidecar, inflight, timeoutMs = WAITS_OP_TIMEOUT_MS, now = Date.now, to = WAITS_TARGET }: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal" | "onReady">;
  inflight: InflightRequests;
  timeoutMs?: number;
  now?: () => number;
  /** Slice 7e's webhooks go the same way to their own owner (webhooks-owner.ts). */
  to?: OwnerTarget;
}): WaitsLink {
  return {
    ready: () => sidecar.status() === "ready",
    onReady: (listener) => sidecar.onReady(listener),
    send: (op, body, question) => new Promise((resolve, reject) => {
      const path = `${to.path}/${op}`;
      const rid = randomUUID();
      const principal = sidecar.signInternal({ rid, iat: now(), method: "POST", path, auth: SERVICE_AUTH });
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      let settled = false;
      const settle = (error: Error | null, reply?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inflight.delete(rid);
        if (error) reject(error);
        else resolve(reply);
      };
      const upstream = httpRequest({
        socketPath: sidecar.socketPath(), path, method: "POST", agent: false,
        headers: { host: "python-app", [PRINCIPAL_HEADER]: principal, "x-request-id": rid, "content-type": "application/json", "content-length": payload.length },
      });
      const timer = setTimeout(() => { settle(new Error(`the Python app did not answer ${op} in time`)); upstream.destroy(); }, timeoutMs);
      timer.unref?.();
      inflight.set(rid, { auth: SERVICE_AUTH as never, path, method: "POST", group: to.group, [to.questions]: question });
      upstream.on("error", (error) => settle(error));
      upstream.on("response", (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > to.replyMax) { settle(new Error(`the Python app's ${op} reply is too long`)); upstream.destroy(); return; }
          chunks.push(chunk);
        });
        response.on("error", (error) => settle(error));
        response.on("close", () => settle(new Error(`the Python app's ${op} reply was cut off`)));
        response.on("end", () => {
          if (response.statusCode !== 200) return settle(new Error(`the Python app refused ${op}: ${response.statusCode} ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`));
          try { settle(null, JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { settle(new Error(`the Python app's ${op} reply is not JSON`)); }
        });
      });
      upstream.end(payload);
    }),
  };
}

interface Reply {
  boot: string;
  waits: WaitRecord[];
  poke: boolean;
  result?: unknown;
  stale?: true;
  threw?: true;
  /** waits.json is there and cannot be read: the app writes nothing over it. */
  unreadable?: true;
  failed?: { message: string; code?: string };
  now?: number;
  due?: unknown;
}

function readReply(value: unknown): Reply {
  const reply = value as Partial<Reply> | null;
  if (!reply || typeof reply !== "object" || typeof reply.boot !== "string" || !Array.isArray(reply.waits)) throw new Error("the Python app's waits reply cannot be read");
  const waits = reply.waits.map((record) => {
    const read = waitRecordSchema.safeParse(record);
    if (!read.success) throw new Error("the Python app's waits reply holds a record this server cannot read");
    return read.data as WaitRecord;
  });
  return { ...reply, waits } as Reply;
}

interface Op {
  name: string;
  body: () => object;
  /** Kept while the app is not running, and tried again if it goes away; else refused. */
  kept: boolean;
  question: WaitQuestion;
  /** The endings this operation may have left half done, asked when it gets no reply. */
  unanswered(): Ending[];
  tries: number;
  resolve(reply: Reply): void;
  reject(error: unknown): void;
}

/** A wait being ended (posted, as the app was told, or being cancelled), and what of that this server has since done. */
interface Ending { wait: WaitRecord; status: WaitNotice["status"] | "cancelled"; followed: boolean; carded: boolean }

interface Due { serial: number; condition: WaitCondition; verdict?: Verdict }

/** The app's `result` as it sent it (its key order is TypeScript's), once it has the shape its operation answers with. */
function shaped<T>(schema: z.ZodType, value: unknown): T {
  if (!schema.safeParse(value).success) throw new Error("the Python app's waits reply cannot be read");
  return value as T;
}

/** The app's failure as an error. Of its words only a message, an error status and a file's error code are taken: no
 * code a route answers by name (waits.json's, webhooks.json's and app-triggers.json's owners). */
export function appFailure({ message, status, code }: { message: unknown; status?: unknown; code?: unknown }): Error {
  return Object.assign(new Error(String(message)),
    typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600 ? { status } : {},
    typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? { code } : {});
}

/** The due waits whose condition is one of `waits`, the records of the reply that named them, each condition as often
 * as they hold it: nothing else is looked at. */
function ownDue(due: unknown, waits: readonly WaitRecord[]): Due[] {
  const held = waits.map((wait) => lasting(wait.condition));
  return (Array.isArray(due) ? due : []).flatMap((entry) => {
    const read = dueWaitSchema.safeParse(entry);
    const at = read.success ? held.indexOf(lasting(read.data.condition)) : -1;
    if (at === -1) return [];
    held.splice(at, 1);
    return [read.data as Due];
  });
}

const unavailable = () => Object.assign(new Error(PYTHON_APP_UNAVAILABLE), { status: 503 });
const noQuestion: WaitQuestion = () => null;
const noEndings = (): Ending[] => [];
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const cloneWait = (wait: WaitRecord): WaitRecord => structuredClone(wait);

/** A condition without the marks its checks leave on it. */
function lasting(condition: unknown): string {
  const kept = { ...record(condition) };
  delete kept.sawText;
  delete kept.sawBusy;
  return JSON.stringify(Object.entries(kept).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The fields of a wait that never change once it is made, and what its post, follow-up and card are made from. */
function sameWait(known: WaitRecord, asked: unknown): boolean {
  const other = record(asked);
  return (["id", "botId", "threadId", "label", "followUp", "createdAt", "expiresAt", "cardMessageId"] as const).every((key) => other[key] === known[key])
    && lasting(other.condition) === lasting(known.condition);
}

const cardHow = (status: Ending["status"]) => (status === "fired" || status === "cancelled" ? status : "expired");

export class AppWaits implements Waits {
  private readonly options: WaitManagerOptions;
  private readonly link: WaitsLink;
  private readonly now: () => number;
  private readonly probes: WaitProbes;
  private readonly prober: WaitProber;
  /** The app's records as its last reply held them. */
  private mirror: WaitRecord[] = [];
  /** An app's records have been read at least once; and the running app's, since it started or last failed. */
  private loaded = false;
  private fresh = false;
  private unreadable = false;
  private readonly queue: Op[] = [];
  private pumping: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private loadFailures = 0;
  private readonly firstLoad: Promise<void>;
  private firstLoaded: () => void = () => {};
  private readonly unfinished: Ending[] = [];
  private orphaned: ((botId: string) => boolean) | null = null;
  private timer: DueTimer | null = null;
  private running = false;
  private stopped = false;
  private ticking = 0;
  private closed = false;

  constructor(options: WaitManagerOptions & { link: WaitsLink }) {
    const { link, ...own } = options;
    this.options = own;
    this.link = link;
    this.now = options.now ?? Date.now;
    this.probes = probesOf(options.probes);
    this.prober = new WaitProber(this.probes, (botId) => this.options.botBusy(botId));
    this.firstLoad = new Promise((resolve) => { this.firstLoaded = resolve; });
    link.onReady(() => {
      this.fresh = false;
      this.loadFailures = 0;
      this.pump();
    });
    this.pump();
  }

  // ---- Operations, one at a time in this server's order ----

  private send(name: string, body: () => object, { kept = false, question = noQuestion, unanswered = noEndings }: Partial<Pick<Op, "kept" | "question" | "unanswered">> = {}): Promise<Reply> {
    if (this.closed || (!kept && !this.link.ready())) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      this.queue.push({ name, body, kept, question, unanswered, tries: 0, resolve, reject });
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
          this.apply(readReply(await this.link.send("load", {}, noQuestion)));
          this.loadFailures = 0;
          // What came due while no app answered runs now.
          this.timer?.poke();
        } catch (error) {
          if (++this.loadFailures === 1) console.error(`waits: the Python app has not loaded them (${(error as Error).message}); trying again`);
          this.refuseUnkept();
          return this.later(Math.min(RETRY_MS * this.loadFailures, RETRY_MAX_MS));
        }
        continue;
      }
      const op = this.queue.shift();
      if (!op) return;
      try {
        const reply = readReply(await this.link.send(op.name, op.body(), op.question));
        this.apply(reply);
        op.resolve(reply);
      } catch (error) {
        // It may or may not have happened: the records are read again before anything else is sent.
        this.fresh = false;
        this.unfinished.push(...op.unanswered());
        if (op.kept && (!this.link.ready() || ++op.tries < KEPT_TRIES)) {
          this.queue.unshift(op);
          if (this.link.ready()) return this.later(RETRY_MS * op.tries);
        } else op.reject(error);
      }
    }
  }

  private apply(reply: Reply): void {
    this.mirror = reply.waits;
    this.unreadable = reply.unreadable === true;
    this.fresh = true;
    this.finishEndings();
    if (!this.loaded) {
      this.loaded = true;
      this.sweep();
      this.firstLoaded();
    }
    if (reply.poke) this.timer?.poke();
  }

  /** What an operation that never answered left undone: a wait it ended and that is since gone gets its follow-up and
   * card. One still there ends again at the next tick, or stays. */
  private finishEndings(): void {
    for (const ending of this.unfinished.splice(0)) {
      if (this.mirror.some((wait) => wait.id === ending.wait.id)) continue;
      this.followUp(ending);
      this.card(ending);
    }
  }

  private followUp(ending: Ending): void {
    if (ending.followed || ending.status !== "fired" || !ending.wait.followUp) return;
    ending.followed = true;
    this.safely(() => this.options.followUp(ending.wait as WaitRecord & { followUp: string }));
  }

  private card(ending: Ending): void {
    if (ending.carded || !ending.wait.cardMessageId) return;
    ending.carded = true;
    this.safely(() => this.options.settleCard(ending.wait, cardHow(ending.status)));
  }

  private safely(run: () => void): void {
    try { run(); } catch (error) { console.error("wait: callback failed", error); }
  }

  /** Throws the app's failure as the manager would throw its own save's. */
  private checked(reply: Reply, thrown?: { error: unknown }): Reply {
    if (reply.threw) throw thrown?.error ?? new Error("the Python app could not finish a wait");
    if (reply.failed) throw appFailure(reply.failed);
    return reply;
  }

  /** Throws (503) unless the app runs and its waits have been read. */
  assertReachable(): void {
    if (this.closed || !this.link.ready() || !this.loaded) throw unavailable();
  }

  /** The app runs, its waits are read, and the file they are in could be. */
  private available(): void {
    this.assertReachable();
    if (this.unreadable) throw Object.assign(new Error(UNREADABLE_WAITS), { status: 503 });
  }

  /** Whether this server's copy may be missing a change still on its way. */
  private behind(): boolean {
    return !this.fresh || this.pumping !== null || this.queue.length > 0;
  }

  // ---- The manager's methods ----

  async create(input: NewWait): Promise<CreateWaitResult> {
    this.available();
    const { botId, threadId, label, followUp, hours } = input;
    const limited = shaped<CreateWaitResult | null | undefined>(refusedResultSchema.nullish(), this.checked(await this.send("limit", () => ({ botId, threadId }))).result);
    if (limited) return limited;
    const words = [label, followUp, ...Object.values(input.condition)].filter((value): value is string => typeof value === "string");
    // Each word, and all of them read on from one into the next: a value split across the label and the follow-up.
    if ([...words, words.join(""), words.join(" ")].some((text) => holdsHeld(text))) return { state: "refused", status: 400, error: WAIT_HOLDS_SECRET };
    const condition = await this.prober.startingCondition(input.condition);
    const verdict = await this.prober.probe(condition, undefined);
    const asked = { botId, threadId, label, ...(followUp ? { followUp } : {}), hours: hours ?? WAIT_HOURS.default };
    let shown = false;
    const thrown: { error?: unknown } = {};
    const question: WaitQuestion = (path, ask) => {
      const wait = waitRecordSchema.safeParse(record(ask).wait);
      if (path !== "/v1/auto-wait-show-card" || shown || !wait.success) return null;
      const made = wait.data as WaitRecord;
      if (!made.followUp || made.botId !== botId || made.threadId !== threadId || made.label !== label || made.followUp !== followUp || this.mirror.some((known) => known.id === made.id)) return null;
      shown = true;
      try {
        const cardMessageId = this.options.showCard(made as WaitRecord & { followUp: string });
        return cardMessageId === undefined ? {} : { cardMessageId };
      } catch (error) {
        thrown.error = error;
        return { threw: true };
      }
    };
    const reply = await this.send("create", () => ({ input: asked, condition, verdict, now: this.now() }), { question });
    return shaped<CreateWaitResult>(createdResultSchema, this.checked(reply, thrown as { error: unknown }).result);
  }

  list(botId: string): WaitRecord[] {
    this.available();
    return this.mirror.filter((w) => w.botId === botId && !w.ending).map(cloneWait);
  }

  all(): WaitRecord[] {
    return this.mirror.map(cloneWait);
  }

  /** One operation that cancels the waits `of` picks from this server's copy as it is sent: its card questions, each
   * wait's once, and what a lost reply leaves to do. */
  private cancelling(of: (wait: WaitRecord) => boolean): Pick<Op, "question" | "unanswered"> {
    let endings: Ending[] | null = null;
    const picked = () => (endings ??= this.mirror.filter(of).map((wait): Ending => ({ wait, status: "cancelled", followed: false, carded: false })));
    return {
      question: (path, ask) => {
        const { wait, how } = record(ask);
        if (path !== "/v1/auto-wait-card" || how !== "cancelled") return null;
        const ending = picked().find((candidate) => !candidate.carded && candidate.wait.cardMessageId && sameWait(candidate.wait, wait));
        if (!ending) return null;
        this.card(ending);
        return {};
      },
      unanswered: () => {
        const left = picked();
        endings = null;
        return left;
      },
    };
  }

  async cancel(id: string, botId: string): Promise<WaitRecord | null> {
    this.available();
    const reply = this.checked(await this.send("cancel", () => ({ id, botId }), this.cancelling((wait) => wait.id === id && wait.botId === botId)));
    return shaped<WaitRecord | null | undefined>(waitRecordSchema.nullish(), reply.result) ?? null;
  }

  owners(): string[] {
    return [...new Set(this.mirror.map((w) => w.botId))];
  }

  /** Before the waits are read, a wake is asked for as though one were open. */
  nextWakeAt(): number | null {
    return !this.loaded || this.mirror.some((w) => !w.ending) ? this.now() + WAIT_WAKE_MS : null;
  }

  removeForBot(botId: string): number {
    const removed = this.mirror.filter((w) => w.botId === botId).length;
    if (removed || this.behind()) {
      this.send("remove-bot", () => ({ botId }), { kept: true }).then((reply) => this.checked(reply))
        .catch((error: unknown) => console.error(`automations: could not remove deleted bot ${botId}'s waits yet`, error));
    }
    return removed;
  }

  noteBotBusy(botId: string): void {
    const pending = this.mirror.some((w) => !w.ending && w.condition.kind === "bot_idle" && w.condition.botId === botId && !w.condition.sawBusy);
    if (!pending && !this.behind()) return;
    // A note already in line says it, unless a new wait comes after it: so what is kept while the app is down stays small.
    for (let at = this.queue.length - 1; at >= 0 && this.queue[at]!.name !== "create"; at--) {
      const queued = this.queue[at]!;
      if (queued.name === "note-busy" && (queued.body() as { botId: string }).botId === botId) return;
    }
    this.send("note-busy", () => ({ botId }), { kept: true }).then((reply) => this.checked(reply))
      .catch((error: unknown) => console.error(`wait: could not note that bot ${botId} is busy`, error));
  }

  /** A move's cancellations: refused (503) while the app is away or gives no answer, and not kept to be sent later. */
  private async forMove(name: string, body: () => object, of: (wait: WaitRecord) => boolean): Promise<Reply> {
    const reply = await this.send(name, body, this.cancelling(of)).catch((error: unknown) => {
      console.error(`waits: ${name} got no answer (${(error as Error).message})`);
      throw unavailable();
    });
    return this.checked(reply);
  }

  async cancelForBot(botId: string): Promise<void> {
    await this.forMove("cancel-bot", () => ({ botId }), (wait) => wait.botId === botId);
  }

  async switchOff(keys: ReadonlySet<string> | undefined): Promise<string[]> {
    if (keys && ![...keys].some((key) => key.startsWith("wait:"))) return [];
    const reply = await this.forMove("switch-off", () => ({ keys: keys ? [...keys] : null }), (wait) => !keys || keys.has(`wait:${wait.id}`));
    const result = shaped<z.infer<typeof switchedResultSchema>>(switchedResultSchema, reply.result);
    for (const { id, message } of result.failures ?? []) console.warn(`move freeze: could not switch wait ${id} off (${message})`);
    return result.done ?? [];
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
    // Ahead of anything asked since: the removals a start makes.
    const gone = this.owners().filter((botId) => !exists(botId));
    for (const botId of gone.reverse()) {
      this.queue.unshift({
        name: "remove-bot", body: () => ({ botId }), kept: true, question: noQuestion, unanswered: noEndings, tries: 0,
        resolve: () => {}, reject: (error) => console.error(`automations: could not remove deleted bot ${botId}'s waits yet`, error),
      });
    }
  }

  /** True while a tick's endings are decided and posted; its checks run before that. */
  get isTicking(): boolean { return this.ticking > 0; }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = startDueTimer({
      run: () => this.tick(),
      next: () => this.mirror.reduce<number | null>((at, w) => Math.min(at ?? Infinity, w.ending ? this.now() : Math.min(w.nextCheckAt, w.expiresAt)), null),
      now: this.now,
      retryMs: WAIT_TICK_MS,
      onError: (error) => console.error("wait tick failed", error),
    });
  }

  stop(): void {
    this.stopped = true;
    this.timer?.stop();
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.firstLoad;
      // Automation pauses while the app is down: nothing to ask, and no wait is lost.
      if (!this.link.ready()) return;
      let thrown: { error: unknown } | undefined;
      const alive: WaitQuestion = (path, ask) => {
        const { waits, bots } = record(ask);
        if (path !== "/v1/auto-wait-alive" || !Array.isArray(waits) || !Array.isArray(bots)) return null;
        try {
          return {
            alive: waits.map((wait) => this.options.sourceAlive(String(record(wait).botId), String(record(wait).threadId))),
            busy: bots.map((botId) => this.options.botBusy(String(botId)) ?? null),
          };
        } catch (error) {
          thrown = { error };
          return { threw: true };
        }
      };
      const begun = this.checked(await this.send("tick-begin", () => ({ now: this.now() }), { question: alive }), { get error() { return thrown?.error; } });
      const now = begun.now!, due = ownDue(begun.due, begun.waits), boot = begun.boot;
      const verdicts: Array<[number, Verdict]> = [];
      let processes: Promise<ProcessEntry[]> | undefined;
      const readProcesses = () => (processes ??= this.probes.processes());
      const check = async ({ serial, condition, verdict }: Due) => {
        if (verdict) return void verdicts.push([serial, verdict]);
        const saw = condition.kind === "url_missing" && condition.sawText;
        const found = await this.prober.probe(condition, readProcesses);
        if (condition.kind === "url_missing" && condition.sawText && !saw) {
          this.send("saw", () => ({ boot, serial })).catch((error: unknown) => console.error("wait: could not note a page's text", error));
        }
        verdicts.push([serial, found]);
      };
      const pages = this.prober.pagesQueued > 0 ? [] : due.filter((entry) => isPage(entry.condition));
      const chain = async () => { for (const entry of pages) await check(entry); };
      await Promise.all([chain(), ...due.filter((entry) => !isPage(entry.condition)).map(check)]);
      if (!this.stopped) await this.settle(boot, now, verdicts);
    } finally {
      this.running = false;
    }
  }

  private async settle(boot: string, now: number, verdicts: Array<[number, Verdict]>): Promise<void> {
    const posts: Ending[] = [];
    const asked = new Set<WaitRecord>();
    const question: WaitQuestion = (path, ask) => {
      const { wait, notice, how } = record(ask);
      if (path === "/v1/auto-wait-post") {
        const known = this.mirror.find((candidate) => !asked.has(candidate) && sameWait(candidate, wait));
        const { status, text } = record(notice);
        if (!known || (status !== "fired" && status !== "expired" && status !== "stopped") || typeof text !== "string") return null;
        asked.add(known);
        const ending = { status, text } as WaitNotice, ended = { ...known, ending };
        let posted: boolean;
        try { posted = this.options.post(ended, ending); } catch (error) {
          console.error(`wait ${known.id}: could not post`, error);
          return { threw: true };
        }
        if (posted) posts.push({ wait: ended, status, followed: false, carded: false });
        return { posted: Boolean(posted) };
      }
      // The latest posted: a hand-edited file may hold the same wait twice, each posted and ended in turn.
      const latest = (open: (ending: Ending) => unknown) => posts.findLast((ending) => sameWait(ending.wait, wait) && open(ending));
      if (path === "/v1/auto-wait-follow-up") {
        const ending = latest((candidate) => !candidate.followed && candidate.status === "fired" && candidate.wait.followUp);
        if (!ending) return null;
        this.followUp(ending);
        return {};
      }
      if (path === "/v1/auto-wait-card") {
        const ending = latest((candidate) => !candidate.carded && candidate.wait.cardMessageId && how === cardHow(candidate.status));
        if (!ending) return null;
        this.card(ending);
        return {};
      }
      return null;
    };
    this.ticking++;
    try {
      this.checked(await this.send("tick-settle", () => ({ boot, now, verdicts }), { question, unanswered: () => posts }));
    } finally {
      this.ticking--;
    }
  }

  /** Stops ticking and, while the app runs, lets what was already asked finish. */
  async close(): Promise<void> {
    this.stop();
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

/** The server's waits: its own manager, or, while the Python app owns waits.json, the client of that app. */
export function createWaits(app: { waitsOwner: "here" | "app"; waitsLink: WaitsLink | null; onClose(close: () => Promise<void>): void }, options: WaitManagerOptions): Waits {
  if (app.waitsOwner !== "app" || !app.waitsLink) return new WaitManager(options);
  const waits = new AppWaits({ ...options, link: app.waitsLink });
  app.onClose(() => waits.close());
  return waits;
}
