import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, ClientRequest, createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, onJsonBody, onParsedBody, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { createPythonForwardRoutes, PYTHON_APP_BAD_REPLY, PYTHON_APP_TIMEOUT, PYTHON_APP_UNAVAILABLE } from "./forward.ts";
import type { PythonRouteGroup } from "./groups.ts";
import { signPrincipal, type PrincipalClaims } from "./principal.ts";
import { APP_SOCKET_IDLE_MS } from "./sidecar.ts";

const KEY = Buffer.alloc(32, 7);
const LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
type Upstream = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// A port on 127.0.0.1, where the requests go: macOS (Darwin 27) lets another process bind 127.0.0.1 on a port held on
// the wildcard address, and that one then answers (another test run's server, with a 401).
const listen = (server: Server, target: string | number) =>
  new Promise<void>((resolve) => (typeof target === "number" ? server.listen(target, "127.0.0.1", () => resolve()) : server.listen(target, () => resolve())));

async function setup(options: {
  upstream?: Upstream;
  /** An app that answers each request with these bytes, whatever HTTP they are (or are not). */
  rawReply?: string | Buffer;
  /** An app that handles each connection itself (its number, from 0). */
  connection?: (socket: Socket, index: number) => void;
  status?: "ready" | "starting";
  groups?: PythonRouteGroup[];
  beforeRoute?: (req: IncomingMessage, res: ServerResponse) => void;
  inflight?: Map<string, unknown>;
  contexts?: Record<string, (auth: never) => Record<string, unknown>>;
  prepare?: Record<string, () => Promise<void>>;
}) {
  const dir = mkdtempSync(join(process.platform === "win32" ? process.cwd() : "/tmp", "omb-fwd-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "app.sock");
  const seen: Seen[] = [];
  if (options.upstream) {
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const record = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
        seen.push(record);
        options.upstream!(req, res, record);
      });
    });
    await listen(upstream, socketPath);
    cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  }
  if (options.rawReply !== undefined || options.connection) {
    const sockets = new Set<Socket>();
    const raw = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      if (options.connection) return options.connection(socket, sockets.size - 1);
      socket.once("data", () => socket.write(options.rawReply!));
    });
    await new Promise<void>((resolve) => raw.listen(socketPath, () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); raw.close(() => resolve()); }));
  }
  const groups: PythonRouteGroup[] = options.groups ?? [
    { name: "read", matches: (_m, path) => path.startsWith("/api/py/read"), body: "none", fallback: false, timeoutMs: 2_000, csv: true },
    { name: "soft", matches: (_m, path) => path.startsWith("/api/py/soft"), body: "none", fallback: true, timeoutMs: 2_000 },
    { name: "write", matches: (_m, path) => path.startsWith("/api/py/write"), body: "json", fallback: true, timeoutMs: 2_000 },
    { name: "slow", matches: (_m, path) => path.startsWith("/api/py/slow"), body: "none", fallback: false, timeoutMs: 200 },
  ];
  const route = createPythonForwardRoutes({
    sidecar: {
      status: () => options.status ?? "ready",
      socketPath: () => socketPath,
      sign: (claims: PrincipalClaims) => signPrincipal(KEY, claims),
    },
    groups,
    ...(options.inflight ? { inflight: options.inflight as never } : {}),
    ...(options.contexts ? { contexts: options.contexts as never } : {}),
    ...(options.prepare ? { prepare: options.prepare } : {}),
  });
  /** Each request's route, once it returned: a request it never let go of stays out of this list. */
  const routed: string[] = [];
  const front = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    options.beforeRoute?.(req, res);
    const out = await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: LOOPBACK, json, readBody });
    routed.push(url.pathname);
    if (out === PASS && !res.headersSent) json(res, 299, { passed: true });
  });
  await listen(front, 0);
  cleanups.push(() => new Promise<void>((resolve) => { front.closeAllConnections(); front.close(() => resolve()); }));
  const port = (front.address() as AddressInfo).port;
  const call = (method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; headers: IncomingMessage["headers"]; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: init.headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(init.body);
    });
  /** A request whose caller leaves after `ms`, before any answer. */
  const leave = (path: string, ms: number) => new Promise<void>((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.end();
    setTimeout(() => req.destroy(), ms);
  });
  /** How a piped reply reached the caller: whole, or cut off. */
  const piped = (path: string) => new Promise<"complete" | "cut" | "error">((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path }, (res) => {
      res.on("error", () => {});
      res.on("close", () => resolve(res.complete ? "complete" : "cut"));
      res.resume();
    });
    req.on("error", () => resolve("error"));
    req.end();
  });
  return { call, seen, routed, leave, piped, port };
}

const until = async (check: () => boolean, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
};

const replyJson = (status: number, body: unknown, headers: Record<string, string> = {}): Upstream => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

function claimsOf(header: string): PrincipalClaims {
  const [version, payload, mac] = header.split(".");
  expect(version).toBe("v1");
  expect(mac).toBe(createHmac("sha256", KEY).update(`v1.${payload}`).digest("base64url"));
  return JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as PrincipalClaims;
}

describe.runIf(process.platform !== "win32")("forwarding to the python app", () => {
  it("declines routes no group owns", async () => {
    const { call, seen } = await setup({ upstream: replyJson(200, {}) });
    expect((await call("GET", "/api/bots")).status).toBe(299);
    expect(seen).toHaveLength(0);
  });

  it("forwards with a principal signed for this method and path, and no credentials", async () => {
    const { call, seen } = await setup({ upstream: replyJson(200, { ok: true }) });
    const response = await call("GET", "/api/py/read/x%20y?limit=5", { headers: { authorization: "Bearer omb_sess_secret", cookie: "omb_session=1" } });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toEqual({ ok: true });
    const [forwarded] = seen;
    expect(forwarded!.url).toBe("/api/py/read/x%20y?limit=5");
    expect(forwarded!.headers.authorization).toBeUndefined();
    expect(forwarded!.headers.cookie).toBeUndefined();
    const claims = claimsOf(String(forwarded!.headers["x-clinicle-principal"]));
    expect(claims).toMatchObject({ method: "GET", path: "/api/py/read/x%20y", auth: { kind: "loopback", scopes: ["admin", "client"] } });
    expect(claims.rid).toBe(forwarded!.headers["x-request-id"]);
    expect(Math.abs(claims.iat - Date.now())).toBeLessThan(5_000);
  });

  it("holds a request in flight while the app answers it, so the host socket knows whose it is, then lets go", async () => {
    const inflight = new Map<string, unknown>();
    const during: unknown[] = [];
    const upstream: Upstream = (req, res) => {
      during.push(inflight.get(String(req.headers["x-request-id"])));
      replyJson(200, { ok: true })(req, res, { method: "", url: "", headers: {}, body: "" });
    };
    const { call } = await setup({ upstream, inflight });
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    // Whose it is, and which method, path and group, so the host socket answers a group's questions about that
    // request alone (a file's PATCH and DELETE share a path).
    expect(during).toEqual([{ auth: LOOPBACK, path: "/api/py/read", method: "GET", group: "read" }]);
    expect(inflight.size).toBe(0);
  });

  it("signs a group's context into the principal, and refuses a group whose context it was not given", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "told", matches: (_m, path) => path === "/api/py/told", body: "none", fallback: false, timeoutMs: 2_000, context: "facts" },
      { name: "untold", matches: (_m, path) => path === "/api/py/untold", body: "none", fallback: false, timeoutMs: 2_000, context: "missing" },
      { name: "untold-soft", matches: (_m, path) => path === "/api/py/untold-soft", body: "none", fallback: true, timeoutMs: 2_000, context: "missing" },
    ];
    const { call, seen } = await setup({ upstream: replyJson(200, { ok: true }), groups, contexts: { facts: () => ({ retentionDays: 90, recording: true }) } });
    expect((await call("GET", "/api/py/told")).status).toBe(200);
    expect(claimsOf(String(seen[0]!.headers["x-clinicle-principal"])).ctx).toEqual({ retentionDays: 90, recording: true });
    expect((await call("GET", "/api/py/untold")).status).toBe(503);
    expect((await call("GET", "/api/py/untold-soft")).status).toBe(299);
    expect(seen).toHaveLength(1);
  });

  it("finishes a group's preparation before it forwards, and falls back when it was given none or it fails", async () => {
    const order: string[] = [];
    let release!: () => void;
    const groups: PythonRouteGroup[] = [
      { name: "flushed", matches: (_m, path) => path === "/api/py/flushed", body: "none", fallback: true, timeoutMs: 2_000, prepare: "flush" },
      { name: "unprepared", matches: (_m, path) => path === "/api/py/unprepared", body: "none", fallback: true, timeoutMs: 2_000, prepare: "missing" },
      { name: "failing", matches: (_m, path) => path === "/api/py/failing", body: "none", fallback: false, timeoutMs: 2_000, prepare: "fail" },
    ];
    const upstream: Upstream = (req, res, record) => { order.push("forwarded"); replyJson(200, { ok: true })(req, res, record); };
    const prepare = {
      flush: () => new Promise<void>((resolve) => { order.push("flushing"); release = () => { order.push("flushed"); resolve(); }; }),
      fail: () => Promise.reject(new Error("disk gone")),
    };
    const { call, seen } = await setup({ upstream, groups, prepare });
    const answer = call("GET", "/api/py/flushed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(["flushing"]);
    release();
    expect((await answer).status).toBe(200);
    expect(order).toEqual(["flushing", "flushed", "forwarded"]);
    expect((await call("GET", "/api/py/unprepared")).status).toBe(299);
    expect((await call("GET", "/api/py/failing")).status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it("sends JSON replies through the request's json hooks, as member narrowing needs", async () => {
    const { call } = await setup({
      upstream: replyJson(200, { bots: ["visible", "hidden"] }, { "cache-control": "no-store" }),
      beforeRoute: (_req, res) => onJsonBody(res, (body) => ({ bots: (body as { bots: string[] }).bots.filter((bot) => bot !== "hidden") })),
    });
    const response = await call("GET", "/api/py/read");
    expect(JSON.parse(response.text)).toEqual({ bots: ["visible"] });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("pipes other replies through with their download headers", async () => {
    const { call } = await setup({
      upstream: (_req, res) => {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"u.csv\"", "x-internal": "1" });
        res.end("a,b\n1,2\n");
      },
    });
    const response = await call("GET", "/api/py/read.csv");
    expect(response.text).toBe("a,b\n1,2\n");
    expect(response.headers["content-disposition"]).toBe("attachment; filename=\"u.csv\"");
    expect(response.headers["x-internal"]).toBeUndefined();
    // A piped reply is never sniffed into anything else.
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("reads a JSON body through readBody, so the gates' body checks still refuse", async () => {
    const { call, seen } = await setup({
      upstream: replyJson(201, { saved: true }),
      beforeRoute: (req) => onParsedBody(req, (body) => (body as { threadId?: string }).threadId === "hidden" ? { status: 404, error: "no such thread" } : null),
    });
    const ok = await call("POST", "/api/py/write", { body: JSON.stringify({ threadId: "mine", n: 1 }), headers: { "content-type": "application/json" } });
    expect(ok.status).toBe(201);
    expect(JSON.parse(seen[0]!.body)).toEqual({ threadId: "mine", n: 1 });
    const refused = await call("POST", "/api/py/write", { body: JSON.stringify({ threadId: "hidden" }), headers: { "content-type": "application/json" } });
    expect(refused.status).toBe(404);
    expect(JSON.parse(refused.text)).toEqual({ error: "no such thread" });
    expect(seen).toHaveLength(1);
  });

  it("answers 503 while the app is not ready, unless the group falls back to TypeScript", async () => {
    const { call } = await setup({ status: "starting", upstream: replyJson(200, {}) });
    const hard = await call("GET", "/api/py/read");
    expect(hard.status).toBe(503);
    expect(JSON.parse(hard.text)).toEqual({ error: PYTHON_APP_UNAVAILABLE });
    expect((await call("GET", "/api/py/soft")).status).toBe(299);
  });

  it("falls back only for a bodiless request when the socket is gone", async () => {
    const { call } = await setup({});
    expect((await call("GET", "/api/py/soft")).status).toBe(299);
    expect((await call("GET", "/api/py/read")).status).toBe(503);
    const withBody = await call("POST", "/api/py/write", { body: "{}", headers: { "content-type": "application/json" } });
    expect(withBody.status).toBe(503);
  });

  it("answers 504 when the app is too slow", async () => {
    const { call } = await setup({ upstream: () => { /* never answers */ } });
    const response = await call("GET", "/api/py/slow");
    expect(response.status).toBe(504);
    expect(JSON.parse(response.text)).toEqual({ error: PYTHON_APP_TIMEOUT });
  });

  it("answers 502 for a JSON reply it cannot parse", async () => {
    const { call } = await setup({ upstream: (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{nope"); } });
    expect((await call("GET", "/api/py/read")).status).toBe(502);
  });

  it("answers 502 for a JSON reply too large to send on, and lets the request go (a 32 MiB file's text)", async () => {
    const inflight = new Map<string, unknown>();
    // Well past the limit, so the cut comes before the reply's end.
    const big = Buffer.alloc(40 * 1024 * 1024, 0x20);
    const { call, routed } = await setup({ inflight, upstream: (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(big); } });
    const response = await call("GET", "/api/py/read");
    expect(response.status).toBe(502);
    expect(JSON.parse(response.text)).toEqual({ error: PYTHON_APP_BAD_REPLY });
    // The route returned (so the server's own request count is let go), and the host socket forgot the request.
    expect(await until(() => routed.length === 1)).toBe(true);
    expect(inflight.size).toBe(0);
  });

  it("sends on a JSON reply of 32 MiB, and no larger: the most this server holds of one", async () => {
    const limit = 32 * 1024 * 1024;
    for (const [bytes, status] of [[limit, 200], [limit + 1, 502]] as const) {
      const text = JSON.stringify("x".repeat(bytes - 2));
      expect(Buffer.byteLength(text)).toBe(bytes);
      const { call } = await setup({ upstream: (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(text); } });
      const response = await call("GET", "/api/py/read");
      expect([response.status, response.text.length], String(bytes)).toEqual(status === 200 ? [200, bytes] : [502, JSON.stringify({ error: PYTHON_APP_BAD_REPLY }).length]);
    }
  });

  it("settles a reply that closes before its end, JSON or piped", async () => {
    const inflight = new Map<string, unknown>();
    const { call, routed, piped } = await setup({
      inflight,
      upstream: (req, res) => {
        res.writeHead(200, { "content-type": req.url!.endsWith(".csv") ? "text/csv" : "application/json", "content-length": "100" });
        res.write(req.url!.endsWith(".csv") ? "a,b\n" : "{\"a\":");
        setTimeout(() => res.socket?.destroy(), 20);
      },
    });
    const response = await call("GET", "/api/py/read");
    expect(response.status).toBe(502);
    expect(JSON.parse(response.text)).toEqual({ error: PYTHON_APP_BAD_REPLY });
    expect(await piped("/api/py/read.csv")).toBe("cut");
    expect(await until(() => routed.length === 2)).toBe(true);
    expect(inflight.size).toBe(0);
  });

  it("marks its own answers private on a group whose TypeScript handler answers privately, and only there", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "private", matches: (_m, path) => path.startsWith("/api/py/private"), body: "none", fallback: false, timeoutMs: 200, noStore: true },
      { name: "plain", matches: (_m, path) => path.startsWith("/api/py/plain"), body: "none", fallback: false, timeoutMs: 200 },
    ];
    const upstream: Upstream = (req, res) => {
      if (req.url!.endsWith("/slow")) return;
      if (req.url!.endsWith("/gone")) { res.socket?.destroy(); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{nope");
    };
    const { call } = await setup({ upstream, groups });
    for (const [rest, status, error] of [["/bad", 502, PYTHON_APP_BAD_REPLY], ["/gone", 502, PYTHON_APP_BAD_REPLY], ["/slow", 504, PYTHON_APP_TIMEOUT]] as const) {
      const privately = await call("GET", `/api/py/private${rest}`);
      expect([privately.status, JSON.parse(privately.text), privately.headers["cache-control"]]).toEqual([status, { error }, "private, no-store"]);
      const plainly = await call("GET", `/api/py/plain${rest}`);
      expect([plainly.status, plainly.headers["cache-control"]]).toEqual([status, undefined]);
    }
    const down = await setup({ groups });
    const unavailable = await down.call("GET", "/api/py/private");
    expect([unavailable.status, JSON.parse(unavailable.text), unavailable.headers["cache-control"]]).toEqual([503, { error: PYTHON_APP_UNAVAILABLE }, "private, no-store"]);
  });

  it("lets a group's request run to its end after its caller left, and stops any other group's at once", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "to-end", matches: (_m, path) => path === "/api/py/to-end", body: "none", fallback: false, timeoutMs: 2_000, runsToEnd: true },
      { name: "stops", matches: (_m, path) => path === "/api/py/stops", body: "none", fallback: false, timeoutMs: 2_000 },
    ];
    const inflight = new Map<string, unknown>();
    const outcome: Record<string, { cut: boolean; inflightDuring: number; answered: boolean }> = {};
    const upstream: Upstream = (req, res) => {
      const seen = { cut: false, inflightDuring: 0, answered: false };
      outcome[req.url!] = seen;
      res.on("close", () => { if (!res.writableFinished) seen.cut = true; });
      setTimeout(() => {
        if (seen.cut) return;
        // What the app still asks the host socket about this request: it is still in flight.
        seen.inflightDuring = inflight.size;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }), () => { seen.answered = true; });
      }, 250);
    };
    const { leave, routed } = await setup({ upstream, groups, inflight });
    await leave("/api/py/to-end", 50);
    expect(await until(() => routed.includes("/api/py/to-end"))).toBe(true);
    expect(outcome["/api/py/to-end"]).toEqual({ cut: false, inflightDuring: 1, answered: true });
    expect(inflight.size).toBe(0);
    await leave("/api/py/stops", 50);
    expect(await until(() => routed.includes("/api/py/stops"))).toBe(true);
    expect(await until(() => outcome["/api/py/stops"]?.cut === true)).toBe(true);
    expect(outcome["/api/py/stops"]!.answered).toBe(false);
    expect(inflight.size).toBe(0);
  });

  it("passes the app's own refusals through unchanged", async () => {
    const { call } = await setup({ upstream: replyJson(409, { error: "busy", errorKey: "server.busy" }) });
    const response = await call("GET", "/api/py/read");
    expect(response.status).toBe(409);
    expect(JSON.parse(response.text)).toEqual({ error: "busy", errorKey: "server.busy" });
  });
});

/** A reply of `status` with these header lines and body, as raw bytes. */
const rawHttp = (status: string, headers: string, body = "") =>
  `HTTP/1.1 ${status}\r\n${headers}${body ? `content-length: ${Buffer.byteLength(body)}\r\n` : ""}\r\n${body}`;

describe.runIf(process.platform !== "win32")("forwarding a reply the app should never send (security review)", () => {
  it("answers 502 to a status that is no final status, and lets the request go, rather than throwing", async () => {
    for (const reply of [
      rawHttp("099 Odd", "content-type: application/json\r\n", "{}"),
      rawHttp("099 Odd", "content-type: text/csv\r\n", "a,b"),
      rawHttp("199 Odd", "content-type: application/json\r\n", "{}"),
      rawHttp("600 Odd", "content-type: application/json\r\n", "{}"),
      rawHttp("1000 X", "content-type: application/json\r\n", "{}"),
    ]) {
      const inflight = new Map<string, unknown>();
      const { call, routed } = await setup({ rawReply: reply, inflight });
      const response = await call("GET", "/api/py/read.csv");
      expect([response.status, JSON.parse(response.text)], reply.split("\r\n")[0]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
      expect(await until(() => routed.length === 1)).toBe(true);
      expect(inflight.size).toBe(0);
    }
  });

  it("answers a whole 502 to a reply holding a header Node refuses, wherever it falls, and the caller's connection stays in step", async () => {
    // Node 24's writeHead sets the status line and content-length before it refuses obs-text in a content-disposition
    // after them: a 502 written on that response goes out framed by the app's length, cut short or never ending.
    const disposition = (name: string) => `content-disposition: attachment; filename="${name}"\r\n`;
    for (const reply of [
      `HTTP/1.1 200 OK\r\ncontent-type: text/csv\r\n${disposition("\xe9.csv")}content-length: 4\r\n\r\na,b\n`,
      `HTTP/1.1 200 OK\r\ncontent-type: text/csv\r\ncontent-length: 100000\r\n${disposition("\xe9.csv")}\r\na,b\n`,
      `HTTP/1.1 200 OK\r\ncontent-type: text/csv\r\ncontent-length: 4\r\ncache-control: \xa0no-store\r\n\r\na,b\n`,
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n${disposition("\xe9.json")}content-length: 2\r\n\r\n{}`,
    ]) {
      const inflight = new Map<string, unknown>();
      const bytes = Buffer.from(reply, "latin1");
      const { port, routed } = await setup({ connection: (socket) => socket.on("data", () => socket.write(bytes)), inflight });
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      cleanups.push(() => agent.destroy());
      const get = () => new Promise<{ status: number; message: string; body: unknown; reused: boolean }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path: "/api/py/read", agent }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, message: res.statusMessage ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")), reused: req.reusedSocket }));
          res.on("error", reject);
        });
        req.on("error", reject);
        req.setTimeout(3_000, () => req.destroy(new Error("no whole answer")));
        req.end();
      });
      const answer = { status: 502, message: "Bad Gateway", body: { error: PYTHON_APP_BAD_REPLY } };
      expect(await get(), JSON.stringify(reply)).toEqual({ ...answer, reused: false });
      // The next request on the same connection is read as its own: nothing of the first answer is left over.
      expect(await get(), JSON.stringify(reply)).toEqual({ ...answer, reused: true });
      expect(await until(() => routed.length === 2)).toBe(true);
      expect(inflight.size).toBe(0);
    }
  });

  it("closes a response writeHead refused part-way, rather than write its own answer on what it left", async () => {
    const inflight = new Map<string, unknown>();
    const written: number[] = [];
    const { port, routed } = await setup({
      rawReply: rawHttp("200 OK", "content-type: text/csv\r\n", "a,b\n"),
      inflight,
      // A refusal no check here foresaw: writeHead sets the app's length on the response, then throws.
      beforeRoute: (_req, res) => {
        const writeHead = res.writeHead.bind(res) as (status: number, headers?: Record<string, string>) => ServerResponse;
        Object.assign(res, {
          writeHead: (status: number, headers?: Record<string, string>) => {
            written.push(status);
            if (status !== 200) return writeHead(status, headers);
            res.setHeader("content-length", "100000");
            throw new Error("refused part-way");
          },
        });
      },
    });
    const outcome = await new Promise<string>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/py/read" }, (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve(`answered ${res.statusCode}`));
        res.on("error", () => resolve("cut"));
      });
      req.on("error", (error: NodeJS.ErrnoException) => resolve(`closed: ${error.code ?? error.message}`));
      req.setTimeout(3_000, () => req.destroy(new Error("hung")));
      req.end();
    });
    expect(outcome).toBe("closed: ECONNRESET");
    expect(await until(() => routed.length === 1)).toBe(true);
    expect(inflight.size).toBe(0);
    // Settled then and there: nothing is written on that response afterwards, not even this server's own 502.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(written).toEqual([200]);
  });

  it("answers 502 to a CSV reply of any status but 200, which keeps no length of the app's", async () => {
    for (const reply of [
      "HTTP/1.1 204 No Content\r\ncontent-type: text/csv\r\ncontent-length: 5\r\n\r\n",
      "HTTP/1.1 304 Not Modified\r\ncontent-type: text/csv\r\ncontent-length: 5\r\netag: \"x\"\r\n\r\n",
      rawHttp("206 Partial Content", "content-type: text/csv\r\n", "a,b\n"),
      rawHttp("201 Created", "content-type: text/csv\r\n", "a,b\n"),
    ]) {
      const inflight = new Map<string, unknown>();
      const { call, routed } = await setup({ rawReply: reply, inflight });
      const response = await call("GET", "/api/py/read.csv");
      expect([response.status, JSON.parse(response.text)], reply.split("\r\n")[0]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
      expect(response.headers["content-length"]).not.toBe("5");
      expect(await until(() => routed.length === 1)).toBe(true);
      expect(inflight.size).toBe(0);
    }
  });

  it("answers 502 to a protocol switch or an interim reply, which would otherwise never settle", async () => {
    for (const reply of [
      "HTTP/1.1 101 Switching\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n",
      "HTTP/1.1 103 Early Hints\r\nlink: </a.css>\r\n\r\n",
      "HTTP/1.1 100 Continue\r\n\r\n",
    ]) {
      const inflight = new Map<string, unknown>();
      const { call, routed } = await setup({ rawReply: reply, inflight });
      const started = Date.now();
      const response = await call("GET", "/api/py/read");
      expect([response.status, JSON.parse(response.text)], reply.split("\r\n")[0]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(await until(() => routed.length === 1)).toBe(true);
      // The entry in flight holds the caller's auth: the host socket must stop answering for the request.
      expect(inflight.size).toBe(0);
    }
  });

  it("answers 502 to JSON too deep to send on, without crashing the server", async () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    const inflight = new Map<string, unknown>();
    const headers = { "content-type": "application/json", "content-disposition": "attachment; filename=\"x.json\"", "cache-control": "max-age=60" };
    const { call, routed } = await setup({ inflight, upstream: (_req, res) => { res.writeHead(200, headers); res.end(deep); } });
    const response = await call("GET", "/api/py/read");
    expect([response.status, JSON.parse(response.text)]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
    // None of the app's own headers stays on this server's answer.
    expect([response.headers["content-disposition"], response.headers["cache-control"]]).toEqual([undefined, undefined]);
    expect(await until(() => routed.length === 1)).toBe(true);
    expect(inflight.size).toBe(0);
    // The server still answers.
    const { call: again } = await setup({ upstream: replyJson(200, { ok: true }) });
    expect((await again("GET", "/api/py/read")).status).toBe(200);
  });

  it("answers 504 once the group's time is up, however slowly the reply trickles in", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "slow", matches: (_m, path) => path.startsWith("/api/py/slow"), body: "none", fallback: false, timeoutMs: 300, csv: true },
      { name: "slow-to-end", matches: (_m, path) => path.startsWith("/api/py/end"), body: "none", fallback: false, timeoutMs: 300, runsToEnd: true },
    ];
    const timers = new Set<NodeJS.Timeout>();
    cleanups.push(() => { for (const timer of timers) clearInterval(timer); });
    // A byte every 100 ms: the socket's idle timeout (300 ms) is never reached.
    const trickle: Upstream = (req, res) => {
      const csv = req.url!.endsWith(".csv");
      res.writeHead(200, { "content-type": csv ? "text/csv" : "application/json" });
      res.write(csv ? "a" : "[");
      const timer = setInterval(() => { if (!res.destroyed) res.write(csv ? "a" : " "); }, 100);
      timers.add(timer);
      res.on("close", () => clearInterval(timer));
    };
    const inflight = new Map<string, unknown>();
    const { call, routed, piped } = await setup({ upstream: trickle, groups, inflight });
    for (const path of ["/api/py/slow", "/api/py/end"]) {
      const started = Date.now();
      const response = await call("GET", path);
      expect([response.status, JSON.parse(response.text)], path).toEqual([504, { error: PYTHON_APP_TIMEOUT }]);
      expect(Date.now() - started).toBeLessThan(1_500);
    }
    // A piped reply that never ends is cut off at the deadline.
    expect(await piped("/api/py/slow.csv")).toBe("cut");
    expect(await until(() => routed.length === 3)).toBe(true);
    expect(inflight.size).toBe(0);
  });

  it("does not count against the deadline the time a slow caller takes to read a piped download", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "download", matches: (_m, path) => path === "/api/py/big.csv", body: "none", fallback: false, timeoutMs: 400, csv: true },
    ];
    const big = Buffer.alloc(16 * 1024 * 1024, 0x61);
    const { port } = await setup({ groups, upstream: (_req, res) => { res.writeHead(200, { "content-type": "text/csv" }); res.end(big); } });
    const started = Date.now();
    const received = await new Promise<{ bytes: number; complete: boolean }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/api/py/big.csv" }, (res) => {
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          const before = bytes;
          bytes += chunk.length;
          // A slow but steady caller: a pause after every 2 MiB, each shorter than the socket's idle timeout (which,
          // as before, still cuts a caller who stops reading altogether), all together well past the group's timeout.
          if (Math.floor(bytes / (2 * 1024 * 1024)) !== Math.floor(before / (2 * 1024 * 1024))) { res.pause(); setTimeout(() => res.resume(), 200); }
        });
        res.on("error", () => {});
        res.on("close", () => resolve({ bytes, complete: res.complete }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(received).toEqual({ bytes: big.length, complete: true });
    expect(Date.now() - started).toBeGreaterThan(1_000);
  });

  it("answers 502 to a reply that is neither JSON nor a CSV its group sends", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "plain", matches: (_m, path) => path.startsWith("/api/py/plain"), body: "none", fallback: false, timeoutMs: 2_000 },
      { name: "csv", matches: (_m, path) => path.startsWith("/api/py/csv"), body: "none", fallback: false, timeoutMs: 2_000, csv: true },
    ];
    const upstream: Upstream = (req, res) => {
      const type = new URL(req.url!, "http://x").searchParams.get("type");
      res.writeHead(200, type ? { "content-type": type } : {});
      res.end(type === "text/csv" ? "a,b\n" : "<script>alert(document.domain)</script>");
    };
    const { call } = await setup({ groups, upstream });
    for (const path of ["/api/py/plain?type=text/html", "/api/py/plain?type=text/csv", "/api/py/csv?type=text/html", "/api/py/csv?type=text/plain", "/api/py/csv?type=application/javascript", "/api/py/csv?type=application/pdf", "/api/py/plain?type=application/pdf", "/api/py/csv"]) {
      const response = await call("GET", path);
      expect([response.status, JSON.parse(response.text)], path).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
    }
    const csv = await call("GET", "/api/py/csv?type=text/csv");
    expect([csv.status, csv.text, csv.headers["x-content-type-options"]]).toEqual([200, "a,b\n", "nosniff"]);
  });

  it("marks every reply of a group whose TypeScript handler answers privately as private, the app's own too", async () => {
    const groups: PythonRouteGroup[] = [
      { name: "private", matches: (_m, path) => path.startsWith("/api/py/private"), body: "none", fallback: false, timeoutMs: 2_000, noStore: true, csv: true },
    ];
    const upstream: Upstream = (req, res) => {
      const csv = req.url!.endsWith(".csv");
      res.writeHead(200, { "content-type": csv ? "text/csv" : "application/json", ...(req.url!.includes("cached") ? { "cache-control": "public, max-age=600" } : {}) });
      res.end(csv ? "a\n" : "{\"ok\":true}");
    };
    const { call } = await setup({ groups, upstream });
    for (const path of ["/api/py/private", "/api/py/private/cached", "/api/py/private.csv", "/api/py/private/cached.csv"]) {
      const response = await call("GET", path);
      expect([response.status, response.headers["cache-control"]], path).toEqual([200, "private, no-store"]);
    }
  });
});

describe.runIf(process.platform !== "win32")("a kept-alive connection to the app (cross-slice soak run)", () => {
  /** Requests as the app reads them off one connection: each its method and path. */
  const requestsOf = (socket: Socket, onRequest: (line: string, count: number) => void) => {
    let buffered = "";
    let count = 0;
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("latin1");
      for (;;) {
        const end = buffered.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffered.slice(0, end);
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
        if (buffered.length < end + 4 + length) return;
        buffered = buffered.slice(end + 4 + length);
        onRequest(head.split("\r\n")[0]!, count++);
      }
    });
  };
  const ok = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\nconnection: keep-alive\r\n\r\n{"ok":true}';

  it("sends a GET once more when the connection it was written on is reset before any reply, never one with a body", async () => {
    const seen: string[] = [];
    // Each connection answers its first request and resets on the next, as uvicorn closing an idle one would.
    const connection = (socket: Socket, index: number) => requestsOf(socket, (line, count) => {
      seen.push(`${index}: ${line}`);
      if (count === 0) socket.write(ok);
      else socket.destroy();
    });
    const { call } = await setup({ connection });
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    // The pooled connection is reset under the second: it goes again on a new connection, and is answered.
    const again = await call("GET", "/api/py/read");
    expect([again.status, JSON.parse(again.text)]).toEqual([200, { ok: true }]);
    expect(seen.map((line) => line.replace(/ HTTP.*$/, ""))).toEqual(["0: GET /api/py/read", "0: GET /api/py/read", "1: GET /api/py/read"]);
    // A request with a body may have been read: it is never sent twice.
    const posted: string[] = [];
    const writes = await setup({
      connection: (socket) => requestsOf(socket, (line, count) => {
        posted.push(line.replace(/ HTTP.*$/, ""));
        if (count === 0) socket.write(ok);
        else socket.destroy();
      }),
    });
    const json = { headers: { "content-type": "application/json" }, body: "{}" };
    expect((await writes.call("POST", "/api/py/write", json)).status).toBe(200);
    const once = await writes.call("POST", "/api/py/write", json);
    expect([once.status, JSON.parse(once.text)]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
    expect(posted).toEqual(["POST /api/py/write", "POST /api/py/write"]);
  });

  it("never sends again a GET the app had read: one it asked the host socket about before the connection was lost", async () => {
    const inflight = new Map<string, { asked?: boolean }>();
    const seen: string[] = [];
    // The second request on each connection is read, asked about (as the app asks the host socket), then lost, as when
    // the app dies mid-request.
    const connection = (socket: Socket) => {
      let buffered = "";
      let count = 0;
      socket.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("latin1");
        const end = buffered.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffered.slice(0, end);
        buffered = buffered.slice(end + 4);
        seen.push(head.split("\r\n")[0]!);
        if (count++ === 0) return void socket.write(ok);
        const rid = /x-request-id: ([^\r\n]+)/i.exec(head)![1]!;
        inflight.get(rid)!.asked = true;
        setTimeout(() => socket.destroy(), 20);
      });
    };
    const { call } = await setup({ connection, inflight });
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    const lost = await call("GET", "/api/py/read");
    expect([lost.status, JSON.parse(lost.text)]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }]);
    expect(seen).toHaveLength(2);
  });

  it("closes a connection left idle before the app's keep-alive would, so none is written on as the app closes it", async () => {
    let connections = 0;
    const { call } = await setup({ connection: (socket) => { connections += 1; requestsOf(socket, () => socket.write(ok)); } });
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    expect(connections).toBe(1); // reused while fresh
    // Past APP_SOCKET_IDLE_MS (4 s; Node's global agent kept one 5 s, as long as uvicorn's default) it is gone.
    await new Promise((resolve) => setTimeout(resolve, APP_SOCKET_IDLE_MS + 300));
    expect((await call("GET", "/api/py/read")).status).toBe(200);
    expect(connections).toBe(2);
  }, 15_000);
});

describe.runIf(process.platform !== "win32")("a Knowledge Base write the app commits", () => {
  const groups: PythonRouteGroup[] = [
    { name: "kb", matches: (_m, path) => path.startsWith("/api/py/kb"), body: "none", fallback: false, timeoutMs: 200, runsToEnd: true, noStore: true },
  ];
  /** The app answers after `ms`, having said it commits (host.ts sets `committing`) when `commits`. */
  const app = (inflight: Map<string, { committing?: boolean }>, ms: number, commits: boolean): Upstream => (req, res) => {
    const entry = inflight.get(String(req.headers["x-request-id"]));
    if (commits && entry) entry.committing = true;
    setTimeout(() => { if (!res.destroyed) replyJson(200, { landed: true })(req, res, { method: "", url: "", headers: {}, body: "" }); }, ms);
  };

  it("gets one timeout more once it commits, so a write that landed is not answered 504 for being slow", async () => {
    const inflight = new Map<string, { committing?: boolean }>();
    const { call } = await setup({ upstream: app(inflight, 330, true), groups, inflight });
    const answered = await call("PUT", "/api/py/kb");
    expect([answered.status, JSON.parse(answered.text)]).toEqual([200, { landed: true }]);
  });

  it("is answered 504 at its time when it has not committed, and at the second when the app never answers", async () => {
    const inflight = new Map<string, { committing?: boolean }>();
    const late = await setup({ upstream: app(inflight, 330, false), groups, inflight });
    const refused = await late.call("PUT", "/api/py/kb");
    expect([refused.status, JSON.parse(refused.text), refused.headers["cache-control"]]).toEqual([504, { error: PYTHON_APP_TIMEOUT }, "private, no-store"]);
    const never = await setup({ upstream: app(inflight, 5_000, true), groups, inflight });
    const started = Date.now();
    expect((await never.call("PUT", "/api/py/kb")).status).toBe(504);
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
    expect(inflight.size).toBe(0);
  });

  it("takes a request out of flight before it drops its idle connection, so no commit is granted meanwhile", async () => {
    const inflight = new Map<string, { committing?: boolean }>();
    const asked: ClientRequest[] = [];
    const emit = ClientRequest.prototype.emit;
    const spy = vi.spyOn(ClientRequest.prototype, "emit").mockImplementation(function (this: ClientRequest, name: string | symbol, ...args: unknown[]) {
      if (name === "socket") asked.push(this);
      return emit.call(this, name, ...args);
    });
    const held: number[] = [];
    const idle: Upstream = (req) => {
      // The connection's idle timeout, ahead of the deadline: what is in flight as soon as it was handled.
      asked.find((one) => one.getHeader("x-request-id") === req.headers["x-request-id"])!.emit("timeout");
      held.push(inflight.size);
    };
    const { call } = await setup({ upstream: idle, groups, inflight });
    expect((await call("PUT", "/api/py/kb")).status).toBe(504);
    expect(held).toEqual([0]);
    spy.mockRestore();
  });

  it("gives every later commit a whole timeout of its own, and still ends once none comes", async () => {
    const inflight = new Map<string, { committing?: boolean; committedAt?: number }>();
    const slower: PythonRouteGroup[] = [{ ...groups[0]!, timeoutMs: 400 }];
    const again = (answers: boolean): Upstream => (req, res) => {
      const commit = () => {
        const entry = inflight.get(String(req.headers["x-request-id"]));
        if (entry) Object.assign(entry, { committing: true, committedAt: performance.now() });
      };
      commit();
      setTimeout(commit, 650);
      if (answers) setTimeout(() => { if (!res.destroyed) replyJson(200, { landed: true })(req, res, { method: "", url: "", headers: {}, body: "" }); }, 920);
    };
    const landed = await setup({ upstream: again(true), groups: slower, inflight });
    expect((await landed.call("PUT", "/api/py/kb")).status).toBe(200);
    const never = await setup({ upstream: again(false), groups: slower, inflight });
    const started = performance.now();
    expect((await never.call("PUT", "/api/py/kb")).status).toBe(504);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
  });

  it("sends a DELETE of a bodiless group with no body, whatever its caller sent", async () => {
    const { call, seen } = await setup({ upstream: replyJson(200, { ok: true }), groups });
    expect((await call("DELETE", "/api/py/kb", { body: "{ not json", headers: { "content-type": "application/json", "content-length": "10" } })).status).toBe(200);
    const [sent] = seen;
    expect([sent!.method, sent!.body, sent!.headers["content-length"], sent!.headers["transfer-encoding"], sent!.headers["content-type"]]).toEqual(["DELETE", "", undefined, undefined, undefined]);
  });
});
