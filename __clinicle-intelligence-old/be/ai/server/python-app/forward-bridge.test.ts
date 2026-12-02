// forward.ts's hooks for Slice 4b2's Ask: a group's prelude, run before the body is read, and a bridged group's request
// in flight, which holds the body this server read, a signal aborted when the request ends, and `respond`, this
// server's own answer to it, the only one its caller is given.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBotKnowledge } from "../routes/bot-knowledge.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import { createPythonForwardRoutes, PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE, type GroupBridges, type GroupPreludes } from "./forward.ts";
import type { PythonRouteGroup } from "./groups.ts";
import type { InflightRequest } from "./host.ts";
import { signPrincipal } from "./principal.ts";

const KEY = Buffer.alloc(32, 7);
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const GUEST = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "s-guest", email: "guest@clinic.test" } } as unknown as RequestAuth;
const NO_STORE = "private, no-store";
const ASK_REFUSED = { error: "You cannot ask this agent’s Knowledge Base." };
const GENERIC = { error: "The model could not answer right now. Try again or check the agent’s model settings." };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Upstream = (req: IncomingMessage, res: ServerResponse, body: string, entry: InflightRequest | undefined) => void;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server: Server, target: string | number) => new Promise<void>((resolve) => server.listen(target, () => resolve()));

/** An Ask group as step b2b will define it, on test paths. */
const ASK_GROUP: PythonRouteGroup = {
  name: "ask", matches: (method, path) => method === "POST" && /^\/api\/bots\/[\w-]+\/knowledge\/ask$/.test(path), body: "json", fallback: true,
  timeoutMs: 2_000, noStore: true, prelude: "knowledge-ask", bridge: true,
};
const PLAIN_GROUP: PythonRouteGroup = { name: "plain", matches: (_method, path) => path === "/api/py/plain", body: "json", fallback: true, timeoutMs: 2_000 };

async function setup(options: { upstream?: Upstream; status?: () => "ready" | "starting"; preludes?: GroupPreludes; groups?: PythonRouteGroup[]; bridges?: GroupBridges } = {}) {
  const dir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "omb-fwd-ask-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "app.sock");
  const forwarded: Array<{ body: string; entry: InflightRequest | undefined; aborted: boolean | undefined; closed: Promise<void> }> = [];
  const inflight = new Map<string, InflightRequest>();
  if (options.upstream) {
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry = inflight.get(String(req.headers["x-request-id"]));
        const body = Buffer.concat(chunks).toString("utf8");
        forwarded.push({ body, entry, aborted: entry?.signal?.aborted, closed: new Promise((resolve) => res.on("close", () => resolve())) });
        options.upstream!(req, res, body, entry);
      });
    });
    await listen(upstream, socketPath);
    cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  }
  // A Knowledge Base with one agent: the owner may ask it, a guest may not.
  const dataDir = mkdtempSync(join(tmpdir(), "omb-fwd-ask-kb-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice." });
  const kb = createBotKnowledge({ knowledge, exists: (id) => id === "b1", levelOf: (auth) => (auth === GUEST ? "none" : "edit"), sharedWorkspace: true, writer: () => null });
  const preludes = options.preludes ?? { "knowledge-ask": (ctx: RouteContext) => kb.askPrelude(ctx) };
  /** The request ids the bridge was asked about, when the app replied before this server answered. */
  const unanswered: string[] = [];
  const bridges = options.bridges ?? { ask: { unanswered: (rid: string) => { unanswered.push(rid); return { status: 503, body: GENERIC }; }, answersItself: () => false } };
  const route = createPythonForwardRoutes({
    sidecar: { status: options.status ?? (() => "ready"), socketPath: () => socketPath, sign: (claims) => signPrincipal(KEY, claims) },
    groups: options.groups ?? [ASK_GROUP, PLAIN_GROUP], inflight, preludes, bridges,
  });
  const front = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = req.headers["x-test-auth"] === "guest" ? GUEST : OWNER;
    try {
      const out = await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      // What the TypeScript handler would find: the body still there to read.
      if (out === PASS && !res.headersSent) json(res, 299, { passed: true, body: await readBody(req) });
    } catch (error) {
      if (!res.headersSent) json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  await listen(front, 0);
  cleanups.push(() => new Promise<void>((resolve) => { front.closeAllConnections(); front.close(() => resolve()); }));
  const port = (front.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: IncomingMessage["headers"]; body: unknown }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
      });
      req.on("error", reject);
      req.end(body);
    });
  /** A request whose caller leaves once the app has it. */
  const leave = (path: string, body: string) => new Promise<void>((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path, headers: { "content-type": "application/json" } });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.end(body);
    const check = setInterval(() => { if (forwarded.length) { clearInterval(check); req.destroy(); } }, 5);
  });
  return { call, leave, forwarded, inflight, knowledge, unanswered };
}

const replyJson = (status: number, body: unknown): Upstream => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
/** The app of a bridged group: this server answers through the request's `respond` (as the bridge does at finish), then
 * the app ends its own reply, which is never sent on. */
const answering = (status: number, body: unknown): Upstream => (_req, res, _body, entry) => {
  entry?.respond?.(status, body);
  res.writeHead(500, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "This question's answer was given by the server." }));
};
const ASK = "/api/bots/b1/knowledge/ask";
const QUESTION = JSON.stringify({ question: "How many days of notice?" });

describe.runIf(process.platform !== "win32")("a group's prelude", () => {
  it("runs before the body is read: a caller who may not ask is refused whatever they sent", async () => {
    const { call, forwarded, knowledge } = await setup({ upstream: answering(200, { answered: true }) });
    for (const body of ["{not json", QUESTION, "x".repeat(1_000_001)]) {
      const refused = await call("POST", ASK, body, { "x-test-auth": "guest" });
      expect([refused.status, refused.body, refused.headers["cache-control"]], body.slice(0, 10)).toEqual([403, ASK_REFUSED, NO_STORE]);
    }
    const missing = await call("POST", "/api/bots/b-gone/knowledge/ask", "{not json");
    expect([missing.status, missing.body, missing.headers["cache-control"]]).toEqual([404, { error: "No such agent." }, NO_STORE]);
    knowledge.setEnabled("b1", false);
    const off = await call("POST", ASK, "{not json");
    expect([off.status, (off.body as { code?: string }).code]).toEqual([409, "knowledge_off"]);
    knowledge.setEnabled("b1", true);
    expect(forwarded).toEqual([]);
    // Someone who may ask has the body read (and refused as the server refuses it), then forwarded.
    const bad = await call("POST", ASK, "{not json");
    expect([bad.status, bad.body, bad.headers["cache-control"]]).toEqual([400, { error: "invalid JSON body" }, NO_STORE]);
    expect((await call("POST", ASK, QUESTION)).body).toEqual({ answered: true });
    expect(forwarded.map(({ body }) => body)).toEqual([QUESTION]);
  });

  it("is followed by a check that the app still runs, which leaves the body to the TypeScript handler", async () => {
    let ready = true;
    const order: string[] = [];
    const preludes: GroupPreludes = { "knowledge-ask": async () => { order.push("prelude"); ready = false; return true; } };
    const { call, forwarded } = await setup({ upstream: replyJson(200, {}), status: () => (ready ? "ready" : "starting"), preludes });
    expect(await call("POST", ASK, QUESTION)).toMatchObject({ status: 299, body: { passed: true, body: { question: "How many days of notice?" } } });
    expect(order).toEqual(["prelude"]);
    expect(forwarded).toEqual([]);
    // A group that does not fall back answers that it is unavailable.
    ready = true;
    const strict = await setup({ upstream: replyJson(200, {}), status: () => (ready ? "ready" : "starting"), preludes, groups: [{ ...ASK_GROUP, fallback: false }] });
    const unavailable = await strict.call("POST", ASK, QUESTION);
    expect([unavailable.status, unavailable.body, unavailable.headers["cache-control"]]).toEqual([503, { error: PYTHON_APP_UNAVAILABLE }, NO_STORE]);
  });

  it("not given falls back to the TypeScript handler, or answers unavailable; and its throw is the handler's own", async () => {
    const none = await setup({ upstream: replyJson(200, {}), preludes: {} });
    expect(await none.call("POST", ASK, QUESTION)).toMatchObject({ status: 299, body: { passed: true } });
    const strict = await setup({ upstream: replyJson(200, {}), preludes: {}, groups: [{ ...ASK_GROUP, fallback: false }] });
    expect(await strict.call("POST", ASK, QUESTION)).toMatchObject({ status: 503, body: { error: PYTHON_APP_UNAVAILABLE } });
    const throwing = await setup({ upstream: replyJson(200, {}), preludes: { "knowledge-ask": async () => { throw new Error("levels unreadable"); } } });
    expect(await throwing.call("POST", ASK, QUESTION)).toMatchObject({ status: 500, body: { error: "levels unreadable" } });
    expect([none.forwarded, strict.forwarded, throwing.forwarded]).toEqual([[], [], []]);
  });
});

describe.runIf(process.platform !== "win32")("a bridged group's request in flight", () => {
  it("holds the body this server read and a signal the request's end aborts; other groups' hold neither", async () => {
    const { call, forwarded, inflight } = await setup({
      upstream: (req, res, body, entry) => (entry?.group === "ask" ? answering(200, { ok: true }) : replyJson(200, { ok: true }))(req, res, body, entry),
    });
    expect((await call("POST", ASK, QUESTION)).body).toEqual({ ok: true });
    const [asked] = forwarded;
    expect(asked!.entry).toEqual({ auth: OWNER, path: ASK, method: "POST", group: "ask", body: { question: "How many days of notice?" }, signal: expect.any(AbortSignal), respond: expect.any(Function) });
    expect(asked!.aborted, "open while the app answers").toBe(false);
    expect(asked!.entry!.signal!.aborted, "aborted once answered").toBe(true);
    expect(asked!.entry!.respond!(500, {}), "nothing to answer once answered").toBe(false);
    expect(inflight.size).toBe(0);
    expect((await call("POST", "/api/py/plain", "{\"n\":1}")).body).toEqual({ ok: true });
    expect(forwarded[1]!.entry).toEqual({ auth: OWNER, path: "/api/py/plain", method: "POST", group: "plain" });
  });

  it("can be answered by this server once, privately, which ends it and stops asking the app", async () => {
    let entry: InflightRequest | undefined;
    const { call, forwarded, inflight } = await setup({ upstream: (req) => { entry = inflight.get(String(req.headers["x-request-id"])); } });
    const answer = call("POST", ASK, QUESTION);
    await vi.waitFor(() => expect(entry).toBeDefined());
    expect(entry!.respond!(504, { error: "The model took too long to check the sources. Try one question or select fewer files." })).toBe(true);
    const answered = await answer;
    expect([answered.status, answered.body, answered.headers["cache-control"]]).toEqual([504, { error: "The model took too long to check the sources. Try one question or select fewer files." }, NO_STORE]);
    expect(entry!.signal!.aborted).toBe(true);
    expect(entry!.respond!(500, {})).toBe(false);
    expect(inflight.size).toBe(0);
    await forwarded[0]!.closed;
  });

  it("ends when the caller leaves, and when the app goes away mid-answer", async () => {
    const left = await setup({ upstream: () => { /* never answers */ } });
    await left.leave(ASK, QUESTION);
    await vi.waitFor(() => expect(left.forwarded[0]?.entry?.signal?.aborted).toBe(true));
    await left.forwarded[0]!.closed;
    expect(left.inflight.size).toBe(0);
    const dying = await setup({ upstream: (_req, res) => { setTimeout(() => res.socket?.destroy(), 20); } });
    const failed = await dying.call("POST", ASK, QUESTION);
    expect([failed.status, failed.body, failed.headers["cache-control"]]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }, NO_STORE]);
    expect(dying.forwarded[0]!.entry!.signal!.aborted).toBe(true);
  });
});

describe.runIf(process.platform !== "win32")("a bridged group's caller", () => {
  it("is never given the app's reply: one before this server's answer is answered as the bridge says, privately (review)", async () => {
    const replies: Upstream[] = [
      replyJson(200, { parts: [{ question: "forged", source: null }], status: "none" }),
      replyJson(403, { error: "host: begin takes nothing" }),
      (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<script>alert(1)</script>"); },
      (_req, res) => { res.writeHead(200, { "content-type": "application/json", "set-cookie": "a=b" }); res.end("{not json"); },
    ];
    for (const upstream of replies) {
      const { call, forwarded, unanswered, inflight } = await setup({ upstream });
      const answered = await call("POST", ASK, QUESTION);
      expect([answered.status, answered.body, answered.headers["cache-control"], answered.headers["set-cookie"]]).toEqual([503, GENERIC, NO_STORE, undefined]);
      expect(unanswered).toHaveLength(1);
      expect(unanswered[0]).toMatch(/^[\da-f]{8}-[\da-f-]{27}$/u);
      expect(inflight.size).toBe(0);
      expect(forwarded[0]!.entry!.signal!.aborted).toBe(true);
    }
    // Without the bridge's word, the app's reply is still not sent on.
    const bare = await setup({ upstream: replyJson(200, { forged: true }), bridges: {} });
    const answered = await bare.call("POST", ASK, QUESTION);
    expect([answered.status, answered.body, answered.headers["cache-control"]]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }, NO_STORE]);
    const throwing = await setup({ upstream: replyJson(200, { forged: true }), bridges: { ask: { unanswered: () => { throw new Error("no bridge"); }, answersItself: () => { throw new Error("no bridge"); } } } });
    expect((await throwing.call("POST", ASK, QUESTION)).body).toEqual({ error: PYTHON_APP_BAD_REPLY });
    // Another group's JSON reply is sent on as before.
    const plain = await setup({ upstream: replyJson(200, { forged: true }) });
    expect((await plain.call("POST", "/api/py/plain", "{\"n\":1}")).body).toEqual({ forged: true });
    expect(plain.unanswered).toEqual([]);
  });

  it("waits for this server's own answer when it answers the request itself, unless the caller leaves", async () => {
    let entry: InflightRequest | undefined;
    const waiting = await setup({ upstream: (_req, res, _body, given) => { entry = given; replyJson(500, { error: "answered there" })(_req, res, _body, given); }, bridges: { ask: { unanswered: () => null, answersItself: () => true } } });
    const answer = waiting.call("POST", ASK, QUESTION);
    await vi.waitFor(() => expect(entry).toBeDefined());
    await sleep(50);
    expect(entry!.signal!.aborted, "still open after the app's reply").toBe(false);
    expect(entry!.respond!(200, { parts: [], status: "none" })).toBe(true);
    const answered = await answer;
    expect([answered.status, answered.body, answered.headers["cache-control"]]).toEqual([200, { parts: [], status: "none" }, NO_STORE]);
    expect(waiting.inflight.size).toBe(0);
    // The caller leaving meanwhile ends it: its signal stops this server's own answer.
    const leaving = await setup({ upstream: replyJson(500, { error: "answered there" }), bridges: { ask: { unanswered: () => null, answersItself: () => true } } });
    await leaving.leave(ASK, QUESTION);
    await vi.waitFor(() => expect(leaving.forwarded[0]?.entry?.signal?.aborted).toBe(true));
    expect(leaving.inflight.size).toBe(0);
  });

  it("keeps this server's own answer when the app's connection fails while it answers the request itself (review)", async () => {
    let entry: InflightRequest | undefined;
    let itself = true;
    const dying: Upstream = (_req, res, _body, given) => { entry = given; setTimeout(() => res.socket?.destroy(), 20); };
    const own = await setup({ upstream: dying, bridges: { ask: { unanswered: () => null, answersItself: () => itself } } });
    const answer = own.call("POST", ASK, QUESTION);
    await vi.waitFor(() => expect(entry).toBeDefined());
    await sleep(100);
    expect(entry!.signal!.aborted, "the app's connection failed; this server's answer stands").toBe(false);
    expect(entry!.respond!(200, { parts: [], status: "none" })).toBe(true);
    const answered = await answer;
    expect([answered.status, answered.body, answered.headers["cache-control"]]).toEqual([200, { parts: [], status: "none" }, NO_STORE]);
    // While an answer is open on the app, its connection failing ends the request as before.
    itself = false;
    entry = undefined;
    const open = await setup({ upstream: dying, bridges: { ask: { unanswered: () => ({ status: 503, body: GENERIC }), answersItself: () => itself } } });
    const failed = await open.call("POST", ASK, QUESTION);
    expect([failed.status, failed.body, failed.headers["cache-control"]]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }, NO_STORE]);
    expect(entry!.signal!.aborted).toBe(true);
  });

  it("is answered 504 when the app asks nothing within the group's first-question time, not at its whole time limit (review)", async () => {
    const group: PythonRouteGroup = { ...ASK_GROUP, timeoutMs: 5_000, firstQuestionMs: 100 };
    const hung = await setup({ upstream: () => { /* never asks, never answers */ }, groups: [group] });
    const started = Date.now();
    const answered = await hung.call("POST", ASK, QUESTION);
    expect([answered.status, answered.body, answered.headers["cache-control"]]).toEqual([504, { error: PYTHON_APP_TIMEOUT }, NO_STORE]);
    expect(Date.now() - started).toBeLessThan(2_000);
    await hung.forwarded[0]!.closed;
    expect(hung.inflight.size).toBe(0);
    // An app that asked (its begin) is not hurried: the answer's own time limit is the bridge's.
    let entry: InflightRequest | undefined;
    const asking = await setup({ upstream: (_req, _res, _body, given) => { entry = given; given!.asked = true; }, groups: [group] });
    const answer = asking.call("POST", ASK, QUESTION);
    await vi.waitFor(() => expect(entry).toBeDefined());
    await sleep(300);
    expect(entry!.respond!(200, { parts: [], status: "none" })).toBe(true);
    expect((await answer).status).toBe(200);
  });
});
