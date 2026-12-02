// The routes the Python app (be/app) may answer, in named groups. A group is forwarded only while the app runs and its
// name is in OMB_PYTHON_ROUTES (or it is `always`); otherwise the TypeScript handler answers as before. Each migration
// slice adds its group here, keeps the TypeScript handler until the slice is retired, and lists rollback as taking the
// name out of OMB_PYTHON_ROUTES. Plan: devops/docs/system_docs/python-backend-migration-analysis.md.

import { ACCESS_MAP_PATH } from "../../shared/access-map.ts";

export interface PythonRouteGroup {
  name: string;
  matches(method: string, path: string): boolean;
  /** `none`: no request body is forwarded. `json`: the body is read with readBody (so the gates' body checks run),
   * then sent on as JSON. `lazy`: nothing is read before the app answers; the app asks for the body (host.ts
   * `/v1/body`) exactly where the TypeScript handler reads it, so a caller it refuses first is refused whatever they
   * sent. Raw bodies (uploads) are not supported yet. */
  body: "none" | "json" | "lazy";
  /** For a `lazy` body: the top-level fields of the request's body that carry a secret this server keeps (a SQL
   * password, a tool's signing secret). The app reads a stand-in of the same JSON type and code-point length in each, and
   * asks this server to keep the value (host.ts `/v1/platform-secret`): the value itself never reaches the app. */
  held?(method: string, path: string): readonly string[];
  /** A non-GET of the group re-reads the clinic audience stamp once it is answered, as index.ts `restampAfter` does
   * for the TypeScript handlers, so a publication or access-team write takes effect on the very next request. */
  restamp?: true;
  bodyLimit?: number;
  /** While the app is not ready: true lets the TypeScript handler answer; false answers 503. */
  fallback: boolean;
  timeoutMs: number;
  /** A name in createPythonApp's `contexts`: facts of this server the request needs, signed into its principal. */
  context?: string;
  /** A name in createPythonApp's `prepare`: a step this server finishes before it forwards, as the TypeScript handler
   * does before it reads (the usage ledger's flush). */
  prepare?: string;
  /** Forwarded whenever the app runs, whatever OMB_PYTHON_ROUTES says. */
  always?: true;
  /** The caller leaving does not stop the request: the app answers it to its end and this server drops the answer, as
   * the TypeScript handler runs on after its caller left (the Knowledge Base view still prepares the vectors). Other
   * groups stop asking the app once the caller is gone. */
  runsToEnd?: true;
  /** This server's own answers on the group's paths (the app down, gone mid-request, unreadable or too slow) carry
   * `cache-control: private, no-store`, as every answer of the group's TypeScript handler does. */
  noStore?: true;
  /** A name in createPythonApp's `preludes`: the TypeScript handler's own steps before it reads the body (rights, the
   * switch), run here before forward reads it, so a caller who may not ask is refused whatever they sent. */
  prelude?: string;
  /** The group's routes send CSV downloads (text/csv), piped through as they are. Every other reply of the app must be
   * JSON, which goes back through ctx.json; anything else is answered 502 (forward.ts). */
  csv?: true;
  /** The app answers through the host socket's questions about this request's own answer (Slice 4b2's Ask): its entry
   * in flight carries the body this server read, a signal aborted when the request ends, and `respond`, this server's
   * own answer to it. The caller is answered only through `respond`, never with the app's reply. */
  bridge?: true;
  /** A bridged group's app asks its first host question within this, or this server answers 504 itself. */
  firstQuestionMs?: number;
  /** The app may hand a request back (reply header `x-clinicle-defer`): this server's own handler then answers it, as
   * though the group were off. Only for reads (`body: "none"`), which change nothing. */
  defers?: true;
  /** A request whose path, query or body holds a held secret is answered 400 and never sent, and a held secret in the
   * app's reply is masked (forward.ts): for a group with no known secret field to hold back (`held`), such as a
   * feature's. */
  refusesHeld?: true;
}

/** The Knowledge Base read group (Slice 4a): the host socket answers its `/v1/kb-*` questions for no other group. */
export const KNOWLEDGE_READ_GROUP = "knowledge-read";
export const AUTOMATION_READ_GROUP = "automation-read";
/** Slice 7d: the Python app owns waits.json (waits-owner.ts). It forwards no request: the server's own operations go to
 * the app, whose `/v1/auto-wait-*` questions the host socket answers for no other group. */
export const AUTOMATION_WAITS_GROUP = "automation-waits";
/** Slice 7e: the Python app owns webhooks.json (webhooks-owner.ts), as it does the waits': no request is forwarded, and
 * the host socket answers its `/v1/auto-hook-*` questions for no other group. */
export const AUTOMATION_WEBHOOKS_GROUP = "automation-webhooks";
/** Slice 7f: the Python app owns app-triggers.json (app-triggers-owner.ts), likewise: no request is forwarded, and the
 * host socket answers its `/v1/auto-app-*` questions for no other group. */
export const AUTOMATION_APP_EVENTS_GROUP = "automation-app-events";
/** The Knowledge Base Ask group (Slice 4b2): the host socket answers its `/v1/kb-ask-*` questions for no other group. */
export const KNOWLEDGE_ASK_GROUP = "knowledge-ask";
/** Ask's own time limit (routes/bot-knowledge.ts ASK_TIMEOUT_MS) answers first; this server's wait for the app's reply
 * is above it, as the app's wait for each host question (150 s) is: an upstream socket is quiet for the whole answer. */
export const KNOWLEDGE_ASK_TIMEOUT_MS = 180_000;
/** How long the app may take to ask Ask's begin, its first question, before which nothing of the answer has started. */
export const KNOWLEDGE_ASK_BEGIN_MS = 10_000;

/** Slice 4d2: the Knowledge Base's vector preparations this server runs in the app (vectors.ts), each a call of this
 * server's own. In no route group, so OMB_PYTHON_ROUTES cannot turn it on (OMB_PYTHON_VECTORS does). */
export const KNOWLEDGE_VECTORS_GROUP = "knowledge-vectors";

/** The Knowledge Base write group: the host socket answers its `/v1/kb-*` write questions for no other group. Turned on
 * only beside the read group (activeGroups), which makes the Python app the store's writer (knowledgeWriterOf). */
export const KNOWLEDGE_WRITE_GROUP = "knowledge-write";
/** The write group's own timeout: the longest write, a 30 MB PDF and its index with every fsync, and its view's
 * readiness (Ollama 2 s, Milvus 15 s). */
export const KNOWLEDGE_WRITE_TIMEOUT_MS = 30_000;

/** One Knowledge Base write: the PUT of the switch, an upload, a document ("pdf": the PDF or document upload, the writer
 * RPC's, python-app/knowledge-writer.ts), a file's PATCH or DELETE, or the DELETE of the damaged copies. */
export type KnowledgeWriteOp = "enabled" | "upload" | "pdf" | "edit" | "remove" | "damaged";

/** routes/bot-knowledge.ts KNOWLEDGE_ROUTE with a write's target (none, enabled, damaged, pdf, document or a file's id)
 * and nothing after it. */
const KNOWLEDGE_WRITE_PATH = /^\/api\/bots\/([\w-]{1,128})\/knowledge(?:\/(enabled|damaged|pdf|document|[a-f\d]{64}))?$/;

/** The agent and the write a request makes, as the TypeScript route tells them apart (the same path is a PATCH or a
 * DELETE of a file); null for anything that is not a Knowledge Base write. */
export function knowledgeWriteTarget(method: string, path: string): { bot: string; op: KnowledgeWriteOp } | null {
  const match = KNOWLEDGE_WRITE_PATH.exec(path);
  if (!match) return null;
  const target = match[2];
  const op: KnowledgeWriteOp | null = target === "enabled" ? (method === "PUT" ? "enabled" : null)
    : target === "damaged" ? (method === "DELETE" ? "damaged" : null)
    : target === "pdf" || target === "document" ? (method === "POST" ? "pdf" : null)
    : target === undefined ? (method === "POST" ? "upload" : null)
    : method === "PATCH" ? "edit" : method === "DELETE" ? "remove" : null;
  return op ? { bot: match[1]!, op } : null;
}

/** The agent platform's read groups (Slice 5d): the host socket answers `/v1/platform-facts` for no other group. */
export const PLATFORM_READ_GROUP = "platform-read";
export const ACCESS_MAP_READ_GROUP = "access-map-read";
export const SQLSERVER_READ_GROUP = "sqlserver-read";

/** The GETs of routes/agent-platform.ts the app answers (be/app agentplatform/read_routes.py READ_ROUTES), on exactly
 * these paths. Everything else stays with the TypeScript handlers: every other method, the group managers' paths, the
 * semantic layer, the reads of this server's memory alone (people, libraries/<id>, alias suggestions, a mapping set's
 * index) and every path the handlers answer 404. */
const PLATFORM_READ_PATH = new RegExp(`^/api/agent-platform/(?:${[
  "me/(?:sql-agents|memory|actions|runs|follow-ups|access/[\\w-]{1,128})",
  "audit|builder-policy|capability-types|overview|knowledge-spaces|tools|teams|runs|actions",
  "bots/[\\w-]{1,128}(?:/(?:versions|published))?",
  "sql/(?:connectors(?:/[^/]{1,600}/snapshots)?|snapshots/[^/]{1,600}(?:/profiles/[^/]{1,600})?|proposals|mapping-sets)",
  "analytics/(?:settings|history)",
  "runs/[^/]{1,600}",
].join("|")})$`);

/** The facts and signed context the three read groups share (platform-read.ts). */
const platformReadGroup = (name: string, matches: (path: string) => boolean): PythonRouteGroup => ({
  name,
  // GET only, as the TypeScript handlers read; a HEAD and every write stay with them.
  matches: (method, path) => method === "GET" && matches(path),
  body: "none",
  fallback: true,
  timeoutMs: 30_000,
  context: "platform",
  // A refusal, a missing item or anything the app will not read as this server would: this server's own handler answers.
  defers: true,
  // Every answer of these handlers is private, this server's own 502 and 504 on these paths too.
  noStore: true,
});

/** A new Python feature's routes (be/app clinicle_app/features): `prefix` and the paths under it, every method but
 * HEAD (ctx.json cannot re-send a body-less reply), as JSON, for the person the signed `person` context names. Off
 * unless OMB_PYTHON_ROUTES names `feature-<name>`; no TypeScript handler, so no fallback. */
export const featureGroup = (name: string, prefix: string): PythonRouteGroup => ({
  name: `feature-${name}`,
  matches: (method, path) => method !== "HEAD" && (path === prefix || path.startsWith(`${prefix}/`)),
  body: "json",
  fallback: false,
  timeoutMs: 10_000,
  context: "person",
  refusesHeld: true,
  noStore: true,
});

export const PYTHON_ROUTE_GROUPS: readonly PythonRouteGroup[] = [
  {
    // Diagnostic: the app's own health, admin scope (request-auth.ts denies clients by default). No TypeScript handler.
    name: "python-health",
    matches: (_method, path) => path === "/api/python/health",
    body: "none",
    fallback: false,
    timeoutMs: 5_000,
    always: true,
  },
  {
    // Slice 1: GET /api/announcements (routes/announcements.ts; be/app/src/clinicle_app/announcements). Public cards,
    // the same for everyone. Every method but HEAD: the TypeScript handler answers 405 to all but GET, and so does the
    // app; a HEAD reply has no body for ctx.json to re-send, so HEAD stays with the TypeScript handler. The app keeps
    // its own cache file, so the fallback to TypeScript while the app is down never shares a writer.
    name: "announcements",
    matches: (method, path) => path === "/api/announcements" && method !== "HEAD",
    body: "none",
    fallback: true,
    // A page's ask waits at most 3 s for a first download (feed.ts ANNOUNCEMENTS_FIRST_WAIT_MS).
    timeoutMs: 10_000,
  },
  {
    // Slice 2a: the decision log and admin activity, as JSON and CSV (routes/status.ts; be/app/src/clinicle_app/records).
    // GET only, as the TypeScript handlers are. The app reads the append-only logs this server writes, asks the host
    // socket what the reader may see and to scrub held secrets, and is told the retention window and whether recording
    // is on (`records`). A CSV download is still recorded by the always-on audit, which watches this server's answer.
    name: "records",
    matches: (method, path) => method === "GET" && RECORDS_PATHS.has(path),
    body: "none",
    fallback: true,
    timeoutMs: 30_000,
    context: "records",
    csv: true,
  },
  {
    // Slice 2b: usage, as JSON and CSV (routes/usage.ts; be/app/src/clinicle_app/usage). GET only, as the TypeScript
    // handler is; the traces under /api/usage/traces stay with it (2c). This server flushes its pending ledger writes
    // before it forwards (`usage`), as the handler does before it reads; the app reads the ledger, and asks the host
    // socket what the reader may see and for the prices, the budget and the currency. A CSV download is still recorded
    // by the always-on audit, which watches this server's answer.
    name: "usage",
    matches: (method, path) => method === "GET" && USAGE_PATHS.has(path),
    body: "none",
    fallback: true,
    timeoutMs: 30_000,
    prepare: "usage",
    csv: true,
  },
  {
    // Slice 2c: the usage traces, the list and one trace (routes/usage.ts; be/app/src/clinicle_app/traces). GET only, on
    // exactly the paths the TypeScript route answers. This server flushes its pending ledger writes first (`usage`), as
    // the route does; the app reads the ledger and the span files, and asks the host socket which threads the reader may
    // read, for the recorder's live turns and their bots, and for each root's title (the messages stay here).
    name: "traces",
    matches: (method, path) => method === "GET" && (path === "/api/usage/traces" || TRACE_PATH.test(path)),
    body: "none",
    fallback: true,
    timeoutMs: 30_000,
    prepare: "usage",
  },
  {
    // Slice 4a: the Knowledge Base read routes (routes/bot-knowledge.ts; be/app/src/clinicle_app/knowledgebase). GET only:
    // the overview, one agent's view, and one file's text; HEAD, /original, Ask and every write stay with the
    // TypeScript handler, which remains the store's only writer. The app reads the store itself and asks the host socket
    // for the reader's rights, the overview's agents, the model and readiness, and to prepare the vectors where the view
    // does; a file it cannot read, this server reads (and sets aside, if damaged) in its place.
    name: KNOWLEDGE_READ_GROUP,
    matches: (method, path) => method === "GET" && (path === "/api/knowledge-bases" || KNOWLEDGE_READ_PATH.test(path)),
    body: "none",
    fallback: true,
    // Readiness asks Ollama (2 s) and pings Milvus (15 s) here, as the view does.
    timeoutMs: 30_000,
    // The view prepares the vectors after its readiness even when the caller has gone, as the TypeScript route does;
    // every answer on these paths is private there, this server's own 502 and 504 too.
    runsToEnd: true,
    noStore: true,
  },
  {
    // Slice 4b2: Ask (routes/bot-knowledge.ts, POST .../knowledge/ask; be/app/src/clinicle_app/knowledgebase/ask.py).
    // POST on exactly Ask's path. Ask's steps before its body is read run here first (`prelude`: the agent, the right
    // to ask, the switch), so a caller who may not ask is refused whatever they sent; then the body is read with the
    // gates' checks and the app runs the answer's pipeline on this server's session (`bridge`, the host socket's
    // `/v1/kb-ask-*`): this server decides, sends, records and answers every step, and holds the agent's one lock. While
    // the app is not ready, the TypeScript handler answers (the body still unread); once the body is read nothing falls
    // back, since that handler cannot read it again and any model call made is spent. The caller leaving ends the
    // answer, as it does in TypeScript mode; every answer on the path is private, this server's own 502 and 504 too.
    // The caller's answer is always written here (`respond`), never the app's reply.
    name: KNOWLEDGE_ASK_GROUP,
    matches: (method, path) => method === "POST" && knowledgeAskTarget(path) !== null,
    body: "json",
    fallback: true,
    timeoutMs: KNOWLEDGE_ASK_TIMEOUT_MS,
    noStore: true,
    prelude: KNOWLEDGE_ASK_GROUP,
    bridge: true,
    firstQuestionMs: KNOWLEDGE_ASK_BEGIN_MS,
  },
  // The Knowledge Base writes (routes/bot-knowledge.ts; be/app/src/clinicle_app/knowledgebase/write_api.py), served
  // only while the app is the store's writer (knowledgeWriterOf: with knowledge-read, which sets damaged files aside).
  // The switch, an upload and a file's PATCH carry a JSON body; the two DELETEs carry none, and a body sent with one is
  // never read, as the TypeScript route never reads it. No fallback: a TypeScript write let through while the app is
  // down would run after awaits, when a new app may be writing.
  ...([["json", ["enabled", "upload", "edit"]], ["none", ["remove", "damaged"]]] as const).map(([body, ops]): PythonRouteGroup => ({
    name: KNOWLEDGE_WRITE_GROUP,
    matches: (method, path) => (ops as readonly string[]).includes(knowledgeWriteTarget(method, path)?.op ?? ""),
    body,
    fallback: false,
    timeoutMs: KNOWLEDGE_WRITE_TIMEOUT_MS,
    runsToEnd: true,
    noStore: true,
    prelude: KNOWLEDGE_WRITE_GROUP,
  })),
  {
    name: AUTOMATION_READ_GROUP,
    matches: (method, path) => method === "GET" && AUTOMATION_READ_PATHS.has(path),
    body: "none",
    fallback: true,
    timeoutMs: 10_000,
  },
  // Slice 5d: the agent platform's reads (be/app/src/clinicle_app/agentplatform). The app opens agent-platform.db read
  // only and asks the host socket for the rest; this server stays the store's only writer, and no stored credential
  // leaves it. Answers may carry clinic data. Off unless named; rollback is removing the name.
  platformReadGroup(PLATFORM_READ_GROUP, (path) => PLATFORM_READ_PATH.test(path)),
  platformReadGroup(ACCESS_MAP_READ_GROUP, (path) => path === ACCESS_MAP_PATH),
  platformReadGroup(SQLSERVER_READ_GROUP, (path) => path === "/api/sqlserver-connections"),
  {
    // Slice 7d: no route is forwarded. Naming it makes the Python app the only writer of waits.json (waitsOwnerOf).
    name: AUTOMATION_WAITS_GROUP,
    matches: () => false,
    body: "none",
    fallback: false,
    timeoutMs: 30_000,
  },
  {
    // Slice 7e: no route is forwarded. Naming it makes the Python app the only writer of webhooks.json (webhooksOwnerOf).
    name: AUTOMATION_WEBHOOKS_GROUP,
    matches: () => false,
    body: "none",
    fallback: false,
    timeoutMs: 30_000,
  },
  {
    // Slice 7f: no route is forwarded. Naming it makes the Python app the only writer of app-triggers.json (appEventsOwnerOf).
    name: AUTOMATION_APP_EVENTS_GROUP,
    matches: () => false,
    body: "none",
    fallback: false,
    timeoutMs: 30_000,
  },
  // Python features, one line each (be/app/FEATURES.md).
  featureGroup("notes", "/api/features/notes"),
];

export const PLATFORM_READ_GROUPS: ReadonlySet<string> = new Set([PLATFORM_READ_GROUP, ACCESS_MAP_READ_GROUP, SQLSERVER_READ_GROUP]);

export const AUTOMATION_READ_PATHS: ReadonlySet<string> = new Set(["/api/routines", "/api/routines/wake", "/api/webhooks"]);

const RECORDS_PATHS: ReadonlySet<string> = new Set(["/api/decisions", "/api/decisions.csv", "/api/admin-activity", "/api/admin-activity.csv"]);
const USAGE_PATHS: ReadonlySet<string> = new Set(["/api/usage", "/api/usage.csv"]);
/** routes/usage.ts TRACE: one trace by its id, as the raw path holds it. */
const TRACE_PATH = /^\/api\/usage\/traces\/([^/]{1,600})$/;
/** routes/bot-knowledge.ts KNOWLEDGE_ROUTE with no target or a file's id, and nothing after it. */
const KNOWLEDGE_READ_PATH = /^\/api\/bots\/([\w-]{1,128})\/knowledge(?:\/([a-f\d]{64}))?$/;

/** The agent a forwarded Knowledge Base read names, and the file when it reads one; null for the overview (or a path
 * the group does not forward). */
export function knowledgeReadTarget(path: string): { bot: string; file?: string } | null {
  const match = KNOWLEDGE_READ_PATH.exec(path);
  return match ? { bot: match[1]!, ...(match[2] ? { file: match[2] } : {}) } : null;
}

/** routes/bot-knowledge.ts KNOWLEDGE_ROUTE with the `ask` target and nothing after it. */
const KNOWLEDGE_ASK_PATH = /^\/api\/bots\/([\w-]{1,128})\/knowledge\/ask$/;

/** The agent a forwarded Ask names; null for any other path. */
export function knowledgeAskTarget(path: string): { bot: string } | null {
  const match = KNOWLEDGE_ASK_PATH.exec(path);
  return match ? { bot: match[1]! } : null;
}

/** Who writes the Knowledge Base for the life of this process: the Python app only while it serves both its writes and
 * its reads (it sets damaged files aside as it reads them), else this server. Fixed at start, never switched. */
export function knowledgeWriterOf(groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  const names = new Set(groups.map((group) => group.name));
  return names.has(KNOWLEDGE_WRITE_GROUP) && names.has(KNOWLEDGE_READ_GROUP) ? "app" : "here";
}

/** The agent platform's write group (Slice 5e; beside Slice 5d's read groups above), and the requests this server makes
 * itself for the platform's background work (python-app/platform-ticks.ts). Neither is in PYTHON_ROUTE_GROUPS, so
 * OMB_PYTHON_ROUTES cannot turn them on, and the Python app is never the store's writer (platformWriterOf). */
export const PLATFORM_WRITE_GROUP = "platform-write";
export const PLATFORM_TICK_GROUP = "platform-tick";

/** Who writes `agent-platform.db` for the life of this process: the Python app only while it serves both the platform's
 * writes and its reads, else this server. Fixed at start, never switched. */
export function platformWriterOf(groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  const names = new Set(groups.map((group) => group.name));
  return names.has(PLATFORM_WRITE_GROUP) && names.has(PLATFORM_READ_GROUP) ? "app" : "here";
}

const PLATFORM_PREFIX = "/api/agent-platform/";
const PLATFORM_ID = /^[\w-]{1,128}$/u;

/** routes/agent-platform.ts's path parts after its prefix, as it splits them; null off the prefix. */
function platformParts(path: string): string[] | null {
  return path.startsWith(PLATFORM_PREFIX) ? path.slice(PLATFORM_PREFIX.length).split("/") : null;
}

/** The two platform routes that run governed SQL for their caller: an analytics question, and a waiting one resumed. */
export function platformAskTarget(method: string, path: string): { ask: "analytics" } | { ask: "resume"; run: string } | null {
  const parts = platformParts(path);
  if (!parts || method !== "POST") return null;
  if (parts.length === 2 && parts[0] === "analytics" && parts[1] === "ask") return { ask: "analytics" };
  if (parts.length === 4 && parts[0] === "semantic" && parts[1] === "runs" && PLATFORM_ID.test(parts[2]!) && parts[3] === "resume") return { ask: "resume", run: parts[2]! };
  return null;
}

/** A SQL connection's own checks, the driver's fixed statements, and which of them each route makes. */
export type PlatformConnectorOp = "test" | "discover" | "validate";

/** A SQL connection a path names: by its id (the platform's routes) or by the name agents use (Settings → Databases,
 * routes/sqlserver-connections.ts, which lower-cases it). */
export type PlatformConnectorRef = { connector: string } | { connectorSlug: string };

/** routes/sqlserver-connections.ts ONE: a connection by its name, and the verb after it. */
const SQLSERVER_ONE = /^\/api\/sqlserver-connections\/([^/]+)(?:\/(checks|schema|disable|enable))?$/u;

function sqlServerConnection(path: string): { slug: string; verb: string | undefined } | null {
  const match = SQLSERVER_ONE.exec(path);
  if (!match) return null;
  try {
    return { slug: decodeURIComponent(match[1]!).toLowerCase(), verb: match[2] };
  } catch {
    return null;
  }
}

/** The connection a route checks and the checks it makes: test, discover (also a schema snapshot, a semantic
 * revalidation and Settings → Databases' schema) and validate (`check`, and Settings → Databases' `checks`). */
export function platformConnectorTarget(method: string, path: string): PlatformConnectorRef & { ops: readonly PlatformConnectorOp[] } | null {
  if (method !== "POST") return null;
  const named = sqlServerConnection(path);
  if (named) return named.verb === "checks" ? { connectorSlug: named.slug, ops: ["validate"] } : named.verb === "schema" ? { connectorSlug: named.slug, ops: ["discover"] } : null;
  const parts = platformParts(path);
  if (!parts) return null;
  if (parts.length === 4 && parts[0] === "sql" && parts[1] === "connectors" && parts[2]) {
    const op: PlatformConnectorOp | null = parts[3] === "test" ? "test" : parts[3] === "discover" || parts[3] === "snapshots" ? "discover" : parts[3] === "check" ? "validate" : null;
    return op ? { connector: parts[2], ops: [op] } : null;
  }
  if (parts.length === 3 && parts[0] === "semantic" && parts[1] === "revalidate" && PLATFORM_ID.test(parts[2]!)) return { connector: parts[2]!, ops: ["discover"] };
  return null;
}

/** The action an approval names: its webhook may be called for the person who approved it. */
export function platformActionTarget(method: string, path: string): { action: string } | null {
  const parts = platformParts(path);
  return parts && method === "POST" && parts.length === 3 && parts[0] === "actions" && parts[1] && parts[2] === "approve" ? { action: parts[1] } : null;
}

/** A saved connection or task tool whose Vault entry a write keeps, binds or removes. */
export type PlatformSecretOwner = PlatformConnectorRef | { tool: string };

/** The secrets a write keeps: the top-level fields of its body that carry one (a SQL connection's password, a task
 * tool's signing secret) and the schema its body is read with (`form`: the platform's connector, Settings → Databases'
 * connection, a task tool); the saved connection or tool it edits (`owner`, absent for a creation); and the saved
 * connection whose stored password it may replace or remove (by id on the platform's routes, by name in Settings →
 * Databases). Settings → Databases' DELETE holds no field and removes its connection's password. */
export interface PlatformSecretTarget {
  form: "connector" | "database" | "tool";
  fields: readonly string[];
  owner?: PlatformSecretOwner;
  replaces?: PlatformConnectorRef;
}

export function platformSecretTarget(method: string, path: string): PlatformSecretTarget | null {
  const named = sqlServerConnection(path);
  if (named && !named.verb) {
    const ref = { connectorSlug: named.slug };
    return method === "PUT" ? { form: "database", fields: ["password"], owner: ref, replaces: ref } : method === "DELETE" ? { form: "database", fields: [], owner: ref, replaces: ref } : null;
  }
  if (path === "/api/sqlserver-connections") return method === "POST" ? { form: "database", fields: ["password"] } : null;
  const parts = platformParts(path);
  if (parts?.[0] === "sql" && parts[1] === "connectors") {
    if (parts.length === 2 && method === "POST") return { form: "connector", fields: ["password"] };
    if (parts.length === 3 && parts[2] && method === "PUT") return { form: "connector", fields: ["password"], owner: { connector: parts[2] }, replaces: { connector: parts[2] } };
    return null;
  }
  if (parts?.[0] === "tools") {
    if (parts.length === 1 && method === "POST") return { form: "tool", fields: ["signingSecret"] };
    if (parts.length === 2 && parts[1] && method === "PUT") return { form: "tool", fields: ["signingSecret"], owner: { tool: parts[1] } };
  }
  return null;
}

/** Who owns waits.json for the life of this process: the Python app only while its group is on. Fixed at start, never
 * switched. */
export function waitsOwnerOf(groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  return groups.some((group) => group.name === AUTOMATION_WAITS_GROUP) ? "app" : "here";
}

/** Who owns app-triggers.json for the life of this process, likewise. */
export function appEventsOwnerOf(groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  return groups.some((group) => group.name === AUTOMATION_APP_EVENTS_GROUP) ? "app" : "here";
}

/** Who owns webhooks.json for the life of this process, likewise. */
export function webhooksOwnerOf(groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  return groups.some((group) => group.name === AUTOMATION_WEBHOOKS_GROUP) ? "app" : "here";
}

export interface ActiveGroups {
  groups: readonly PythonRouteGroup[];
  /** Names in OMB_PYTHON_ROUTES that no group has: reported once at start, never forwarded. */
  unknown: readonly string[];
  /** Names in OMB_PYTHON_ROUTES turned on only beside another that is not named, with the one each needs: reported
   * once at start, never forwarded. Absent when there are none. */
  refused?: readonly { name: string; needs: string }[];
}

/** A group served only beside another: the Knowledge Base's writes need its reads, which set damaged files aside under
 * the writer's lock, so that this server's own reads never rename a file the app writes. */
const NEEDS: ReadonlyMap<string, string> = new Map([[KNOWLEDGE_WRITE_GROUP, KNOWLEDGE_READ_GROUP]]);

export function activeGroups(requested: readonly string[], all: readonly PythonRouteGroup[] = PYTHON_ROUTE_GROUPS): ActiveGroups {
  const names = new Set(requested);
  const known = new Set(all.map((group) => group.name));
  const refused = [...names].flatMap((name) => {
    const needs = NEEDS.get(name);
    return needs !== undefined && known.has(name) && !names.has(needs) ? [{ name, needs }] : [];
  });
  for (const { name } of refused) names.delete(name);
  return {
    groups: all.filter((group) => group.always || names.has(group.name)),
    unknown: [...names].filter((name) => !known.has(name)),
    ...(refused.length ? { refused } : {}),
  };
}
