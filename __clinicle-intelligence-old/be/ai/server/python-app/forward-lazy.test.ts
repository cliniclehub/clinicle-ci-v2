// Forwarding a group whose body is lazy: nothing is read before the app asks, so a caller the app refuses first is
// refused whatever they sent; the body is read once, through readBody (the gates' checks run), with its secrets held
// back; a group marked `restamp` re-reads the audience stamp after each answered non-GET; and the platform's write
// group goes only to an app that writes the store.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, onParsedBody, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { createPythonForwardRoutes, PYTHON_APP_UNAVAILABLE, type LazyBodyAnswer } from "./forward.ts";
import { PLATFORM_WRITE_GROUP, platformSecretTarget, type PythonRouteGroup } from "./groups.ts";
import { HELD_CHARACTER } from "./held-body.ts";
import type { InflightRequest } from "./host.ts";
import { signPrincipal, type PrincipalClaims } from "./principal.ts";

const KEY = Buffer.alloc(32, 7);
const LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listen = (server: Server, target: string | number) =>
  new Promise<void>((resolve) => (typeof target === "number" ? server.listen(target, "127.0.0.1", () => resolve()) : server.listen(target, () => resolve())));

const lazy = (name: string, prefix: string, more: Partial<PythonRouteGroup> = {}): PythonRouteGroup => ({
  name, matches: (_method, path) => path.startsWith(prefix), body: "lazy", fallback: false, timeoutMs: 2_000, noStore: true, ...more,
});

/** The app answers each request as `answer` says, given the request's entry in flight (whose body it may ask for). */
async function setup(options: {
  answer: (entry: InflightRequest, req: IncomingMessage) => Promise<{ status: number; body: unknown }>;
  groups: PythonRouteGroup[];
  platformWriter?: "here" | "app";
  status?: "ready" | "starting";
  check?: (body: unknown) => { status: number; error: string } | null;
}) {
  const dir = mkdtempSync("/tmp/omb-fwd-lazy-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "app.sock");
  const inflight = new Map<string, InflightRequest>();
  const sent: string[] = [];
  const app = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      sent.push(Buffer.concat(chunks).toString("utf8"));
      const entry = inflight.get(String(req.headers["x-request-id"]))!;
      void options.answer(entry, req).then(({ status, body }) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); });
    });
  });
  await listen(app, socketPath);
  cleanups.push(() => new Promise<void>((resolve) => { app.closeAllConnections(); app.close(() => resolve()); }));
  let restamped = 0;
  let readsByHandler = 0;
  const route = createPythonForwardRoutes({
    sidecar: { status: () => options.status ?? "ready", socketPath: () => socketPath, sign: (claims: PrincipalClaims) => signPrincipal(KEY, claims) },
    groups: options.groups, inflight, restamp: () => { restamped += 1; }, ...(options.platformWriter ? { platformWriter: options.platformWriter } : {}),
  });
  const front = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (options.check) onParsedBody(req, options.check);
    const counted = (incoming: IncomingMessage, limit?: number) => { readsByHandler += 1; return readBody(incoming, limit); };
    const out = await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: LOOPBACK, json, readBody: counted });
    if (out === PASS && !res.headersSent) json(res, 299, { passed: true });
  });
  await listen(front, 0);
  cleanups.push(() => new Promise<void>((resolve) => { front.closeAllConnections(); front.close(() => resolve()); }));
  const port = (front.address() as AddressInfo).port;
  const call = (method: string, path: string, body?: string) => new Promise<{ status: number; headers: IncomingMessage["headers"]; body: unknown }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(body);
  });
  return { call, sent, inflight, restamps: () => restamped, reads: () => readsByHandler };
}

const reading = async (entry: InflightRequest): Promise<{ status: number; body: unknown }> => {
  const read: LazyBodyAnswer = await entry.readBody!();
  return "refused" in read ? { status: read.refused.status, body: { error: read.refused.error } } : { status: 200, body: { read: read.body } };
};

describe("a lazy body", () => {
  it("is read only when the app asks, so a caller refused first is refused whatever they sent", async () => {
    const { call, sent, inflight } = await setup({ groups: [lazy("lazy", "/api/lazy")], answer: async () => ({ status: 403, body: { error: "Only a workspace administrator can manage bots." } }) });
    for (const body of ["{ not json", "x".repeat(2_000_000), JSON.stringify({ ok: 1 })]) {
      const answer = await call("POST", "/api/lazy/x", body);
      expect(answer).toMatchObject({ status: 403, body: { error: "Only a workspace administrator can manage bots." } });
    }
    expect(sent.every((body) => body === "")).toBe(true);
    expect(inflight.size).toBe(0);
  });

  it("is read once where the app asks, through readBody and the gates' checks, as the handler would", async () => {
    const check = (body: unknown) => ((body as { blocked?: boolean }).blocked ? { status: 422, error: "the gate refuses this body" } : null);
    const { call, reads } = await setup({ groups: [lazy("lazy", "/api/lazy")], check, answer: reading });
    expect(await call("POST", "/api/lazy/x", JSON.stringify({ name: "Reporting" }))).toMatchObject({ status: 200, body: { read: { name: "Reporting" } } });
    expect(await call("PUT", "/api/lazy/x", "{ not json")).toMatchObject({ status: 400, body: { error: "invalid JSON body" } });
    expect(await call("POST", "/api/lazy/x", "x".repeat(1_000_001))).toMatchObject({ status: 413, body: { error: "body too large" } });
    expect(await call("POST", "/api/lazy/x", JSON.stringify({ blocked: true }))).toMatchObject({ status: 422, body: { error: "the gate refuses this body" } });
    expect(await call("DELETE", "/api/lazy/x")).toMatchObject({ status: 200, body: { read: {} } });
    expect(reads()).toBe(5);
    // A GET has no body to ask for.
    const { call: get } = await setup({ groups: [lazy("lazy", "/api/lazy")], answer: async (entry) => ({ status: 200, body: { lazy: entry.readBody !== undefined } }) });
    expect(await get("GET", "/api/lazy/x")).toMatchObject({ status: 200, body: { lazy: false } });
  });

  it("holds back each secret-bearing field: the app reads a stand-in of its type and length", async () => {
    let held: unknown;
    const groups = [lazy("secrets", "/api/agent-platform", { held: (method, path) => platformSecretTarget(method, path)?.fields ?? [] })];
    const { call } = await setup({ groups, answer: async (entry) => { const answer = await reading(entry); held = entry.held; return answer; } });
    const body = { name: "Reporting", password: "Synthetic-pass-\u{1F511}", port: 1433 };
    const answer = await call("POST", "/api/agent-platform/sql/connectors", JSON.stringify(body));
    expect(answer.body).toEqual({ read: { name: "Reporting", password: HELD_CHARACTER.repeat([...body.password].length), port: 1433 } });
    expect(JSON.stringify(answer.body)).not.toContain("Synthetic-pass");
    expect(held).toEqual({ password: body.password });
    expect((await call("POST", "/api/agent-platform/tools", JSON.stringify({ name: "T", signingSecret: ["a"] }))).body).toEqual({ read: { name: "T", signingSecret: [null] } });
    expect((await call("POST", "/api/agent-platform/teams", JSON.stringify({ name: "T", password: "kept" }))).body).toEqual({ read: { name: "T", password: "kept" } });
  });
});

describe("restamping after a forwarded write", () => {
  it("re-reads the stamp after each answered non-GET of a group marked restamp, as restampAfter does, and only then", async () => {
    const answer = async () => ({ status: 200, body: { ok: true } });
    const { call, restamps } = await setup({ groups: [lazy("stamped", "/api/stamped", { restamp: true }), lazy("plain", "/api/plain")], answer });
    await call("GET", "/api/stamped/x");
    expect(restamps()).toBe(0);
    await call("POST", "/api/stamped/x", "{}");
    await call("DELETE", "/api/stamped/x");
    expect(restamps()).toBe(2);
    await call("POST", "/api/plain/x", "{}");
    await call("POST", "/api/other", "{}");
    expect(restamps()).toBe(2);
    // An app that is down: this server's own 503 is an answer too; a request handed back to the handler is not.
    const down = await setup({ groups: [lazy("stamped", "/api/stamped", { restamp: true }), lazy("soft", "/api/soft", { restamp: true, fallback: true })], answer, status: "starting" });
    expect((await down.call("POST", "/api/stamped/x", "{}")).status).toBe(503);
    expect((await down.call("POST", "/api/soft/x", "{}")).status).toBe(299);
    expect(down.restamps()).toBe(1);
  });
});

describe("the platform's write group", () => {
  it("runs a request's end hook once it ended and left flight, whatever its answer, and answers though the hook throws", async () => {
    const ends: Array<{ path: string; inflight: number }> = [];
    let inflightNow: () => number = () => -1;
    const { call, inflight } = await setup({ groups: [lazy("lazy", "/api/lazy")], answer: async (entry) => {
      entry.onEnd = () => {
        ends.push({ path: entry.path, inflight: inflightNow() });
        if (entry.path.endsWith("/throws")) throw new Error("synthetic");
      };
      return entry.path.endsWith("/refused") ? { status: 409, body: { error: "refused" } } : { status: 200, body: {} };
    } });
    inflightNow = () => inflight.size;
    expect((await call("POST", "/api/lazy/ok", "{}")).status).toBe(200);
    expect((await call("POST", "/api/lazy/refused", "{}")).status).toBe(409);
    expect((await call("POST", "/api/lazy/throws", "{}")).status).toBe(200);
    expect(ends).toEqual([{ path: "/api/lazy/ok", inflight: 0 }, { path: "/api/lazy/refused", inflight: 0 }, { path: "/api/lazy/throws", inflight: 0 }]);
  });

  it("goes only to an app that writes the store", async () => {
    const answer = async () => ({ status: 200, body: { ok: true } });
    for (const platformWriter of [undefined, "here"] as const) {
      const { call, sent } = await setup({ groups: [lazy(PLATFORM_WRITE_GROUP, "/api/agent-platform")], answer, ...(platformWriter ? { platformWriter } : {}) });
      const refused = await call("POST", "/api/agent-platform/teams", "{}");
      expect(refused).toMatchObject({ status: 503, body: { error: PYTHON_APP_UNAVAILABLE } });
      expect(refused.headers["cache-control"]).toBe("private, no-store");
      expect(sent).toEqual([]);
    }
    const { call } = await setup({ groups: [lazy(PLATFORM_WRITE_GROUP, "/api/agent-platform")], answer, platformWriter: "app" });
    expect((await call("POST", "/api/agent-platform/teams", "{}")).status).toBe(200);
  });
});
