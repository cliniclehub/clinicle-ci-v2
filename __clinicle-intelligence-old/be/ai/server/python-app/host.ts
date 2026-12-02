// What the Python app may ask this server while it answers a forwarded request: the host socket. The answers stay
// this server's to give: who may see which thread, bot or routine (the reader's VisibleSet), and the held secrets'
// scrub (their values never leave this process). Slice 2 of devops/docs/system_docs/python-backend-migration-analysis.md.
// Slice 4a adds the Knowledge Base routes' own steps (`/v1/kb-*`): the app reads the store itself and asks for the rest.
//
// Security invariants:
// - A Unix socket in the python-app folder (0700), the socket itself 0600. No TCP.
// - Every question carries `x-clinicle-host: v1.<payload>.<mac>`, an HMAC-SHA256 under the child's launch key over
//   "host-v1." + payload, where payload is {rid, nonce, iat, path, body: sha256 of the request body}. The key is the
//   one this server handed the running child on stdin; a restarted child has a new one.
// - `rid` must name a request this server forwarded and has not finished answering: the question is always about
//   that request's reader, never one the app chooses. A nonce is accepted once, within 30 s. The header is checked
//   before the body is read, and at most HOST_CONNECTIONS_MAX connections are open at once.
// - A general question is answered only for a request of a group whose Python routes ask it (GROUP_QUESTIONS); a title
//   only of a conversation the reader may read; the held-secret scrub only within what the decision log on disk holds,
//   twice per request at most (scrubBudget), so it cannot be used to test guesses at a held value.
// - A Knowledge Base question (`/v1/kb-*`) is answered only for a request of the `knowledge-read` group, and only about
//   the agent its path names (for the overview, an agent the overview lists for its reader); an agent the reader
//   cannot see is one that does not exist, as the visibility gate answers it.
// - An Ask question (`/v1/kb-ask-*`, Slice 4b2) is answered only for a request of the `knowledge-ask` group, about the
//   agent its path names and with the body this server read for it; its answer's state (begun once, one call at a
//   time, a cap, nothing after a failure or the finish) is routes/knowledge-ask-bridge.ts's, by request id.
// - A platform read's question (`/v1/platform-facts`, Slice 5d) is answered only for a request of one of the three
//   platform read groups, with only that group's facts, an administrator's facts only for an administrator, and never
//   a stored credential (platform-read.ts).
// - A Knowledge Base write's question is answered only for a request of the `knowledge-write` group (a write
//   forwarded, or the writer RPC's own), about the agent its method and path name, and only while the app is the
//   store's writer: this server's store then never sets a file aside, so its read for the app renames nothing.
// - `/v1/kb-commit` is answered only while the app is the writer, for a Knowledge Base read or write still in flight:
//   the app renames nothing for a request this server has stopped waiting for (answered 504, say).
// - A lazy body (`/v1/body`) is read once, only for a request of a group whose body is lazy, with the fields that carry
//   a secret this server keeps replaced by stand-ins (held-body.ts): the values stay in the request's entry.
// - An agent platform question (`/v1/platform-*`) is answered only for a request of the `platform-write` group or one
//   of this server's own ticks (`platform-tick`), only while the app is the store's writer, only of what the request's
//   method and path name, and a capped number of times: a governed query only for the analytics routes (a plan the app
//   compiled) or a tick's leased workflow step (the statement stored with it), under the policy this server computes
//   for that caller and bot, with the guard run again here; a connection's checks only of the connection the path names
//   and for an administrator; a webhook only of the action the path approves, for the person who approved it and may
//   decide it, or of an action a tick executes that this server saw approved, and once delivered never again; a secret
//   kept only from the request's own body, as a new Vault entry this server names and binds to the connection or tool
//   the body describes (host/platform-ledger.ts); bound again only to what a PUT's body describes; and removed only
//   while the path's connection holds it, by a PUT that kept its new one or by a DELETE of a connection nothing uses.
//   No SQL Server password, signing secret or Vault value is ever in an answer.
// - The automation question (`/v1/auto-state`) is answered only for a request of the `automation-read` group, with the
//   state its path reads (the app chooses nothing) and its own reader's view of it. No webhook secret, hash or seal, no
//   webhook key and no app-trigger broker token is in any answer: the webhooks are the manager's public list.
// - A vectors question (`/v1/kb-vector-*`, Slice 4d2) is answered only for this server's own preparation in flight in
//   the app (vectors.ts), in turn, by that preparation's own answerer: its texts, a batch at a time, as they may be
//   sent then. `/v1/kb-ask-rank-permit` and `-rank-check` are answered only while the app ranks.
// - A waits question (`/v1/auto-wait-*`, Slice 7d) is answered only for this server's own operation in flight on the
//   waits' owner (waits-owner.ts), by that operation's own answerer, which allows only what that operation does.
// - A webhooks question (`/v1/auto-hook-*`, Slice 7e) is answered the same way (webhooks-owner.ts).
// - An app-events question (`/v1/auto-app-*`, Slice 7f) is answered the same way (app-triggers-owner.ts).
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";

import { routineVisible, webhookVisible, type RoutineRef, type VisibleSet } from "../bot-visibility.ts";
import type { PriceList } from "../prices.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { KnowledgeReadSources, KnowledgeStoreWant, KnowledgeWriteSources } from "../routes/bot-knowledge.ts";
import type { AskOutOfTurn, KnowledgeAskSources } from "../routes/knowledge-ask-bridge.ts";
import type { RoutineManager } from "../routines.ts";
import type { SpendState } from "../spend.ts";
import type { LiveBot, TurnNode } from "../usage-trace/build.ts";
import type { LiveTurnView, TraceRecorder } from "../usage-trace/recorder.ts";
import { askedTitle, type TraceServiceDeps } from "../usage-trace/service.ts";
import type { ConnectorCheck, SqlExecution, SqlRunRequest } from "../agent-platform/sql-connectors.ts";
import type { Webhooks } from "../webhooks.ts";
import type { LazyBodyAnswer } from "./forward.ts";
import { AUTOMATION_APP_EVENTS_GROUP, AUTOMATION_READ_GROUP, AUTOMATION_WAITS_GROUP, AUTOMATION_WEBHOOKS_GROUP, KNOWLEDGE_ASK_GROUP, KNOWLEDGE_READ_GROUP, knowledgeAskTarget, knowledgeReadTarget } from "./groups.ts";
import { KNOWLEDGE_WRITE_GROUP, knowledgeWriteTarget } from "./groups.ts";
import { PLATFORM_TICK_GROUP, PLATFORM_WRITE_GROUP, platformActionTarget, platformAskTarget, platformConnectorTarget, platformSecretTarget } from "./groups.ts";
import type { PlatformConnectorOp, PlatformConnectorRef, PlatformSecretTarget } from "./groups.ts";
import { PLATFORM_READ_GROUPS } from "./groups.ts";
import type { PlatformReadSources } from "./platform-read.ts";

export const HOST_HEADER = "x-clinicle-host";
const HOST_PREFIX = "host-v1.";
const MAX_SKEW_MS = 30_000;
const BODY_MAX = 32 * 1024 * 1024;
const LIST_MAX = 200_000;
/** Open connections at once: the app's client keeps at most 32 (core/host.py), one per request it is answering. */
export const HOST_CONNECTIONS_MAX = 64;
/** How long an idle connection from the app stays open (Node's own default, made explicit): the app's client lets one
 * go sooner, so it never writes a question on a connection this server is closing. */
export const HOST_KEEP_ALIVE_MS = 5_000;
/** Scrub questions one request may ask: the records routes ask once (records/routes.py `_held`). */
export const SCRUB_QUESTIONS_MAX = 2;
/** Beyond the decision log's own text, what a scrub question may hold: the few fixed words a report puts in a row it
 * narrows (records/views.py PRIVATE_BOT, 18 units). The contract's reports ask 577 units of a 2.3 kB log; a busy year
 * (100,800 decisions) about 19% of its 35.6 MB. */
export const SCRUB_SLACK = 4 * 1024;

/** The general questions each group's Python routes ask, and no other: records/routes.py the reader's view and the
 * held-secret scrub, usage/routes.py the view and the usage facts, traces/service.py the threads shown, the live turns
 * and the titles. Asked for another group's request (a guest's announcements), one is refused. The Knowledge Base
 * groups' own questions are checked by `knowledge` and `knowledgeAsk`; a group named nowhere asks nothing. */
export const GROUP_QUESTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["records", new Set(["/v1/visibility", "/v1/scrub-held"])],
  ["usage", new Set(["/v1/visibility", "/v1/usage-facts"])],
  ["traces", new Set(["/v1/threads-shown", "/v1/trace-live", "/v1/trace-titles"])],
  ...[...PLATFORM_READ_GROUPS].map((group): [string, ReadonlySet<string>] => [group, new Set(["/v1/platform-facts"])]),
]);
const GENERAL_QUESTIONS: ReadonlySet<string> = new Set(["/v1/visibility", "/v1/scrub-held", "/v1/usage-facts", "/v1/threads-shown", "/v1/trace-live", "/v1/trace-titles", "/v1/platform-facts"]);

/** The size on disk of the decision log the records routes read (decision-log.ts: decisions/YYYY-MM.ndjson and the
 * legacy decisions.ndjson and .1). Every text they ask to scrub is a string of those rows, which takes at least as
 * many bytes there as it has UTF-16 units, so a scrub question within it is one a report can need. */
export function decisionLogBytes(dataDir: string): number {
  const size = (path: string) => { try { return statSync(path).size; } catch { return 0; } };
  let names: string[] = [];
  try { names = readdirSync(join(dataDir, "decisions")); } catch { /* no month files yet */ }
  return size(join(dataDir, "decisions.ndjson")) + size(join(dataDir, "decisions.ndjson.1")) +
    names.filter((name) => /^\d{4}-\d{2}\.ndjson$/.test(name)).reduce((total, name) => total + size(join(dataDir, "decisions", name)), 0);
}

/** A thread id a row holds that is not a string (a hand-edited usage row): its JSON value, or no `value` when the row
 * has none. The usage handler asks VisibleSet.hides of it as it is, so the app asks too rather than guess. */
export interface OddThread { value?: unknown }
export interface VisibilityAsk { threads: string[]; bots: string[]; routines?: string[]; odd?: OddThread[] }
export interface VisibilityFacts {
  filtersThreads: boolean;
  hiddenThreads: string[];
  bots: Record<string, { exists: boolean; visible: boolean }>;
  /** Each routine asked of: whether this server has it, and whether the reader may see it (routineVisible). */
  routines: Record<string, { exists: boolean; visible: boolean }>;
  /** VisibleSet.hides of each odd thread id, in order. */
  oddHidden: boolean[];
}

export type UsageFact = "prices" | "budget" | "currency";
export interface UsageFacts { prices?: PriceList | null; budget?: SpendState | null; currency?: string }
export interface UsageFactSources { prices(): PriceList | null; budget(): SpendState | null; currency(): string }

/** A trace root a title is asked for: its thread and turn as the row held them (absent when it had none). */
export interface TitleAsk { threadId?: unknown; turnId?: unknown; startedAt: number }
export interface ThreadsShownAsk { threads: string[]; odd: OddThread[] }
export interface ThreadsShown { shown: string[]; oddShown: boolean[] }
export interface TraceLive { turns: LiveTurnView[]; bots: Record<string, LiveBot | null> }
/** The titles in order, up to a root whose conversation could not be read: its error's message, as the route's 500
 * would carry it. */
export interface TraceTitles { titles: string[]; error?: string }
/** What the trace routes read of this server besides its files (routes/usage.ts, usage-trace/service.ts). */
export interface TraceSources {
  recorder: Pick<TraceRecorder, "liveTurns">;
  liveBot(threadId: string): LiveBot | null;
  messages: TraceServiceDeps["messages"];
  canSee(auth: RequestAuth): (threadId: string) => boolean;
}

export interface AutomationReadSources {
  routines: Pick<RoutineManager, "readState" | "wakeState">;
  webhooks: Pick<Webhooks, "list" | "listAttempts">;
  ingress(): { available: boolean; baseUrl: string; error?: string };
  frozen(): boolean;
  visible(auth: RequestAuth): VisibleSet;
}

const ROUTINE_THREADS = ["sourceThreadId", "resultsThreadId"] as const;
const RUN_THREADS = ["threadId", "resultsThreadId", "sourceThreadId"] as const;

function threadIdsOf(rows: readonly object[], keys: readonly string[]): string[] {
  return rows.flatMap((row) => keys.map((key) => (row as Record<string, unknown>)[key]).filter((value): value is string => typeof value === "string"));
}

/** The state a request's automation route reads, with the reader's view of it worked out here in the same read:
 * routineVisible of each routine and run, webhookVisible of each webhook, and which of the threads they name it hides. */
export function automationState(sources: AutomationReadSources, path: string, auth: RequestAuth): object | null {
  if (path === "/api/routines/wake") return sources.frozen() ? { frozen: true } : { frozen: false, ...sources.routines.wakeState() };
  if (path !== "/api/routines" && path !== "/api/webhooks") return null;
  const visible = sources.visible(auth);
  if (path === "/api/webhooks") {
    const webhooks = sources.webhooks.list();
    return { webhooks, attempts: sources.webhooks.listAttempts(), ingress: sources.ingress(),
      seen: { everything: visible.everything, webhooks: webhooks.map((webhook) => webhookVisible(webhook, visible)) } };
  }
  const state = sources.routines.readState();
  const threads = new Set([...threadIdsOf(state.routines, ROUTINE_THREADS), ...threadIdsOf(state.runs, RUN_THREADS)]);
  return { ...state, platform: process.platform, seen: {
    filtersThreads: visible.filtersThreads, hiddenThreads: [...threads].filter((threadId) => visible.hides(threadId)),
    routines: state.routines.map((routine) => routineVisible(routine, visible)), runs: state.runs.map((run) => routineVisible(run, visible)),
  } };
}

/** The automation state's JSON. An infinity (a hand-edited 1e400) is written 1e400, which the app reads as one and
 * computes with, as this server does; JSON.stringify would write null. NaN stays null: no file holds one. */
export function automationStateJson(state: object): string {
  const mark = randomUUID();
  let marked = false;
  const text = JSON.stringify(state, (_key, value: unknown) => {
    if (value !== Infinity && value !== -Infinity) return value;
    marked = true;
    return value > 0 ? mark : `-${mark}`;
  });
  return marked ? text.replace(new RegExp(`"(-?)${mark}"`, "g"), (_found, sign: string) => `${sign}1e400`) : text;
}

export interface HostHandlers {
  /** The reader's view of these threads, bots and routines: what host/private-records.ts asks of visibleFor(auth),
   * botExists and routine. */
  visibility(auth: RequestAuth, ask: VisibilityAsk): VisibilityFacts;
  /** scrubHeldBeforeShapes of each text, in order. */
  scrubHeld(texts: string[]): string[];
  /** What routes/usage.ts reads of this server besides the ledger: the operator's prices, the budget, the currency. */
  usageFacts(want: UsageFact[]): UsageFacts;
  /** Which of these threads the reader may read today: the trace routes' canSee. */
  threadsShown(auth: RequestAuth, ask: ThreadsShownAsk): ThreadsShown;
  /** The recorder's running and just-ended turns, read once as a trace request reads them, and each one's bot now. */
  traceLive(): TraceLive;
  /** Each root's title from its conversation (usage-trace/service.ts askedTitle). */
  traceTitles(roots: TitleAsk[]): TraceTitles;
  /** Slice 4a: the Knowledge Base routes' own steps (routes/bot-knowledge.ts `host`): the reader's rights on an agent
   * and its Data Room view, the overview's agents, the store as this server reads it (setting a damaged file aside),
   * the model and readiness, and the background preparation of the vectors. */
  knowledge(): KnowledgeReadSources;
  /** Slice 4b2: Ask answered on this server's session (routes/knowledge-ask-bridge.ts); absent, every Ask question fails. */
  knowledgeAsk?(): KnowledgeAskSources;
  /** Slice 5d: the facts the agent platform's reads ask (platform-read.ts); absent, every such question fails. */
  platform?(): PlatformReadSources;
  /** What the app asks while it writes the store (routes/bot-knowledge.ts `write`); absent, every write's
   * question fails. */
  knowledgeWrite?(): KnowledgeWriteSources;
  automation?(): AutomationReadSources;
  /** What the app asks while it writes the agent platform's store (host/agent-platform-host.ts `hostSources`): SQL
   * Server, webhooks and the Vault stay here. Absent, every platform question fails. */
  platformWrites?(): PlatformHostSources;
}

/** Who a platform question is about: the caller of a request this server forwarded, or one of its own ticks. */
export type PlatformAsker = { kind: "request"; auth: RequestAuth } | { kind: "tick"; tick: string };

/** A governed query the app asks this server to run: for a forwarded question, the bot and the statement (model text,
 * an approved template, or a plan the app compiled); for a tick, only the workflow step it leased, whose statement is
 * the one stored with it. */
export type PlatformSqlAsk = { bot: string; request: SqlRunRequest } | { run: string; step: string };

/** A platform question this server will not answer for this asker: answered 403 with the reason. */
export interface PlatformRefusal { refused: string }

export interface PlatformHostSources {
  /** Who writes the store (agent-platform/db.ts PlatformWriter): its questions are answered only for "app". */
  writer: "here" | "app";
  /** The query run here, under the policy this server computes for the asker and the bot (or the step), its guard
   * run again: the rows, or the denial or failure, with the audit row the app writes for it. */
  sqlRun(asker: PlatformAsker, ask: PlatformSqlAsk): Promise<SqlExecution | PlatformRefusal>;
  /** A connection's own checks, for an administrator: the driver's statements, never the app's. */
  connector(auth: RequestAuth, ref: PlatformConnectorRef, op: PlatformConnectorOp): Promise<ConnectorCheck | PlatformRefusal>;
  /** The webhook of an action the app marked executing, signed here: for the person who approved it, or a tick. */
  deliver(asker: PlatformAsker, action: string): Promise<{ status: number } | { error: string } | PlatformRefusal>;
  /** The decision of the action the path approves, by the person asking, if they may decide it: recorded here, so a
   * tick calls only the webhook of an action someone was seen to approve. */
  approveAction(auth: RequestAuth, action: string): Promise<Record<string, never> | PlatformRefusal>;
  /** A held value kept in the Vault as a new entry, for an administrator, named here and bound to the connection or
   * tool `body` (the body the app was shown) describes: the path's, or for a creation the one `owner` names. Its reference. */
  keepSecret(auth: RequestAuth, target: PlatformSecretTarget, field: string, value: string, body: unknown, owner: string | undefined): { ref: string } | PlatformRefusal;
  /** The entry the path's connection or tool holds now, bound to what `body` describes instead (an edit that keeps it),
   * for an administrator. */
  rebindSecret(auth: RequestAuth, target: PlatformSecretTarget, body: unknown): Record<string, never> | PlatformRefusal;
  /** The entry `connection` holds, removed for an administrator: when it replaces it (`replaced`), or when nothing uses
   * it (`unused`). */
  removeSecret(auth: RequestAuth, connection: PlatformConnectorRef, ref: string, why: "replaced" | "unused"): Record<string, never> | PlatformRefusal;
  /** The entries kept for a request that ended, let go unless a connection or tool holds one now. */
  releaseKept(refs: readonly string[]): void;
}

/** The store's reads a `/v1/kb-store` question names, in the order the routes make them. */
const STORE_READS: ReadonlySet<string> = new Set(["list", "damaged", "enabled"]);
const BOT_MAX = 128;
const PLATFORM_FACTS_MAX = 16;
/** A write compares one name with each of at most 32 files' names. */
const NAME_KEYS_MAX = 64;
const SHA256_HEX = /^[a-f\d]{64}$/u;

function knowledgeStoreWant(reads: readonly string[]): KnowledgeStoreWant {
  return { list: reads.includes("list"), damaged: reads.includes("damaged"), enabled: reads.includes("enabled") };
}

/** canSee of each thread a trace names; a thread id that is not a string is asked of as the row held it. */
export function threadsShown(canSee: (threadId: string) => boolean, ask: ThreadsShownAsk): ThreadsShown {
  return {
    shown: ask.threads.filter((threadId) => canSee(threadId)),
    oddShown: ask.odd.map((odd) => canSee((Object.hasOwn(odd, "value") ? odd.value : undefined) as string)),
  };
}

/** recorder.liveTurns() once (it also closes turns gone quiet, as a trace request does), and liveBot of each one's thread. */
export function traceLive(sources: Pick<TraceSources, "recorder" | "liveBot">): TraceLive {
  const turns = sources.recorder.liveTurns();
  const bots = Object.fromEntries([...new Set(turns.map((turn) => turn.threadId))].map((threadId) => [threadId, sources.liveBot(threadId)]));
  return { turns, bots };
}

export function traceTitles(messages: TraceSources["messages"], roots: readonly TitleAsk[]): TraceTitles {
  const titles: string[] = [];
  for (const root of roots) {
    try {
      titles.push(askedTitle(messages(root.threadId as string), root as Pick<TurnNode, "turnId" | "startedAt">));
    } catch (error) {
      return { titles, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { titles };
}

/** The view host/private-records.ts reads; routines need the rest of a VisibleSet (routineVisible). */
export type FactsView = Pick<VisibleSet, "filtersThreads" | "hides" | "bot"> & Partial<VisibleSet>;

/** The facts host/private-records.ts reads of a reader's VisibleSet, for the threads, bots and routines a report names. */
export function visibilityFacts(
  visible: FactsView,
  botExists: (botId: string) => boolean,
  ask: VisibilityAsk,
  routine: (routineId: string) => RoutineRef | undefined = () => undefined,
): VisibilityFacts {
  return {
    filtersThreads: visible.filtersThreads,
    hiddenThreads: ask.threads.filter((threadId) => visible.hides(threadId)),
    bots: Object.fromEntries(ask.bots.map((botId) => [botId, { exists: botExists(botId), visible: visible.bot(botId) }])),
    routines: Object.fromEntries((ask.routines ?? []).map((routineId) => {
      const found = routine(routineId);
      return [routineId, found ? { exists: true, visible: routineVisible(found, visible as VisibleSet) } : { exists: false, visible: false }];
    })),
    oddHidden: (ask.odd ?? []).map((odd) => visible.hides((Object.hasOwn(odd, "value") ? odd.value : undefined) as string)),
  };
}

/** What the usage handler reads, asked for in its order (prices, then the budget, the currency only when priced). */
export function usageFacts(sources: UsageFactSources, want: readonly UsageFact[]): UsageFacts {
  const facts: UsageFacts = {};
  for (const fact of want) {
    if (fact === "prices") facts.prices = sources.prices();
    else if (fact === "budget") facts.budget = sources.budget();
    else facts.currency = sources.currency();
  }
  return facts;
}

const USAGE_FACTS: ReadonlySet<string> = new Set(["prices", "budget", "currency"]);

/** A request this server forwarded and is still answering: whose it is, its path, and its route group (groups.ts). A
 * bridged group's (groups.ts `bridge`) also holds the body this server read, a signal aborted when the request ends,
 * and `respond`, this server's own answer to it (false once it was answered). */
export interface InflightRequest {
  auth: RequestAuth;
  path: string;
  /** The request's method: a Knowledge Base write's question needs it (a file's PATCH and DELETE share a path). */
  method?: string;
  group: string;
  /** Set once the app asked a question about it: the app had read it, so it is never sent again (forward.ts). */
  asked?: boolean;
  /** Set once the app, the Knowledge Base's writer, said it commits a write for it (`/v1/kb-commit`), which it does
   * only while the request is in flight here: its deadline then gives the app one more timeout to answer, so a write
   * that landed is not answered 504 for being slow. */
  committing?: boolean;
  /** When the last of those commits was granted (performance.now()): the app has a whole timeout from each one. */
  committedAt?: number;
  body?: unknown;
  signal?: AbortSignal;
  respond?(status: number, body: unknown): boolean;
  /** Slice 7d: the answers one of this server's operations on the waits may be asked; null for any other question. */
  waitQuestion?(path: string, ask: unknown): object | null;
  /** Slice 7e: the same for an operation on the webhooks (webhooks-owner.ts). */
  hookQuestion?(path: string, ask: unknown): object | null;
  /** Slice 7f: the same for an operation on the app events (app-triggers-owner.ts). */
  appQuestion?(path: string, ask: unknown): object | null;
  /** Slice 4d2: the same for a preparation of a Knowledge Base's vectors run in the app (vectors.ts). */
  vectorQuestion?(path: string, ask: unknown): object | null;
  /** A `lazy` body group's request (groups.ts `body`): reads the body when the app asks for it (forward.ts). */
  readBody?(): Promise<LazyBodyAnswer>;
  /** The values the body's read held back (held-body.ts), by field: kept here, never sent to the app. */
  held?: Record<string, unknown>;
  /** The body as the app was shown it: what a secret kept for this request is bound to. */
  shown?: unknown;
  /** Run once when the request ends, after it left `inflight` (forward.ts): what the host socket kept for it is let go. */
  onEnd?(): void;
}
/** Requests this server forwarded and is still answering, by their request id. forward.ts adds and removes them. */
export type InflightRequests = Map<string, InflightRequest>;

export interface PythonHost {
  socketPath: string;
  close(): Promise<void>;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.length <= LIST_MAX && value.every((item) => typeof item === "string");
const places = (value: unknown): value is number[] => Array.isArray(value) && value.length <= LIST_MAX && value.every((item) => Number.isSafeInteger(item));
const oddThreads = (value: unknown): value is OddThread[] => Array.isArray(value) && value.length <= LIST_MAX &&
  value.every((item) => typeof item === "object" && item !== null && !Array.isArray(item));

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Queries one request (or tick) may have run here: an analytics question makes a handful, a tick's workflow steps
 * at most a few dozen; more ask for another tick. */
export const PLATFORM_SQL_RUNS_MAX = 64;
/** Connection checks one request may make: each route makes one. */
export const PLATFORM_CHECKS_MAX = 2;
/** Webhooks one request (or tick) may have called, each action once. */
export const PLATFORM_WEBHOOKS_MAX = 64;
const PLATFORM_ID = /^[\w-]{1,128}$/u;
/** The ticks that run workflow steps and actions (python-app/platform-ticks.ts): only these may run SQL or webhooks. */
const PLATFORM_WORK_TICKS: ReadonlySet<string> = new Set(["start", "work"]);

/** The tick a tick's own path names (python-app/platform-ticks.ts PLATFORM_TICK_PATH). */
function platformTickKind(path: string): string | null {
  const match = /^\/internal\/platform-tick\/([a-z-]{1,32})$/u.exec(path);
  return match ? match[1]! : null;
}

/** A forwarded question's query, as the analytics routes run one: a plan the app compiled, with its bound values. */
function botAsk(ask: Record<string, unknown>): PlatformSqlAsk | string {
  const { bot, compiled, trace, ...rest } = ask;
  if (Object.keys(rest).length) return "a forwarded question runs only a compiled plan";
  if (typeof bot !== "string" || !PLATFORM_ID.test(bot)) return "bot must be an agent id";
  if (!isObject(compiled) || typeof compiled.sql !== "string" || !isObject(compiled.parameters) || Object.keys(compiled).length !== 2 ||
    !Object.values(compiled.parameters).every((value) => typeof value === "string" || typeof value === "number")) {
    return "compiled must be {sql, parameters} with string and number values";
  }
  if (trace !== undefined && typeof trace !== "string") return "trace must be a string";
  return { bot, request: { compiled: { sql: compiled.sql, parameters: compiled.parameters as Record<string, string | number> }, ...(trace !== undefined ? { trace } : {}) } };
}

/** A tick's query: only the workflow step it leased, whose statement is the one stored with it. */
function stepAsk(ask: Record<string, unknown>): PlatformSqlAsk | string {
  const { run, step } = ask;
  if (Object.keys(ask).length !== 2 || typeof run !== "string" || typeof step !== "string" || !PLATFORM_ID.test(run) || !PLATFORM_ID.test(step)) {
    return "a tick names only the run and the step";
  }
  return { run, step };
}

function sendJson(res: ServerResponse, status: number, body: unknown, text = JSON.stringify(body)): void {
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readRaw(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_MAX) { req.destroy(); resolve(null); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

export function signHostRequest(key: Buffer, claims: { rid: string; nonce: string; iat: number; path: string; body: Buffer }): string {
  const payload = Buffer.from(JSON.stringify({ rid: claims.rid, nonce: claims.nonce, iat: claims.iat, path: claims.path, body: createHash("sha256").update(claims.body).digest("base64url") })).toString("base64url");
  const mac = createHmac("sha256", key).update(HOST_PREFIX + payload).digest("base64url");
  return `v1.${payload}.${mac}`;
}

export function startPythonHost(options: {
  socketPath: string;
  key(): Buffer | null;
  inflight: InflightRequests;
  handlers: HostHandlers;
  /** How much text, in UTF-16 units, one request may have scrubbed: the decision log's size (decisionLogBytes). Without
   * it nothing is scrubbed. */
  scrubBudget?: () => number;
  now?: () => number;
  /** Who writes the Knowledge Base (index.ts knowledgeWriterFor): the write questions are answered only for "app". */
  knowledgeWriter?: "here" | "app";
  /** Who writes the agent platform's store (index.ts platformWriterFor): its questions are answered only for "app". */
  platformWriter?: "here" | "app";
}): Promise<PythonHost> {
  const now = options.now ?? Date.now;
  const seen = new Map<string, number>();
  /** The held-secret scrub each request has asked for so far; forgotten with the request. */
  const scrubbed = new WeakMap<InflightRequest, { questions: number; units: number }>();
  /** What each request has asked of the body and the platform so far; forgotten with the request. */
  const used = new WeakMap<InflightRequest, {
    body: boolean; sql: number; checks: number; delivered: Set<string>; approved: boolean; kept: Set<string>; refs: string[]; rebound: boolean; removed: boolean;
  }>();
  const platformUse = (request: InflightRequest) => {
    let found = used.get(request);
    if (!found) used.set(request, found = { body: false, sql: 0, checks: 0, delivered: new Set(), approved: false, kept: new Set(), refs: [], rebound: false, removed: false });
    return found;
  };
  // A question refused before its body was read: Node's server discards what is left of it, keeping none.
  const refuse = (res: ServerResponse, reason: string) => sendJson(res, 401, { error: `host: ${reason}` });
  const forbid = (res: ServerResponse, reason: string) => sendJson(res, 403, { error: `host: ${reason}` });

  /** The signed header, checked before the body is read; the body's own digest is checked once it is. */
  const verify = (header: string | undefined, path: string): { rid: string; request: InflightRequest; body: string } | string => {
    const key = options.key();
    if (!key) return "the app is not ready";
    const parts = typeof header === "string" ? header.split(".") : [];
    if (parts.length !== 3 || parts[0] !== "v1") return "no signed question";
    const expected = createHmac("sha256", key).update(HOST_PREFIX + parts[1]).digest();
    const given = Buffer.from(parts[2]!, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "bad signature";
    let claims: { rid?: unknown; nonce?: unknown; iat?: unknown; path?: unknown; body?: unknown };
    try { claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as typeof claims; } catch { return "bad payload"; }
    const time = now();
    if (typeof claims.iat !== "number" || Math.abs(time - claims.iat) > MAX_SKEW_MS) return "stale";
    if (claims.path !== path) return "signed for another path";
    if (typeof claims.body !== "string") return "signed for another body";
    if (typeof claims.nonce !== "string" || claims.nonce.length < 16 || claims.nonce.length > 64) return "bad nonce";
    const rid = claims.rid;
    const request = typeof rid === "string" ? options.inflight.get(rid) : undefined;
    if (typeof rid !== "string" || !request) return "no such request in flight";
    for (const [nonce, at] of seen) if (time - at > 2 * MAX_SKEW_MS) seen.delete(nonce); else break;
    if (seen.has(claims.nonce)) return "replayed";
    seen.set(claims.nonce, time);
    return { rid, request, body: claims.body };
  };

  /** The held-secret scrub, within what this request may still have scrubbed (see scrubBudget). */
  const scrub = (res: ServerResponse, texts: string[], request: InflightRequest) => {
    const used = scrubbed.get(request) ?? { questions: 0, units: 0 };
    if (used.questions >= SCRUB_QUESTIONS_MAX) return forbid(res, "this request asked to scrub enough already");
    const units = texts.reduce((total, text) => total + text.length, 0);
    const budget = Math.min(BODY_MAX, (options.scrubBudget?.() ?? -SCRUB_SLACK) + SCRUB_SLACK);
    if (used.units + units > budget) return sendJson(res, 413, { error: "host: more text to scrub than this server's decision log holds" });
    scrubbed.set(request, { questions: used.questions + 1, units: used.units + units });
    return sendJson(res, 200, { texts: options.handlers.scrubHeld(texts) });
  };

  /** Titles only of conversations the reader may read (the trace routes title only the roots they show): canSee of each
   * root's thread, as the threads-shown question answers it. */
  const titles = (res: ServerResponse, roots: TitleAsk[], auth: RequestAuth) => {
    const threads = [...new Set(roots.flatMap((root) => (typeof root.threadId === "string" ? [root.threadId] : [])))];
    const odd = roots.filter((root) => typeof root.threadId !== "string").map((root): OddThread => (Object.hasOwn(root, "threadId") ? { value: root.threadId } : {}));
    const shown = options.handlers.threadsShown(auth, { threads, odd });
    if (shown.shown.length !== threads.length || shown.oddShown.length !== odd.length || !shown.oddShown.every(Boolean)) {
      return forbid(res, "a title of a conversation the reader may not read");
    }
    return sendJson(res, 200, options.handlers.traceTitles(roots));
  };

  /** Slice 4a's questions, for a Knowledge Base read this server forwarded and the agent it names. */
  const knowledge = async (res: ServerResponse, path: string, ask: Record<string, unknown>, request: InflightRequest) => {
    if (request.group !== KNOWLEDGE_READ_GROUP) return forbid(res, "not a Knowledge Base read");
    const sources = options.handlers.knowledge();
    const target = knowledgeReadTarget(request.path);
    if (path === "/v1/kb-bots") {
      if (target) return forbid(res, "the overview is not this request's");
      return sendJson(res, 200, { bots: sources.overviewBots(request.auth) });
    }
    const bot = ask.bot;
    if (typeof bot !== "string" || !bot || bot.length > BOT_MAX) return sendJson(res, 400, { error: "host: bot must be an agent id" });
    if (path === "/v1/kb-store") {
      const named = target ? target.bot === bot : sources.overviewBots(request.auth).some((listed) => listed.botId === bot);
      if (!named) return forbid(res, "not an agent this request reads");
      if (ask.digest !== undefined) {
        // The app, the writer, sets a file aside under its lock as it reads it: confirmed by the bytes it read.
        if (options.knowledgeWriter !== "app" || sources.writer !== "app") return forbid(res, "the app is not this server's Knowledge Base writer");
        if (typeof ask.digest !== "string" || !SHA256_HEX.test(ask.digest)) return sendJson(res, 400, { error: "host: digest must be the SHA-256 of the bytes read" });
        return sendJson(res, 200, sources.inspect(bot, ask.digest));
      }
      const reads = ask.want;
      if (!strings(reads) || !reads.every((read) => STORE_READS.has(read))) return sendJson(res, 400, { error: "host: want must list list, damaged or enabled" });
      return sendJson(res, 200, sources.store(bot, knowledgeStoreWant(reads)));
    }
    if (target?.bot !== bot) return forbid(res, "not the agent this request reads");
    if (path === "/v1/kb-facts") {
      // The visibility gate answered this request's agent before it was forwarded: a reader who cannot see it now is
      // told it does not exist, as the gate would tell them.
      const shown = options.handlers.visibility(request.auth, { threads: [], bots: [bot], routines: [], odd: [] }).bots[bot]?.visible === true;
      return sendJson(res, 200, shown ? sources.facts(request.auth, bot, ask.dataRoom === true) : { exists: false });
    }
    // The view alone asks the readiness and starts the vectors' preparation.
    if (target.file !== undefined && (path === "/v1/kb-readiness" || path === "/v1/kb-prepare-vectors")) return forbid(res, "only the view asks this");
    if (path === "/v1/kb-readiness" || path === "/v1/kb-prepare-vectors") {
      // And only for someone who may ask a Knowledge Base that is on, as the view asks them (bot-knowledge.ts: its
      // readiness only `canAsk && enabled`, and only then prepareVectors). A damaged index the app left in place (its
      // writer held still) is on, as the view reads it.
      const shown = options.handlers.visibility(request.auth, { threads: [], bots: [bot], routines: [], odd: [] }).bots[bot]?.visible === true;
      const facts = shown ? sources.facts(request.auth, bot, false) : { exists: false as const };
      const read = facts.exists && facts.canAsk ? sources.store(bot, { enabled: true }) : null;
      const on = read !== null && (("enabled" in read && read.enabled === true) || ("damaged" in read && read.damaged === true));
      if (!on) return forbid(res, "only for someone who may ask this Knowledge Base, while it is on");
    }
    if (path === "/v1/kb-readiness") return sendJson(res, 200, await sources.readiness(bot));
    if (path === "/v1/kb-prepare-vectors") {
      sources.prepareVectors(bot);
      return sendJson(res, 200, {});
    }
    return sendJson(res, 404, { error: `host: no question ${path}` });
  };

  /** The write questions, for a Knowledge Base write in flight (forwarded, or the writer RPC's) and the agent it names. */
  const knowledgeWrite = async (res: ServerResponse, path: string, ask: Record<string, unknown>, request: InflightRequest) => {
    const target = request.group === KNOWLEDGE_WRITE_GROUP ? knowledgeWriteTarget(request.method ?? "", request.path) : null;
    if (!target) return forbid(res, "not a Knowledge Base write");
    const sources = options.handlers.knowledgeWrite?.();
    if (!sources) throw new Error("this server gave the app no Knowledge Base writes");
    // Unless the app is the store's writer, this server's own reads set damaged files aside: it never answers the app.
    if (options.knowledgeWriter !== "app" || sources.writer !== "app") return forbid(res, "the app is not this server's Knowledge Base writer");
    if (path === "/v1/kb-name-keys") {
      if (!strings(ask.names) || ask.names.length > NAME_KEYS_MAX) return sendJson(res, 400, { error: "host: names must be a short list of strings" });
      return sendJson(res, 200, { keys: sources.nameKeys(ask.names) });
    }
    const bot = ask.bot;
    if (typeof bot !== "string" || !bot || bot.length > BOT_MAX) return sendJson(res, 400, { error: "host: bot must be an agent id" });
    if (bot !== target.bot) return forbid(res, "not the agent this request writes");
    if (path === "/v1/kb-rights") return sendJson(res, 200, sources.rights(request.auth, bot, ask.dataRoom === true && target.op !== "pdf"));
    if (path === "/v1/kb-store") {
      // The reply view's damaged copies alone, for a copy whose name the app cannot read: read here, as the route reads
      // them (the write may have landed, so the view must not fail). The PDF upload's view is this server's.
      const want = ask.want;
      if (target.op !== "pdf" && ask.digest === undefined && strings(want) && want.length === 1 && want[0] === "damaged") {
        return sendJson(res, 200, options.handlers.knowledge().store(bot, { damaged: true }));
      }
      // Confirmed by the bytes the app read, never by the path alone.
      if (typeof ask.digest !== "string" || !SHA256_HEX.test(ask.digest)) return sendJson(res, 400, { error: "host: digest must be the SHA-256 of the bytes read" });
      return sendJson(res, 200, sources.store(bot, ask.digest));
    }
    // The PDF upload's answer and view are this server's own; a deletion's view prepares no vectors, as the routes'.
    if (target.op === "pdf" && (path === "/v1/kb-readiness" || path === "/v1/kb-prepare-vectors")) return forbid(res, "the PDF upload's view is this server's");
    if (path === "/v1/kb-readiness") return sendJson(res, 200, await sources.readiness(bot));
    if (path === "/v1/kb-prepare-vectors") {
      if (target.op === "remove" || target.op === "damaged") return forbid(res, "a deletion prepares no vectors");
      sources.prepareVectors(bot);
      return sendJson(res, 200, {});
    }
    return sendJson(res, 404, { error: `host: no question ${path}` });
  };

  /** The app, the writer, is about to rename or remove a file for this Knowledge Base read or write, which is still in
   * flight here (verify checked it, and nothing has run since). */
  const commit = (res: ServerResponse, ask: unknown, request: InflightRequest) => {
    if (request.group !== KNOWLEDGE_WRITE_GROUP && request.group !== KNOWLEDGE_READ_GROUP) return forbid(res, "not a Knowledge Base read or write");
    if (options.knowledgeWriter !== "app" || options.handlers.knowledgeWrite?.().writer !== "app") return forbid(res, "the app is not this server's Knowledge Base writer");
    if (typeof ask !== "object" || ask === null || Array.isArray(ask) || Object.keys(ask).length) return sendJson(res, 400, { error: "host: commit takes nothing" });
    request.committing = true;
    request.committedAt = performance.now();
    return sendJson(res, 200, {});
  };

  /** Slice 4b2's questions, about the answer to an Ask this server forwarded: the agent is its path's, the body the one
   * this server read; whether the question comes in turn is the answer's own state (routes/knowledge-ask-bridge.ts). */
  const knowledgeAsk = async (res: ServerResponse, path: string, ask: unknown, rid: string, request: InflightRequest) => {
    if (request.group !== KNOWLEDGE_ASK_GROUP) return forbid(res, "not a Knowledge Base question");
    const target = knowledgeAskTarget(request.path);
    const { signal, respond } = request;
    if (!target || !signal || !respond) return forbid(res, "not a Knowledge Base question");
    const sources = options.handlers.knowledgeAsk?.();
    if (!sources) throw new Error("this server gave the app no Knowledge Base answers");
    /** A question this server cannot read stops the answer (Ask's 503), whatever the app does next. */
    const malformed = (status: 400 | 404, reason: string) => {
      sources.malformed(rid, respond);
      return sendJson(res, status, { error: `host: ${reason}` });
    };
    if (typeof ask !== "object" || ask === null || Array.isArray(ask)) return malformed(400, "expected a JSON object");
    const asked = ask as Record<string, unknown>;
    const reply = (answer: object) => {
      if (!("refuse" in answer)) return sendJson(res, 200, answer);
      const { refuse, reason } = answer as AskOutOfTurn;
      return sendJson(res, refuse, { error: `host: ${reason}` });
    };
    if (path === "/v1/kb-ask-begin") {
      // The question and its scope are the body this server read: nothing the app sends, but that it has no room.
      const keys = Object.keys(asked);
      if (keys.length && (keys.length > 1 || asked.busy !== true)) return malformed(400, "begin takes nothing, or {busy: true}");
      return reply(await sources.begin(rid, { auth: request.auth, botId: target.bot, body: request.body, signal, respond }, { busy: asked.busy === true }));
    }
    if (path === "/v1/kb-ask-generate") {
      if (typeof asked.prompt !== "string") return malformed(400, "prompt must be a string");
      return reply(await sources.generate(rid, asked.prompt));
    }
    if (path === "/v1/kb-ask-cached") {
      if (!strings(asked.ids)) return malformed(400, "ids must be a list of strings");
      return reply(await sources.cached(rid, asked.ids));
    }
    // A ranking's passages, as their texts or (too large to send back) as `ids`, their hashes, as `cached` takes them.
    const { passages: texts, ids } = asked;
    const passages = ids === undefined ? (strings(texts) ? texts : null) : texts === undefined && strings(ids) ? { ids } : null;
    if (path === "/v1/kb-ask-rank") {
      if (!strings(asked.queries) || !passages) return malformed(400, "queries and passages must be lists of strings");
      return reply(await sources.rank(rid, asked.queries, passages));
    }
    // Slice 4d2: only while the app ranks (else neither is a question).
    if (path === "/v1/kb-ask-rank-permit" && sources.rankPermit) {
      if (!strings(asked.queries) || !passages) return malformed(400, "queries and passages must be lists of strings");
      return reply(await sources.rankPermit(rid, asked.queries, passages));
    }
    if (path === "/v1/kb-ask-rank-check" && sources.rankCheck) {
      if (!places(asked.queries) || !places(asked.passages)) return malformed(400, "queries and passages must be lists of places");
      return reply(sources.rankCheck(rid, asked.queries, asked.passages));
    }
    if (path === "/v1/kb-ask-finish") return reply(sources.finish(rid, asked));
    return malformed(404, `no question ${path}`);
  };

  const automation = (res: ServerResponse, path: string, ask: unknown, request: InflightRequest) => {
    if (request.group !== AUTOMATION_READ_GROUP) return forbid(res, "not an automation read");
    if (path !== "/v1/auto-state") return sendJson(res, 404, { error: `host: no question ${path}` });
    const sources = options.handlers.automation?.();
    if (!sources) throw new Error("this server gave the app no automations");
    if (typeof ask !== "object" || ask === null || Array.isArray(ask) || Object.keys(ask).length) return sendJson(res, 400, { error: "host: auto-state takes nothing" });
    const state = automationState(sources, request.path, request.auth);
    return state ? sendJson(res, 200, state, automationStateJson(state)) : forbid(res, "not an automation read");
  };

  /** A lazy body (groups.ts `body`), read once for the request's own handler: its secrets held back here. */
  const lazyBody = async (res: ServerResponse, ask: unknown, request: InflightRequest) => {
    if (!request.readBody) return forbid(res, "this request's body is not the app's to ask for");
    if (!isObject(ask) || Object.keys(ask).length) return sendJson(res, 400, { error: "host: the body question takes nothing" });
    const used = platformUse(request);
    if (used.body) return sendJson(res, 409, { error: "host: this request's body was read already" });
    used.body = true;
    return sendJson(res, 200, await request.readBody());
  };

  /** The agent platform's questions: the request (or tick) it is about decides what may be asked, and of what. */
  const platformWrites = async (res: ServerResponse, path: string, ask: unknown, rid: string, request: InflightRequest) => {
    const writing = request.group === PLATFORM_WRITE_GROUP || request.group === PLATFORM_TICK_GROUP;
    if (!writing) return forbid(res, "not an agent platform write");
    const sources = options.handlers.platformWrites?.();
    if (!sources) throw new Error("this server gave the app no agent platform answers");
    // Unless the app writes the store, nothing it is told here may be written by it.
    if (options.platformWriter !== "app" || sources.writer !== "app") return forbid(res, "the app is not this server's agent platform writer");
    if (!isObject(ask)) return sendJson(res, 400, { error: "host: expected a JSON object" });
    const used = platformUse(request);
    const method = request.method ?? "";
    const tick = request.group === PLATFORM_TICK_GROUP ? platformTickKind(request.path) : null;
    const asker: PlatformAsker = tick ? { kind: "tick", tick } : { kind: "request", auth: request.auth };
    const answer = (value: object) => ("refused" in value ? forbid(res, (value as PlatformRefusal).refused) : sendJson(res, 200, value));

    if (path === "/v1/platform-sql-run") {
      const sqlAsk = tick ? (PLATFORM_WORK_TICKS.has(tick) ? stepAsk(ask) : null) : platformAskTarget(method, request.path) ? botAsk(ask) : null;
      if (sqlAsk === null) return forbid(res, "this request runs no governed query");
      if (typeof sqlAsk === "string") return sendJson(res, 400, { error: `host: ${sqlAsk}` });
      if (used.sql >= PLATFORM_SQL_RUNS_MAX) return forbid(res, "this request ran enough queries already");
      used.sql += 1;
      return answer(await sources.sqlRun(asker, sqlAsk));
    }
    if (path === "/v1/platform-sql-connector") {
      const target = tick ? null : platformConnectorTarget(method, request.path);
      if (!target || asker.kind !== "request") return forbid(res, "this request checks no SQL connection");
      const op = ask.op;
      if (typeof op !== "string" || !target.ops.includes(op as PlatformConnectorOp)) return forbid(res, "not a check this route makes");
      const named = "connector" in target ? ask.connector === target.connector && ask.connectorSlug === undefined
        : ask.connectorSlug === target.connectorSlug && ask.connector === undefined;
      if (!named || Object.keys(ask).length !== 2) return forbid(res, "not the connection this request names");
      if (used.checks >= PLATFORM_CHECKS_MAX) return forbid(res, "this request checked enough already");
      used.checks += 1;
      const ref: PlatformConnectorRef = "connector" in target ? { connector: target.connector } : { connectorSlug: target.connectorSlug };
      return answer(await sources.connector(asker.auth, ref, op as PlatformConnectorOp));
    }
    if (path === "/v1/platform-action-webhook") {
      const action = ask.action;
      if (typeof action !== "string" || !PLATFORM_ID.test(action) || Object.keys(ask).length !== 1) return sendJson(res, 400, { error: "host: action must be an action's id" });
      const allowed = tick ? PLATFORM_WORK_TICKS.has(tick) : platformActionTarget(method, request.path)?.action === action;
      if (!allowed) return forbid(res, "not an action this request executes");
      if (used.delivered.has(action) || used.delivered.size >= PLATFORM_WEBHOOKS_MAX) return forbid(res, "this request called that webhook already");
      used.delivered.add(action);
      return answer(await sources.deliver(asker, action));
    }
    if (path === "/v1/platform-action-approval") {
      const action = ask.action;
      if (typeof action !== "string" || !PLATFORM_ID.test(action) || Object.keys(ask).length !== 1) return sendJson(res, 400, { error: "host: action must be an action's id" });
      if (asker.kind !== "request" || platformActionTarget(method, request.path)?.action !== action) return forbid(res, "not an action this request approves");
      if (used.approved) return forbid(res, "this request approved that action already");
      used.approved = true;
      return answer(await sources.approveAction(asker.auth, action));
    }
    if (path === "/v1/platform-secret") {
      const target = tick ? null : platformSecretTarget(method, request.path);
      if (!target || asker.kind !== "request") return forbid(res, "this request keeps no secret");
      const keys = Object.keys(ask).sort().join(",");
      if (typeof ask.keep === "string" && (keys === "keep" || keys === "keep,owner")) {
        const value = request.held?.[ask.keep];
        if (!target.fields.includes(ask.keep) || typeof value !== "string" || !value) return forbid(res, "no secret of this request's body is held in that field");
        if (used.kept.has(ask.keep)) return forbid(res, "that secret was kept already");
        // An edit's entry is the path's connection or tool's; a creation names the id it gives the new one.
        const owner = ask.owner;
        if (target.owner ? owner !== undefined : typeof owner !== "string" || !PLATFORM_ID.test(owner)) {
          return sendJson(res, 400, { error: "host: owner names the id of a new connection or tool, and only for a creation" });
        }
        const kept = sources.keepSecret(asker.auth, target, ask.keep, value, request.shown, owner as string | undefined);
        // Kept only once it is: a refused keep lets no old password go.
        if (!("refused" in kept)) {
          used.kept.add(ask.keep);
          used.refs.push(kept.ref);
          // Let go when the request ends unless a row holds it then (F); at once if it ended meanwhile.
          request.onEnd ??= () => sources.releaseKept(used.refs);
          if (options.inflight.get(rid) !== request) sources.releaseKept(used.refs);
        }
        return answer(kept);
      }
      if (typeof ask.rebind === "string" && keys === "rebind") {
        if (!target.owner || method !== "PUT" || !target.fields.includes(ask.rebind) || used.rebound) return forbid(res, "this request binds no secret again");
        if (request.held?.[ask.rebind]) return forbid(res, "this request's body holds a new secret in that field: keep it instead");
        used.rebound = true;
        return answer(sources.rebindSecret(asker.auth, target, request.shown));
      }
      if (typeof ask.remove === "string" && keys === "remove") {
        if (!target.replaces || used.removed || !ask.remove) return forbid(res, "this request removes no secret");
        // As saveConnector and removeConnector: an edit lets the old password go only for the new one it kept.
        if (method === "PUT" && !used.kept.has("password")) return forbid(res, "this request kept no new password to replace that one");
        const removed = sources.removeSecret(asker.auth, target.replaces, ask.remove, method === "DELETE" ? "unused" : "replaced");
        if (!("refused" in removed)) used.removed = true;
        return answer(removed);
      }
      return sendJson(res, 400, { error: "host: ask to keep a field (for a creation, under the new id), to bind one again, or to remove a reference" });
    }
    return sendJson(res, 404, { error: `host: no question ${path}` });
  };

  const server: Server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://host").pathname;
    if (req.method !== "POST") return sendJson(res, 405, { error: "host: POST only" });
    // Nothing is read of a question until its header says this server's child signed it about a request in flight.
    const verified = verify(req.headers[HOST_HEADER] as string | undefined, path);
    if (typeof verified === "string") return refuse(res, verified);
    verified.request.asked = true;
    const body = await readRaw(req);
    if (!body) return sendJson(res, 413, { error: "host: body too large" });
    if (verified.body !== createHash("sha256").update(body).digest("base64url")) return refuse(res, "signed for another body");
    const { rid } = verified;
    // The request may have ended while its question was read.
    const request = options.inflight.get(rid);
    if (request !== verified.request) return refuse(res, "no such request in flight");
    const { auth } = request;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      // An Ask question that is not JSON is one knowledgeAsk cannot read either (`malformed`).
      if (!path.startsWith("/v1/kb-ask-")) return sendJson(res, 400, { error: "host: expected JSON" });
      parsed = undefined;
    }
    const ask = parsed as Record<string, unknown>;
    if (GENERAL_QUESTIONS.has(path) && !GROUP_QUESTIONS.get(request.group)?.has(path)) return forbid(res, "not a question this request's route asks");
    try {
      if (path === "/v1/visibility") {
        if (!strings(ask.threads) || !strings(ask.bots) || (ask.routines !== undefined && !strings(ask.routines))) {
          return sendJson(res, 400, { error: "host: threads, bots and routines must be lists of strings" });
        }
        if (ask.odd !== undefined && !oddThreads(ask.odd)) return sendJson(res, 400, { error: "host: odd must be a list of objects" });
        return sendJson(res, 200, options.handlers.visibility(auth, { threads: ask.threads, bots: ask.bots, routines: ask.routines ?? [], odd: ask.odd ?? [] }));
      }
      if (path === "/v1/scrub-held") {
        if (!strings(ask.texts)) return sendJson(res, 400, { error: "host: texts must be a list of strings" });
        return scrub(res, ask.texts, request);
      }
      if (path === "/v1/usage-facts") {
        const want = ask.want;
        if (!strings(want) || want.length > 3 || !want.every((fact) => USAGE_FACTS.has(fact))) {
          return sendJson(res, 400, { error: "host: want must list prices, budget or currency" });
        }
        return sendJson(res, 200, options.handlers.usageFacts(want as UsageFact[]));
      }
      if (path === "/v1/threads-shown") {
        if (!strings(ask.threads) || !oddThreads(ask.odd)) return sendJson(res, 400, { error: "host: threads must be strings and odd objects" });
        return sendJson(res, 200, options.handlers.threadsShown(auth, { threads: ask.threads, odd: ask.odd }));
      }
      if (path === "/v1/platform-facts") {
        if (!strings(ask.want) || ask.want.length > PLATFORM_FACTS_MAX) return sendJson(res, 400, { error: "host: want must be a short list of fact names" });
        const sources = options.handlers.platform?.();
        if (!sources) throw new Error("this server gave the app no platform facts");
        const answer = sources.facts(auth, request.group, ask.want);
        return "refused" in answer ? forbid(res, answer.refused) : sendJson(res, 200, answer.facts);
      }
      if (path === "/v1/trace-live") return sendJson(res, 200, options.handlers.traceLive());
      if (path === "/v1/trace-titles") {
        const roots = ask.roots;
        if (!oddThreads(roots) || !roots.every((root) => typeof (root as TitleAsk).startedAt === "number")) {
          return sendJson(res, 400, { error: "host: roots must be objects with a startedAt" });
        }
        return titles(res, roots as TitleAsk[], auth);
      }
      if (path.startsWith("/v1/auto-wait-")) {
        const answer = request.group === AUTOMATION_WAITS_GROUP ? request.waitQuestion?.(path, ask) ?? null : null;
        return answer ? sendJson(res, 200, answer) : forbid(res, "not a question this waits operation asks");
      }
      if (path.startsWith("/v1/auto-hook-")) {
        const answer = request.group === AUTOMATION_WEBHOOKS_GROUP ? request.hookQuestion?.(path, ask) ?? null : null;
        return answer ? sendJson(res, 200, answer) : forbid(res, "not a question this webhooks operation asks");
      }
      if (path.startsWith("/v1/auto-app-")) {
        const answer = request.group === AUTOMATION_APP_EVENTS_GROUP ? request.appQuestion?.(path, ask) ?? null : null;
        return answer ? sendJson(res, 200, answer) : forbid(res, "not a question this app-events operation asks");
      }
      if (path.startsWith("/v1/kb-vector-") && request.vectorQuestion) {
        const answer = request.vectorQuestion(path, ask);
        return answer ? sendJson(res, 200, answer) : forbid(res, "not a question this preparation asks");
      }
      if (path === "/v1/body") return await lazyBody(res, ask, request);
      if (path.startsWith("/v1/platform-")) return await platformWrites(res, path, ask, rid, request);
      if (path.startsWith("/v1/auto-")) return automation(res, path, ask, request);
      if (path.startsWith("/v1/kb-ask-")) return await knowledgeAsk(res, path, ask, rid, request);
      if (path === "/v1/kb-commit") return commit(res, ask, request);
      if (path.startsWith("/v1/kb-") && request.group === KNOWLEDGE_WRITE_GROUP) return await knowledgeWrite(res, path, ask, request);
      if (path.startsWith("/v1/kb-")) return await knowledge(res, path, ask, request);
    } catch (error) {
      if (path.startsWith("/v1/kb-")) {
        // What the Knowledge Base route threw, as index.ts's handler answers it there (its status, else 500, and its
        // message), so the app answers the reader the same.
        const message = error instanceof Error ? error.message : String(error);
        const status = (error as { status?: unknown } | null)?.status;
        return sendJson(res, 500, { error: `host: ${message}`, thrown: { message, ...(typeof status === "number" ? { status } : {}) } });
      }
      return sendJson(res, 500, { error: `host: ${error instanceof Error ? error.message : "failed"}` });
    }
    return sendJson(res, 404, { error: `host: no question ${path}` });
  });

  server.maxConnections = HOST_CONNECTIONS_MAX;
  server.keepAliveTimeout = HOST_KEEP_ALIVE_MS;
  return new Promise((resolve, reject) => {
    rmSync(options.socketPath, { force: true });
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      chmodSync(options.socketPath, 0o600);
      server.off("error", reject);
      resolve({
        socketPath: options.socketPath,
        close: () => new Promise<void>((done) => { server.close(() => { rmSync(options.socketPath, { force: true }); done(); }); server.closeAllConnections?.(); }),
      });
    });
  });
}
