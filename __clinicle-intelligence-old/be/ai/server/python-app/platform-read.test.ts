// Slice 5d: the three platform read groups, what the server tells the Python app for them, and a request handed back.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ACCESS_MAP_APPLY_PATH, ACCESS_MAP_LAYOUT_PATH, ACCESS_MAP_PATH } from "../../shared/access-map.ts";
import { addHeldSecretScrubber, maskHeld } from "../../shared/redact.ts";
import { DEFAULT_SETTINGS } from "../agent-platform/analytics/ollama.ts";
import { platformFixture } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { createPythonForwardRoutes, PYTHON_APP_BAD_REPLY, PYTHON_APP_DEFER_HEADER } from "./forward.ts";
import { activeGroups, PLATFORM_READ_GROUPS, PYTHON_ROUTE_GROUPS, type PythonRouteGroup } from "./groups.ts";
import { HOST_HEADER, signHostRequest, startPythonHost, type HostHandlers, type InflightRequest, type PythonHost } from "./host.ts";
import { createPlatformReads, PLATFORM_GROUP_FACTS, type PlatformReadSources } from "./platform-read.ts";
import { signPrincipal, type PrincipalClaims } from "./principal.ts";

const posix = process.platform !== "win32";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const group = (name: string) => PYTHON_ROUTE_GROUPS.find((candidate) => candidate.name === name)!;
const P = "/api/agent-platform/";

describe("the platform read groups", () => {
  const served = [
    "me/sql-agents", "me/memory", "me/actions", "me/runs", "me/follow-ups", "me/access/b-1", "audit", "builder-policy", "capability-types",
    "overview", "bots/b-1", "bots/b-1/versions", "bots/b-1/published", "knowledge-spaces", "sql/connectors", "sql/connectors/sc_1/snapshots",
    "sql/snapshots/snap_1", "sql/snapshots/snap_1/profiles/dbo.vw%20A", "sql/proposals", "sql/mapping-sets", "tools", "teams",
    "analytics/settings", "analytics/history", "runs", "runs/run_1", "actions",
  ].map((tail) => P + tail);
  const kept = [
    "me/orchestrator", "me/managed-groups", "me/managed-groups/t/members", "group-managers/t", "me/access/a/b", "me/access/a.b", "me/memory/m1",
    "people", "libraries/b-1", "analytics/alias-suggestions", "analytics/ask", "sql/mapping-sets/ms_1/index", "sql/mapping-sets/ms_1",
    "semantic/overview", "semantic/glossary", "semantic/roles", "semantic/index", "semantic/definitions", "semantic/runs/r1", "overview/",
    "overview/x", "bots", "bots/a.b", "bots/b-1/draft", "bots/b-1/state", "sql/connectors/sc_1", "sql/snapshots/snap_1/profiles", "audit/x",
    "builder-templates", "access-map/apply", "access-map/layout", "access-map/preview", "runs/r/cancel", "tools/t", "teams/t", "", "nothing",
  ].map((tail) => P + tail);

  it("name three groups that read only: GET, no body, a fallback, handed back when need be, private, off unless named", () => {
    for (const name of PLATFORM_READ_GROUPS) {
      expect(group(name)).toMatchObject({ body: "none", fallback: true, defers: true, noStore: true, context: "platform" });
      expect(group(name).always).toBeUndefined();
      expect(activeGroups([]).groups.map((active) => active.name)).not.toContain(name);
    }
    expect([...PLATFORM_READ_GROUPS]).toEqual(["platform-read", "access-map-read", "sqlserver-read"]);
    // Only a group that reads may hand a request back.
    for (const candidate of PYTHON_ROUTE_GROUPS) if (candidate.defers) expect(candidate.body).toBe("none");
  });

  it("forward exactly the served paths, on GET alone", () => {
    const platform = group("platform-read");
    for (const path of served) {
      expect(platform.matches("GET", path), path).toBe(true);
      for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) expect(platform.matches(method, path), `${method} ${path}`).toBe(false);
    }
    for (const path of [...kept, ACCESS_MAP_PATH, "/api/agent-platform", "/api/sqlserver-connections", "/api/internal/platform/mcp"]) {
      expect(platform.matches("GET", path), path).toBe(false);
    }
    const map = group("access-map-read");
    expect(map.matches("GET", ACCESS_MAP_PATH)).toBe(true);
    for (const [method, path] of [["HEAD", ACCESS_MAP_PATH], ["GET", ACCESS_MAP_APPLY_PATH], ["POST", ACCESS_MAP_APPLY_PATH], ["PUT", ACCESS_MAP_LAYOUT_PATH], ["POST", ACCESS_MAP_PATH]] as const) {
      expect(map.matches(method, path), `${method} ${path}`).toBe(false);
    }
    const databases = group("sqlserver-read");
    expect(databases.matches("GET", "/api/sqlserver-connections")).toBe(true);
    for (const [method, path] of [["POST", "/api/sqlserver-connections"], ["HEAD", "/api/sqlserver-connections"], ["GET", "/api/sqlserver-connections/a"], ["GET", "/api/sqlserver-connections/"]] as const) {
      expect(databases.matches(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const signedIn = (id: string, scopes: string[]) => ({ kind: "session", via: "bearer", scopes, session: { id, email: `${id}@clinic.test` } }) as unknown as RequestAuth;

function reads() {
  const fixture = platformFixture();
  const { platform } = fixture;
  const admin: Principal = { workspaceId: platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true };
  platform.sql.saveConnector({ name: "Reporting", slug: "reporting", host: "sql.invalid", database: "d", username: "u", password: "synthetic-password-1" }, admin);
  platform.sql.saveConnector({ name: "Old", slug: "old", host: "sql.invalid", database: "d", username: "u" }, admin);
  platform.actions.saveTool({ name: "Hook", kind: "webhook", url: "https://hooks.example.test/x", signingSecret: "synthetic-signing-secret" }, admin);
  const asked: Array<[string, string]> = [];
  const sources = createPlatformReads({
    platform,
    // A clinic's demoted admin ("gone") keeps the session's scopes and is no admin any more (clinic-principal.ts).
    principalOf: (auth) => auth.kind === "loopback" ? admin
      : { workspaceId: platform.workspaceId, kind: "person", id: auth.session.id, email: `${auth.session.id}@clinic.test`, admin: auth.session.id === "boss" },
    bots: () => [{ id: "b-1", name: "Ada", description: "d" }, { id: "b-2", name: "Own", description: "", hidden: true, defaultBot: { person: "x" } }],
    people: () => [{ key: "owner", email: null, name: "Owner", admin: true }],
    mapPeople: () => [{ email: "a@clinic.test", name: "A", role: "member" }],
    libraries: () => [{ botId: "b-1", name: "Ada", documents: 2 }],
    usable: (principal, botId) => { asked.push([principal.id, botId]); return botId === "b-1"; },
    ownOnly: () => true,
    migration: () => ({ failed: [{ name: "old-file", reason: "unreadable" }] }) as never,
  });
  cleanups.push(() => platform.close());
  return { sources, platform, fixture, asked };
}

describe("what the server tells the app for a platform read", () => {
  it("signs its own view of the reader: the actor, whether the routes count them an admin, own-only work", () => {
    const { sources, platform } = reads();
    expect(sources.context(owner)).toEqual({ workspaceId: platform.workspaceId, isAdmin: true, ownOnly: true,
      principal: { workspaceId: platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true } });
    expect(sources.context(signedIn("boss", ["admin", "client"]))).toMatchObject({ isAdmin: true });
    // Admin scopes alone are not enough: the principal must be an admin now.
    expect(sources.context(signedIn("gone", ["admin", "client"]))).toMatchObject({ isAdmin: false });
    expect(sources.context(signedIn("boss", ["client"]))).toMatchObject({ isAdmin: false });
    expect(sources.context({ kind: "loopback", trust: "service", scopes: ["admin", "client"] } as RequestAuth)).toMatchObject({ isAdmin: false });
  });

  it("answers each fact as the routes read it, and of a stored credential only whether one is there", () => {
    const { sources, platform, fixture, asked } = reads();
    const [old, reporting] = platform.sql.listConnectors();
    const [hook] = platform.actions.listTools();
    const answer = sources.facts(owner, "platform-read", ["bots", "usable", "credentials", "spaceCounts", "people", "libraries", "analyticsDefaults"]);
    expect(answer).toEqual({ facts: {
      bots: [{ id: "b-1", name: "Ada", description: "d" }, { id: "b-2", name: "Own", description: "", hidden: true, isDefault: true }],
      usable: { "b-1": true, "b-2": false },
      credentials: { connectors: { [old!.id]: false, [reporting!.id]: true }, tools: { [hook!.id]: true } },
      spaceCounts: {}, people: [{ key: "owner", email: null, name: "Owner", admin: true }], libraries: [{ botId: "b-1", name: "Ada", documents: 2 }],
      analyticsDefaults: DEFAULT_SETTINGS,
    } });
    expect(asked).toEqual([["owner", "b-1"], ["owner", "b-2"]]);
    // No value and no Vault entry's id is in anything told.
    const text = JSON.stringify([answer, sources.facts(owner, "sqlserver-read", ["credentials", "notMigrated"])]);
    for (const [id, value] of fixture.secrets.values) {
      expect(text).not.toContain(id);
      expect(text).not.toContain(value);
    }
    expect(fixture.secrets.values.size).toBe(2);
    expect(sources.facts(owner, "sqlserver-read", ["notMigrated"])).toEqual({ facts: { notMigrated: ["old-file"] } });
    expect(sources.facts(owner, "access-map-read", ["mapPeople"])).toEqual({ facts: { mapPeople: [{ email: "a@clinic.test", name: "A", role: "member" }] } });
  });

  it("answers a host's rules about items for this reader, and null where it has none", () => {
    const { sources, platform } = reads();
    expect(sources.facts(owner, "platform-read", ["denied", "granted"])).toEqual({ facts: { denied: null, granted: null } });
    const [hook] = platform.actions.listTools();
    const ruled = createPlatformReads({
      platform, principalOf: () => ({ workspaceId: platform.workspaceId, kind: "person", id: "ada", email: "ada@clinic.test", admin: false }),
      bots: () => [], people: () => [], mapPeople: () => [], libraries: () => [],
      denied: (principal, kind) => principal.id === "ada" && kind === "api-tool",
      granted: () => true,
    });
    expect(ruled.facts(signedIn("ada", ["client"]), "platform-read", ["denied", "granted"])).toEqual({ facts: {
      denied: { "knowledge-space": {}, "mapping-set": {}, "api-tool": { [hook!.id]: true } },
      granted: { "knowledge-space": {}, "mapping-set": {} },
    } });
  });

  it("answers a group only its own facts, and a member only what their own reads need", () => {
    const { sources } = reads();
    const all = [...new Set([...PLATFORM_GROUP_FACTS.values()].flatMap((facts) => [...facts]))];
    for (const [name, allowed] of PLATFORM_GROUP_FACTS) {
      for (const fact of [...all, "vault", "secrets"]) {
        expect("facts" in sources.facts(owner, name, [fact]), `${name} ${fact}`).toBe((allowed as ReadonlySet<string>).has(fact));
      }
    }
    expect(sources.facts(owner, "records", ["bots"])).toHaveProperty("refused");
    expect(sources.facts(owner, "access-map-read", ["bots", "people"])).toHaveProperty("refused");
    for (const member of [signedIn("ada", ["client"]), signedIn("gone", ["admin", "client"])]) {
      expect(sources.facts(member, "platform-read", ["bots", "usable", "denied", "granted", "credentials", "spaceCounts"])).toHaveProperty("facts");
      for (const fact of ["people", "libraries", "analyticsDefaults"]) expect(sources.facts(member, "platform-read", [fact]), fact).toHaveProperty("refused");
      for (const fact of ["bots", "mapPeople"]) expect(sources.facts(member, "access-map-read", [fact]), fact).toHaveProperty("refused");
      for (const fact of ["credentials", "notMigrated"]) expect(sources.facts(member, "sqlserver-read", [fact]), fact).toHaveProperty("refused");
    }
  });
});

describe.runIf(posix)("the platform facts question", () => {
  async function subject(sources?: PlatformReadSources) {
    const dir = mkdtempSync("/tmp/omb-pfacts-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const key = randomBytes(32);
    const inflight = new Map<string, InflightRequest>([...PLATFORM_READ_GROUPS, "records", "usage", "traces", "knowledge-read", "knowledge-ask", "announcements"]
      .map((name) => [`rid-${name}`, { auth: owner, path: "/api/agent-platform/overview", group: name }]));
    const asked: Array<[string, readonly string[]]> = [];
    const handlers = {
      knowledge: () => { throw new Error("no Knowledge Base here"); },
      visibility: () => { throw new Error("no view here"); },
      ...(sources === undefined ? { platform: () => ({ context: () => ({}), facts: (_auth: RequestAuth, name: string, want: readonly string[]) => { asked.push([name, want]); return want.includes("refuse") ? { refused: "no" } : { facts: { ok: name } }; } }) } : { platform: () => sources }),
    } as unknown as HostHandlers;
    const host: PythonHost = await startPythonHost({ socketPath: join(dir, "host.sock"), key: () => key, inflight, handlers });
    cleanups.push(() => host.close());
    const ask = (rid: string, path: string, question: unknown) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const body = JSON.stringify(question);
      const header = signHostRequest(key, { rid, nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path, body: Buffer.from(body) });
      const req = request({ socketPath: host.socketPath, path, method: "POST", headers: { [HOST_HEADER]: header } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      });
      req.on("error", reject);
      req.end(body);
    });
    return { ask, asked };
  }

  it("is answered only for a platform read in flight, and those ask nothing else", async () => {
    const { ask, asked } = await subject();
    for (const name of PLATFORM_READ_GROUPS) {
      expect(await ask(`rid-${name}`, "/v1/platform-facts", { want: ["bots"] })).toEqual({ status: 200, body: { ok: name } });
      for (const path of ["/v1/visibility", "/v1/scrub-held", "/v1/usage-facts", "/v1/trace-titles", "/v1/kb-bots", "/v1/kb-store", "/v1/kb-ask-begin"]) {
        expect((await ask(`rid-${name}`, path, { threads: [], bots: [], texts: [], want: [] })).status, `${name} ${path}`).toBe(403);
      }
    }
    for (const name of ["records", "usage", "traces", "knowledge-read", "knowledge-ask", "announcements"]) {
      expect((await ask(`rid-${name}`, "/v1/platform-facts", { want: ["bots"] })).status, name).toBe(403);
    }
    expect((await ask("rid-gone", "/v1/platform-facts", { want: ["bots"] })).status).toBe(401);
    expect(asked.map(([name]) => name)).toEqual([...PLATFORM_READ_GROUPS]);
    expect((await ask("rid-platform-read", "/v1/platform-facts", { want: ["refuse"] })).status).toBe(403);
    for (const want of [undefined, "bots", [1], Array(17).fill("bots")]) expect((await ask("rid-platform-read", "/v1/platform-facts", { want })).status).toBe(400);
  });

  it("carries the real sources' refusals to the app", async () => {
    const { sources } = reads();
    const { ask } = await subject(sources);
    expect((await ask("rid-access-map-read", "/v1/platform-facts", { want: ["credentials"] })).status).toBe(403);
    expect((await ask("rid-access-map-read", "/v1/platform-facts", { want: ["bots"] })).status).toBe(200);
  });
});

describe.runIf(posix)("a request the app hands back", () => {
  async function front(reply: { status?: number; headers: Record<string, string>; body?: string }, groups: PythonRouteGroup[], answering?: () => void) {
    const dir = mkdtempSync("/tmp/omb-pdefer-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "app.sock");
    const app = createServer((req, res) => {
      req.resume();
      req.on("end", () => { answering?.(); res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers }); res.end(reply.body ?? "{}"); });
    });
    const listen = (server: Server, target: string | number) => new Promise<void>((resolve) => (typeof target === "number" ? server.listen(target, "127.0.0.1", () => resolve()) : server.listen(target, () => resolve())));
    await listen(app, socketPath);
    const inflight = new Map<string, InflightRequest>();
    const route = createPythonForwardRoutes({
      sidecar: { status: () => "ready", socketPath: () => socketPath, sign: (claims: PrincipalClaims) => signPrincipal(Buffer.alloc(32, 3), claims) },
      groups, inflight, contexts: { platform: () => ({}) },
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const out = await route({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: owner, json, readBody });
      // The TypeScript handler, as dispatchRoutes would reach it.
      if (out === PASS) json(res, 200, { answeredBy: "typescript", headersSent: false });
    });
    await listen(server, 0);
    for (const one of [app, server]) cleanups.push(() => new Promise<void>((resolve) => { one.closeAllConnections(); one.close(() => resolve()); }));
    const port = (server.address() as AddressInfo).port;
    const call = (method: string, path: string, body?: string) => new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: body ? { "content-type": "application/json" } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });
    return { call, inflight };
  }

  it("is answered by the TypeScript handler, with nothing of the app's reply on it", async () => {
    const { call, inflight } = await front({ headers: { [PYTHON_APP_DEFER_HEADER]: "1", "cache-control": "private, no-store", "content-disposition": "x" } }, [group("platform-read")]);
    const response = await call("GET", "/api/agent-platform/overview");
    expect(JSON.parse(response.text)).toEqual({ answeredBy: "typescript", headersSent: false });
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBeUndefined();
    expect(inflight.size).toBe(0);
  });

  it("is only ever one of a group that says so: any other reply with the header is read as it is", async () => {
    const plain: PythonRouteGroup = { name: "plain", matches: () => true, body: "none", fallback: true, timeoutMs: 2_000 };
    const first = await front({ headers: { [PYTHON_APP_DEFER_HEADER]: "1" }, body: '{"answeredBy":"python"}' }, [plain]);
    expect(JSON.parse((await first.call("GET", "/api/x")).text)).toEqual({ answeredBy: "python" });
    // A request with a body was read: it cannot be handed to the TypeScript handler.
    const write: PythonRouteGroup = { name: "w", matches: () => true, body: "json", fallback: true, timeoutMs: 2_000, defers: true };
    const second = await front({ headers: { [PYTHON_APP_DEFER_HEADER]: "1" }, body: '{"answeredBy":"python"}' }, [write]);
    expect(JSON.parse((await second.call("POST", "/api/x", "{}")).text)).toEqual({ answeredBy: "python" });
    const third = await front({ headers: { [PYTHON_APP_DEFER_HEADER]: "0" }, body: '{"answeredBy":"python"}' }, [group("platform-read")]);
    const answered = await third.call("GET", "/api/agent-platform/overview");
    expect(JSON.parse(answered.text)).toEqual({ answeredBy: "python" });
    // The group's answers are private whichever reply it was.
    expect(answered.headers["cache-control"]).toBe("private, no-store");
  });

  it("is answered by the TypeScript handler when its reply holds a lasting held value's first part, held before or as the app answers (DECISIONS 108)", async () => {
    // The app reads the store as written and holds no value: a text cut at a held value's first part is masked only by
    // this server's own views.
    const held: string[] = [];
    const codes: string[] = [];
    const texts = () => ({ forms: held, codes });
    cleanups.push(addHeldSecretScrubber((text) => maskHeld(text, [texts()]), () => ({ generation: held.length + codes.length, holds: held.length + codes.length > 0, forms: [...held, ...codes] }), texts));
    const python = '{"records":[{"detail":"dddddZq7wXp"}]}';
    const typescript = { answeredBy: "typescript", headersSent: false };
    const { call } = await front({ headers: {}, body: python }, [group("platform-read")]);
    const history = "/api/agent-platform/analytics/history";
    expect((await call("GET", history)).text).toBe(python);
    // Another value, a one-time code, and a value no longer than the part a cut leaves hidden: the app's reply.
    held.push("Other-secret-1", "Zq7wXp");
    codes.push("Zq7wXp42");
    expect((await call("GET", history)).text).toBe(python);
    held.push("Zq7wXpass");
    expect(JSON.parse((await call("GET", history)).text)).toEqual(typescript);
    held.length = 0;
    expect((await call("GET", history)).text).toBe(python);
    // A scrubber that cannot list what it holds: nothing says the app's reply would be the same.
    const unlisted = addHeldSecretScrubber((text) => text);
    expect(JSON.parse((await call("GET", history)).text)).toEqual(typescript);
    unlisted();
    const saved = await front({ headers: {}, body: python }, [group("platform-read")], () => { held.push("Zq7wXpass"); });
    expect(JSON.parse((await saved.call("GET", history)).text)).toEqual(typescript);
    // Only a read that may be handed back.
    held.length = 0;
    const plain: PythonRouteGroup = { name: "plain", matches: () => true, body: "none", fallback: true, timeoutMs: 2_000 };
    const other = await front({ headers: {}, body: python }, [plain], () => { held.push("Zq7wXpass"); });
    expect((await other.call("GET", "/api/x")).text).toBe(python);
  });

  it("keeps the server's own private answer for a reply it cannot read", async () => {
    const { call } = await front({ headers: {}, body: "not json" }, [group("sqlserver-read")]);
    const response = await call("GET", "/api/sqlserver-connections");
    expect([response.status, JSON.parse(response.text), response.headers["cache-control"]]).toEqual([502, { error: PYTHON_APP_BAD_REPLY }, "private, no-store"]);
  });
});
