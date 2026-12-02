// Forwards the route groups the Python app owns (groups.ts) to it, after this server's auth and gates have run.
// index.ts places this handler behind the gate and the move guards, ahead of every TypeScript route, so a forwarded
// route answers exactly as its TypeScript twin would be asked to. JSON replies go back through ctx.json, so the
// member-narrowing and audit hooks a request carries (onJsonBody) apply to the Python app's answers too. A group with a
// prelude has its TypeScript handler's own checks run before its body is read (groups.ts `prelude`); a bridged group's
// caller is answered by this server alone, never with the app's reply (groups.ts `bridge`).
import { randomUUID } from "node:crypto";
import { request as httpRequest, validateHeaderName, validateHeaderValue, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";

import { holdsHeldStart } from "../../shared/redact.ts";
import { parsedBodyOf } from "../harness/http.ts";
import { PASS, type RouteContext, type RouteHandler } from "../routes/table.ts";
import { KNOWLEDGE_WRITE_GROUP, PLATFORM_WRITE_GROUP, type PythonRouteGroup } from "./groups.ts";
import type { InflightRequest, InflightRequests } from "./host.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PRINCIPAL_HEADER, principalAuth } from "./principal.ts";
import { heldBody, heldInRequest, maskedReply } from "./held-body.ts";
import { appAgent, resetOnReuse, type PythonSidecar } from "./sidecar.ts";

export const PYTHON_APP_UNAVAILABLE = "The Python app is not running.";
export const PYTHON_APP_TIMEOUT = "The Python app did not answer in time.";
export const PYTHON_APP_BAD_REPLY = "The Python app sent a reply the server could not read.";
/** A `refusesHeld` group's answer to a request holding a held secret (groups.ts), which is never sent to the app. */
export const FEATURE_HOLDS_SECRET = "This holds a saved password or key, which stays in this server. Send it without that value.";
const JSON_REPLY_MAX = 32 * 1024 * 1024;
/** Kept on a JSON reply re-sent through ctx.json (which sets content-type itself). */
const JSON_REPLY_HEADERS = ["cache-control", "content-disposition"] as const;
/** Kept on any other reply, which is piped through unchanged. */
const RAW_REPLY_HEADERS = ["content-type", "content-length", "content-disposition", "cache-control", "etag", "last-modified"] as const;
const JSON_TYPE = /^application\/json\b/i;
/** A group that may hand a request back (groups.ts `defers`) does so with this reply header, set to "1". */
export const PYTHON_APP_DEFER_HEADER = "x-clinicle-defer";
/** The only reply piped through as it is: a CSV download, from a group whose routes send one (groups.ts `csv`). */
const CSV_TYPE = /^text\/csv\s*(?:;|$)/i;
/** A final status ctx.json and writeHead can send: the app's own answers are 200 to 599 (404, 409, 413, 503 among them). */
const finalStatus = (status: number | undefined): status is number => Number.isInteger(status) && status! >= 200 && status! <= 599;
/** Methods whose request changes nothing, which may be sent again after a connection reset before any reply. */
const IDEMPOTENT: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** Visible ASCII, spaces and tabs. Node 24's writeHead re-encodes a content-disposition sent beside a content-length as
 * latin1 and then refuses obs-text in it (nodejs/node#46528), which validateHeaderValue alone does not: by then it has
 * set the status line and the length, so obs-text is refused here, in every header, before a response is touched. */
const SENDABLE_VALUE = /^[\t\x20-\x7e]*$/;

/** The app's headers of these names, or null when writeHead or setHeader could refuse any of them. */
function sendableHeaders(headers: IncomingHttpHeaders, names: readonly string[]): Record<string, string | string[]> | null {
  const out: Record<string, string | string[]> = {};
  try {
    for (const name of names) {
      const value = headers[name];
      if (value === undefined) continue;
      validateHeaderName(name);
      for (const item of Array.isArray(value) ? value : [value]) {
        validateHeaderValue(name, item);
        if (!SENDABLE_VALUE.test(item)) return null;
      }
      out[name] = value;
    }
  } catch {
    return null;
  }
  return out;
}

/** What a group's `context` names: facts of this server a request needs, put in its signed principal. */
export type GroupContexts = Readonly<Record<string, (auth: RequestAuth) => Record<string, unknown>>>;
/** What a group's `prepare` names: a step this server finishes before it forwards (the usage ledger's flush). */
export type GroupPreparations = Readonly<Record<string, () => Promise<void>>>;
/** What a group's `prelude` names: the TypeScript handler's steps before it reads the body, answering the request
 * itself when it refuses. True when the request may go on; a throw is the handler's own, answered as it would be. */
export type GroupPreludes = Readonly<Record<string, (ctx: RouteContext) => Promise<boolean>>>;
/** By bridged group's name, for a request by its id: `unanswered`, what this server answers when the app ends it (its
 * reply) without this server's own answer, null while this server is answering it itself; `answersItself`, whether it is,
 * so the app's connection failing ends nothing. */
export type GroupBridges = Readonly<Record<string, {
  unanswered(rid: string): { status: number; body: unknown } | null;
  answersItself(rid: string): boolean;
}>>;

export interface ForwardDeps {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "sign">;
  groups: readonly PythonRouteGroup[];
  /** Requests being answered, so the host socket (host.ts) can tell whose question the app is asking. */
  inflight?: InflightRequests;
  contexts?: GroupContexts;
  prepare?: GroupPreparations;
  preludes?: GroupPreludes;
  bridges?: GroupBridges;
  /** Who writes the Knowledge Base: its write group is forwarded only to its writer. */
  knowledgeWriter?: "here" | "app";
  /** Who writes the agent platform's store: its write group is forwarded only to its writer. */
  platformWriter?: "here" | "app";
  /** Re-reads the clinic audience stamp: after each answered non-GET of a group marked `restamp`. */
  restamp?: () => void;
}

/** What the app is told when it asks for a lazy body (host.ts `/v1/body`): the body, its secrets held back
 * (held-body.ts), or the refusal readBody threw, as the TypeScript handler would answer it. */
export type LazyBodyAnswer = { body: unknown } | { refused: { status: number; error: string } };

export function createPythonForwardRoutes(deps: ForwardDeps): RouteHandler {
  const forward = forwardRoute(deps);
  return async (route) => {
    const group = deps.groups.find((candidate) => candidate.matches(route.method, route.path));
    if (!group?.restamp || route.method === "GET") return await forward(route, group);
    // As restampAfter: whatever the answer, even a throw; a request handed back to the TypeScript handler is its to do.
    let passed = false;
    try {
      const outcome = await forward(route, group);
      passed = outcome === PASS;
      return outcome;
    } finally {
      if (!passed) deps.restamp?.();
    }
  };
}

function forwardRoute({ sidecar, inflight, contexts, prepare, preludes, bridges, knowledgeWriter = "here", platformWriter = "here" }: ForwardDeps) {
  return async (route: RouteContext, group: PythonRouteGroup | undefined): Promise<typeof PASS | void> => {
    const { req, res, url, path, method, auth, json, readBody } = route;
    if (!group) return PASS;
    /** This server's own answer on the group's path: private where the group's TypeScript handler answers privately. */
    const own = (status: number, error: string) => {
      if (group.noStore && !res.headersSent) res.setHeader("cache-control", "private, no-store");
      return json(res, status, { error });
    };
    if (sidecar.status() !== "ready") return group.fallback ? PASS : own(503, PYTHON_APP_UNAVAILABLE);
    // A Knowledge Base or agent platform write goes only to an app that is the store's writer.
    if (group.name === KNOWLEDGE_WRITE_GROUP && knowledgeWriter !== "app") return own(503, PYTHON_APP_UNAVAILABLE);
    if (group.name === PLATFORM_WRITE_GROUP && platformWriter !== "app") return own(503, PYTHON_APP_UNAVAILABLE);
    if (group.prelude) {
      // Before anything is read: a caller the handler refuses is refused here, as it would refuse them.
      const prelude = preludes?.[group.prelude];
      if (!prelude) return group.fallback ? PASS : own(503, PYTHON_APP_UNAVAILABLE);
      if (!(await prelude(route))) return;
      // The app may have stopped meanwhile; the body is still unread, so the handler can still answer.
      if (sidecar.status() !== "ready") return group.fallback ? PASS : own(503, PYTHON_APP_UNAVAILABLE);
    }

    let parsed: unknown;
    let body: Buffer | null = null;
    if (group.body === "json" && method !== "GET" && method !== "HEAD") {
      try {
        // readBody runs the checks the gates attached to this request (onParsedBody), as for a TypeScript route.
        parsed = parsedBodyOf(req) ?? await readBody(req, group.bodyLimit);
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
        return own(status, error instanceof Error ? error.message : "invalid body");
      }
      try {
        body = Buffer.from(JSON.stringify(parsed), "utf8");
      } catch {
        // Read, but nested too deeply to be written again (a RangeError): nothing is sent.
        return own(400, "invalid body");
      }
    }
    // Once the body is read the TypeScript handler can no longer read it, so only a bodiless request falls back (a lazy
    // body only until the app asked for it).
    let lazyRead = false;
    const mayFallBack = () => group.fallback && body === null && !lazyRead;

    const rid = randomUUID();
    let principal: string;
    try {
      // A scrubber that fails is this server's error (the catch below): nothing is sent.
      if (group.refusesHeld && heldInRequest(path + url.search, parsed)) return own(400, FEATURE_HOLDS_SECRET);
      const step = group.prepare ? prepare?.[group.prepare] : undefined;
      if (group.prepare && !step) throw new Error(`no preparation ${group.prepare}`);
      await step?.();
      const provide = group.context ? contexts?.[group.context] : undefined;
      if (group.context && !provide) throw new Error(`no context ${group.context}`);
      const ctx = provide?.(auth);
      principal = sidecar.sign({ rid, iat: Date.now(), method, path, auth: principalAuth(auth), ...(ctx ? { ctx } : {}) });
    } catch {
      return mayFallBack() ? PASS : own(503, PYTHON_APP_UNAVAILABLE);
    }
    const headers: Record<string, string | number> = { host: "python-app", [PRINCIPAL_HEADER]: principal, "x-request-id": rid };
    // Not for a group that refuses held values: its check reads the path, query and body, not the headers.
    if (typeof req.headers.accept === "string" && !group.refusesHeld) headers.accept = req.headers.accept;
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": body.length });

    return await new Promise<typeof PASS | void>((resolve) => {
      let settled = false;
      // A bridged group's request: its end (the reply, this server's own failure, the caller gone) aborts `ended`.
      const ended = group.bridge ? new AbortController() : null;
      // The whole request's deadline, beside the socket's idle timeout (which a reply trickling in never reaches): the
      // app's answer is whole within the group's timeoutMs, or this server answers 504 (a request that runs to its end
      // ends there too). A piped reply's time spent waiting on a slow caller is the caller's: the clock stops while the
      // caller's side is full, as nothing limits how long a TypeScript download takes to reach its caller.
      let deadline: NodeJS.Timeout | null = null;
      let remaining = group.timeoutMs;
      let armedAt = 0;
      // A Knowledge Base write the app said it commits (host.ts `committing`) gets one timeout more to answer, and a
      // whole one from every later commit.
      let extended = false;
      const extend = () => {
        if (!entry.committing) return false;
        const left = extended ? (entry.committedAt ?? -Infinity) + group.timeoutMs - performance.now() : group.timeoutMs;
        if (left <= 0) return false;
        extended = true;
        remaining = left;
        return true;
      };
      const stopClock = () => {
        if (!deadline) return;
        clearTimeout(deadline);
        deadline = null;
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
      };
      const startClock = () => {
        if (settled || deadline) return;
        armedAt = Date.now();
        deadline = setTimeout(() => {
          deadline = null;
          if (settled) return;
          if (extend()) return startClock();
          timedOut = true;
          fail(504, PYTHON_APP_TIMEOUT);
          upstream.destroy();
        }, remaining);
        deadline.unref();
      };
      // Every way a request ends comes here, so its entry in flight (which holds its auth) never outlives it.
      const done = (value?: typeof PASS) => {
        if (settled) return;
        settled = true;
        stopClock();
        if (firstQuestion) clearTimeout(firstQuestion);
        inflight?.delete(rid);
        ended?.abort();
        // What the host socket kept for it (a Vault entry no row holds) is let go now; never the caller's answer's concern.
        try { entry.onEnd?.(); } catch (error) { console.warn(`python-app: a request's end failed (${error instanceof Error ? error.message : String(error)})`); }
        resolve(value);
      };
      /** This server's own answer while the app still holds the request: a bridged group's only answer (the bridge's). */
      const respond = (status: number, answer: unknown) => {
        if (settled || res.headersSent) return false;
        if (group.noStore) res.setHeader("cache-control", "private, no-store");
        json(res, status, answer);
        done();
        upstream.destroy();
        return true;
      };
      const entry: InflightRequest = { auth, path, method, group: group.name, ...(ended ? { body: parsed, signal: ended.signal, respond } : {}) };
      if (group.body === "lazy" && method !== "GET" && method !== "HEAD") {
        // Read where the app's handler reads it, once: readBody still runs the gates' body checks (onParsedBody).
        entry.readBody = async (): Promise<LazyBodyAnswer> => {
          lazyRead = true;
          try {
            const read: unknown = parsedBodyOf(req) ?? await readBody(req, group.bodyLimit);
            const { shown, held } = heldBody(read, group.held?.(method, path) ?? []);
            entry.held = held;
            entry.shown = shown;
            return { body: shown };
          } catch (error) {
            const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
            return { refused: { status, error: error instanceof Error ? error.message : "invalid body" } };
          }
        };
      }
      inflight?.set(rid, entry);
      /** Ends the request: with this server's own answer, or by closing the connection once the app's reply began. */
      const fail = (status: number, error: string) => {
        if (settled) return;
        if (res.headersSent) res.destroy();
        else own(status, error);
        done();
      };
      let timedOut = false;
      let piping = false;
      let left = false;
      let replied = false;
      /** A bridged request the app replied to while this server answers it itself. */
      let awaitingOwnAnswer = false;
      let firstQuestion: NodeJS.Timeout | null = null;
      let upstream!: ClientRequest;
      // The caller left: stop asking the Python app on their behalf, unless the group's request runs to its end as its
      // TypeScript handler's would (the answer is then dropped). A reply already being piped to them stops either way.
      res.once("close", () => {
        if (res.writableFinished) return;
        left = true;
        if (!group.runsToEnd || piping) upstream.destroy();
        if (awaitingOwnAnswer) done();
      });
      /** Sends the request on the app's own agent (sidecar.ts appAgent, whose idle connections close before the app's). */
      const send = (again: boolean) => {
        const asked = httpRequest({ agent: appAgent, socketPath: sidecar.socketPath(), path: path + url.search, method, headers, timeout: group.timeoutMs });
        upstream = asked;
        // The socket idle as long as the whole request may take: the deadline above decides a committing write's end.
        // Out of flight before the connection goes: the 'error' that ends the request comes later, and a commit granted
        // meanwhile would land a write answered 504.
        asked.on("timeout", () => { if (entry.committing) return; timedOut = true; inflight?.delete(rid); asked.destroy(); });
        asked.on("error", (error: NodeJS.ErrnoException) => {
          if (settled || asked !== upstream || awaitingOwnAnswer) return;
          if (group.bridge && answeringItself()) {
            awaitingOwnAnswer = true;
            if (left) done();
            return;
          }
          // Written on a kept-alive connection the app was closing, before any byte of a reply: a request that changes
          // nothing goes once more on a new one. One with a body, or one the app had read (it asked about it, as an
          // app that died mid-request had), never does.
          const unread = !entry.asked && body === null && IDEMPOTENT.has(method);
          if (!again && !replied && !timedOut && !left && unread && resetOnReuse(asked, error)) return send(true);
          if (res.headersSent) { res.destroy(); return done(); }
          if (timedOut) return fail(504, PYTHON_APP_TIMEOUT);
          const unreachable = error.code === "ECONNREFUSED" || error.code === "ENOENT";
          if (unreachable && mayFallBack()) return done(PASS);
          fail(unreachable ? 503 : 502, unreachable ? PYTHON_APP_UNAVAILABLE : PYTHON_APP_BAD_REPLY);
        });
        // An interim (1xx) reply or a protocol switch is nothing the app sends: either would leave the request open.
        asked.on("information", () => { fail(502, PYTHON_APP_BAD_REPLY); asked.destroy(); });
        asked.on("upgrade", (_reply, socket) => { socket.destroy(); fail(502, PYTHON_APP_BAD_REPLY); });
        asked.on("response", (reply: IncomingMessage) => {
          replied = true;
          if (group.bridge) return appEnded(reply);
          try {
            answer(reply);
          } catch {
            // Once writeHead has run, even one that threw, the response may hold the app's status or length: it is
            // never written on again, so the caller's connection cannot be left mis-framed.
            if (piping) {
              res.destroy();
              done();
            } else {
              fail(502, PYTHON_APP_BAD_REPLY);
            }
            reply.destroy();
          }
        });
        asked.end(body ?? undefined);
      };
      const answer = (reply: IncomingMessage) => {
        // The app handed a read back before anything was written here: this server's own handler answers it. Only for
        // a bodiless request of a group that says so; any other reply with the header is read as it is.
        if (group.defers && body === null && IDEMPOTENT.has(method) && reply.headers[PYTHON_APP_DEFER_HEADER] === "1" && !res.headersSent) {
          done(PASS);
          reply.resume();
          reply.on("error", () => {});
          return;
        }
        reply.on("error", () => fail(502, PYTHON_APP_BAD_REPLY));
        // A reply that stopped short of its end (the app went away, or this server cut it off) settles here: after its
        // end the request is already settled.
        reply.on("close", () => fail(502, PYTHON_APP_BAD_REPLY));
        const status = reply.statusCode;
        const type = String(reply.headers["content-type"] ?? "");
        const isJson = JSON_TYPE.test(type);
        // Only a final status, and only JSON or (from a group that sends one) a CSV download, which is a 200: anything
        // else, such as an HTML page, would be served on this server's origin, and a 204 or 304 would keep the app's length.
        if (!finalStatus(status) || !(isJson || (group.csv && status === 200 && CSV_TYPE.test(type)))) {
          fail(502, PYTHON_APP_BAD_REPLY);
          reply.destroy();
          return;
        }
        if (isJson) {
          const chunks: Buffer[] = [];
          let size = 0;
          reply.on("data", (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size <= JSON_REPLY_MAX) { chunks.push(chunk); return; }
            // Too large to send on: answered now, and the rest is not read.
            chunks.length = 0;
            fail(502, PYTHON_APP_BAD_REPLY);
            reply.destroy();
          });
          reply.on("end", () => {
            if (settled) return;
            try {
              const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              // The app reads the store as written and holds no value: a reply of a read it may hand back that holds a
              // lasting held value's first part (a text cut there, held since) is answered by this server's own handler,
              // whose views mask it (DECISIONS 108). Looked at once the reply is read, so a value held meanwhile counts.
              if (group.defers && body === null && IDEMPOTENT.has(method) && !res.headersSent && holdsHeldStart(parsed)) { done(PASS); return; }
              const kept = sendableHeaders(reply.headers, JSON_REPLY_HEADERS);
              if (!kept) throw new Error("a header the server cannot send");
              for (const [name, value] of Object.entries(kept)) res.setHeader(name, value);
              if (group.noStore) res.setHeader("cache-control", "private, no-store");
              // A value held since the app stored it is masked: only requests are refused (`refusesHeld`).
              json(res, status, group.refusesHeld ? maskedReply(parsed) : parsed);
              done();
            } catch {
              // Unreadable, or too deep for the hooks or JSON.stringify to send on: none of the app's headers stay.
              if (!res.headersSent) for (const name of JSON_REPLY_HEADERS) res.removeHeader(name);
              fail(502, PYTHON_APP_BAD_REPLY);
            }
          });
          return;
        }
        piping = true;
        // The caller left a request that runs to its end: there is nobody to pipe this reply to.
        if (left) { reply.destroy(); return; }
        const out = sendableHeaders(reply.headers, RAW_REPLY_HEADERS);
        if (!out) {
          fail(502, PYTHON_APP_BAD_REPLY);
          reply.destroy();
          return;
        }
        out["x-content-type-options"] = "nosniff";
        if (group.noStore) out["cache-control"] = "private, no-store";
        res.writeHead(status, out);
        reply.pipe(res);
        // The clock stops while the caller is slow to take what the app already sent, and goes on once they took it.
        reply.on("data", () => { if (res.writableNeedDrain) stopClock(); });
        res.on("drain", startClock);
        reply.on("end", () => done());
      };
      /** Whether this server is answering a bridged request itself; false when it cannot tell. */
      const answeringItself = () => {
        try {
          return bridges?.[group.name]?.answersItself(rid) === true;
        } catch {
          return false;
        }
      };
      /** A bridged group's reply from the app: never sent on, since this server writes the caller's answer itself
       * (`respond`). One that comes before that answer is answered as the bridge says, unless this server is answering
       * the request itself meanwhile. */
      const appEnded = (reply: IncomingMessage) => {
        reply.on("error", () => {});
        reply.resume();
        if (settled) return;
        let fallback: { status: number; body: unknown } | null;
        try {
          const bridged = bridges?.[group.name];
          fallback = bridged ? bridged.unanswered(rid) : { status: 502, body: { error: PYTHON_APP_BAD_REPLY } };
        } catch {
          fallback = { status: 502, body: { error: PYTHON_APP_BAD_REPLY } };
        }
        if (fallback) respond(fallback.status, fallback.body);
        else if (left) done();
        else awaitingOwnAnswer = true;
      };
      startClock();
      send(false);
      if (group.bridge && group.firstQuestionMs !== undefined) {
        // An app that never asks its first question (Ask's begin) is not waited on for the whole answer's time.
        firstQuestion = setTimeout(() => {
          if (settled || entry.asked) return;
          timedOut = true;
          fail(504, PYTHON_APP_TIMEOUT);
          upstream.destroy();
        }, group.firstQuestionMs);
        firstQuestion.unref();
      }
    });
  };
}
