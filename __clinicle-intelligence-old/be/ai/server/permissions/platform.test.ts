// Clinicle support's fixed role (docs/features/roles-and-access/SPEC-P34.md P3 §3.1, §4 tests 1, 2, 4 to 8): what it
// holds, the only routes it reaches and with which scopes, the gate's and allows' answers for its session, every tool
// refused to it, and no reach for a session that is not a support sign-in's own.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { PYTHON_ROUTE_GROUPS } from "../python-app/groups.ts";
import { servedHereForSupport } from "../routes/platform.ts";
import { PASS, type RouteContext } from "../routes/table.ts";
import { mayUpdateServer } from "../routes/update-check.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { routeSamples } from "../testing/permissions-legacy/route-samples.ts";
import { userError } from "../user-errors.ts";
import ar from "../../../../fe/desktop/src/locales/ar.json" with { type: "json" };
import en from "../../../../fe/desktop/src/locales/en.json" with { type: "json" };
import { DEFAULT_ROUTE_PERMISSION, PERMISSIONS } from "./catalog.ts";
import { PLATFORM_GRANTS, PLATFORM_ROUTES, platformRoute } from "./platform.ts";
import { routeAccess } from "./routes.ts";
import { ACCESS_TOOL_REFUSED } from "./tool-words.ts";

/** One request each PLATFORM_ROUTES entry serves. */
const SAMPLES: Readonly<Record<string, readonly [string, string]>> = {
  "session.view": ["GET", "/api/auth/session"],
  "sign-out": ["POST", "/api/auth/logout"],
  "health.view": ["GET", "/api/health"],
  "edition.view": ["GET", "/api/edition"],
  "brand.view": ["GET", "/api/brand"],
  "own-password": ["POST", "/api/me/password"],
  "licensing.access": ["GET", "/api/licensing/access"], "licensing.view": ["GET", "/api/licensing/history"],
  "licensing.change": ["POST", "/api/licensing/import"],
  "overview.view": ["GET", "/api/platform/overview"],
  "monitoring.view": ["GET", "/api/platform/health"],
  "audit.view": ["GET", "/api/platform/audit"],
  "owner.assign": ["POST", "/api/platform/owner"],
  "password.reset": ["POST", "/api/platform/people/u_AAAAAAAAAAAAAAAA/password-reset"],
  "updates.check": ["GET", "/api/updates/check"],
  "updates.view": ["GET", "/api/updates/server"],
  "updates.run": ["POST", "/api/updates/server"],
  "engines.view": ["GET", "/api/platform/engines"],
  "bots.view": ["GET", "/api/platform/bots"],
  "bots.model": ["PATCH", "/api/platform/bots/x0/model"],
  "people.view": ["GET", "/api/platform/people"],
  "access.catalog": ["GET", "/api/access/catalog"],
  "access.roles": ["GET", "/api/access/roles"],
  "access.person": ["GET", "/api/access/people/u_AAAAAAAAAAAAAAAA"],
  "access-map.view": ["GET", "/api/agent-platform/access-map"],
  "traces.list": ["GET", "/api/usage/traces"],
  "traces.detail": ["GET", "/api/usage/traces/t0"],
};
const CONTENT_PREFIXES = ["conversations.", "documents.", "knowledge.", "clinic-data.", "rooms.", "routines.", "webhooks.", "bot-tools.", "data-sources."];
/** S-1's conversation routes (permissions/routes.ts), the event stream, turn calls and anything that hands out a file. */
const NEVER = [/^\/api\/threads\/[\w-]+(?:\/?$|\/(?:events|evidence|export|job|messages|respond|undo)(?:\/|\.|$))/, /^\/api\/events$/, /^\/api\/internal\//, /\.csv$|export|download/];
const NO_CONTENT = userError("serverError.platform.noContent").error;

describe("Clinicle support's fixed role", () => {
  it("holds no owner-only, content or export key, nor the default route key (test 1)", () => {
    for (const key of PLATFORM_GRANTS) {
      const def = PERMISSIONS.get(key);
      expect([key, def?.ownerOnly, key === DEFAULT_ROUTE_PERMISSION]).toEqual([key, undefined, false]);
      expect([key, CONTENT_PREFIXES.some((prefix) => key.startsWith(prefix)) || key.endsWith(".export")]).toEqual([key, false]);
    }
  });

  it("reaches each route by a key it holds or by being signed in (test 1)", () => {
    for (const route of PLATFORM_ROUTES) expect([route.id, route.need === "self" || PLATFORM_GRANTS.includes(route.need)]).toEqual([route.id, true]);
  });

  it("has an English and an Arabic line for every action the support log can show (P3 test 25)", () => {
    const logged = [...PLATFORM_ROUTES.filter((route) => route.log !== false).map((route) => route.id), "refused"];
    for (const [name, pack] of [["en", en], ["ar", ar]] as const) {
      expect(logged.filter((id) => !(`supportLog.action.${id}` in pack)), name).toEqual([]);
    }
  });

  it("has one sample per route, each answered by its own route, none a content, conversation, event, turn or file route (test 2)", () => {
    expect(PLATFORM_ROUTES.map((route) => route.id)).toEqual(Object.keys(SAMPLES));
    for (const [id, [method, path]] of Object.entries(SAMPLES)) {
      expect([id, platformRoute(method, path)?.id]).toEqual([id, id]);
      expect([id, routeAccess(method, path, {})?.content]).toEqual([id, undefined]);
      expect([id, NEVER.filter((pattern) => pattern.test(path)).map(String)]).toEqual([id, []]);
    }
    expect(platformRoute("get", "/api/health")?.id).toBe("health.view");
    expect(platformRoute("POST", "/api/health")).toBeNull();
    expect(platformRoute("POST", "/api/platform/people/u_AAAAAAAAAAAAAAAA/password-reset/x")).toBeNull();
    // A role's own reads only: never its people or history, nor a person's page under another verb (P3-2).
    for (const path of ["/api/access/roles/admin", "/api/access/roles/platform", "/api/access/roles/r_AAAAAAAAAAAAAAAA"]) expect([path, platformRoute("GET", path)?.id]).toEqual([path, "access.roles"]);
    for (const [method, path] of [["GET", "/api/access/roles/admin/people"], ["GET", "/api/access/roles/r_AAAAAAAAAAAAAAAA/history"], ["GET", "/api/access/roles/x0"],
      ["GET", "/api/access/me"], ["PATCH", "/api/access/people/u_AAAAAAAAAAAAAAAA"], ["POST", "/api/access/people/bulk"], ["PATCH", "/api/access/roles/admin"],
      ["POST", "/api/agent-platform/access-map/apply"], ["GET", "/api/usage"], ["GET", "/api/usage.csv"], ["PATCH", "/api/bots/x0/model"]]) {
      expect([method, path, platformRoute(method!, path!)]).toEqual([method, path, null]);
    }
  });
});

describe("support's requests and the Python app", () => {
  it("are answered here, where support is redacted for, never forwarded; each route the app could serve still has this server's handler", async () => {
    const forwarded: string[] = [];
    const python = servedHereForSupport(async (ctx) => void forwarded.push(ctx.path), (auth) => auth.kind === "session" && auth.session.id === "s-support");
    const ctx = (id: string, path: string) => ({ path, auth: { kind: "session", session: { id } } }) as unknown as RouteContext;
    for (const [method, path] of Object.values(SAMPLES)) {
      expect(await python(ctx("s-support", path))).toBe(PASS);
      // A group without fallback would leave the request to nobody here.
      expect([path, PYTHON_ROUTE_GROUPS.filter((group) => group.matches(method, path) && !group.fallback).map((group) => group.name)]).toEqual([path, []]);
    }
    expect(forwarded).toEqual([]);
    expect(await python(ctx("s-owner", "/api/usage/traces"))).toBeUndefined();
    expect(forwarded).toEqual(["/api/usage/traces"]);
  });
});

let dir: string;
let people: PeopleStore;
let host: PeopleHost;
const who: Record<"owner" | "nurse" | "support", Person> = {} as never;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-platform-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  who.owner = people.create({ email: "owner@clinic.example", role: "owner" });
  who.nurse = people.create({ email: "nurse@clinic.example", role: "staff" });
  who.support = people.create({ email: "support@clinicle.example", role: "platform" });
  people.setMeta("migrated_at", "1");
  host = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false });
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

/** A support sign-in's session: its role's scopes, no email (routes/password-sign-in.ts personSession). */
const supportSession = (more: Partial<SessionRecord> = {}): SessionRecord => ({
  id: "s-support", tokenHash: "0".repeat(64), label: "Browser", scopes: scopesOf("platform"), createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, userId: `${PERSON_SESSION_PREFIX}${who.support.id}`, ...more,
});
/** resolveRequestAuth as index.ts wires it: platformRefusal, then the gate and its allows. */
const request = (session: SessionRecord, method: string, path: string) => {
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_platform" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, {
    sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"), features: { pythonApp: true, sharedComputers: true },
    restricted: (one, m, p) => host.platformRefusal(one, m, p), access: host.routeAccess, allows: host.allows,
  });
};

describe("a support session at the gate", () => {
  it("is refused every sampled route PLATFORM_ROUTES does not list, with today's sentence (test 4)", () => {
    const samples = routeSamples().filter(({ method, path }) => platformRoute(method, path) === null);
    expect(samples.map(({ method, path }) => `${method} ${path}`)).toEqual(expect.arrayContaining([
      "GET /api/bots/x0/browser/stream", "GET /api/usb-phones/x0/stream", "GET /api/features/notes", "GET /api/events", "GET /api/admin-activity",
    ]));
    const differ: string[] = [];
    for (const { method, path } of samples) {
      const { auth, status, error } = request(supportSession(), method, path);
      if (auth || status !== 403 || error !== NO_CONTENT) differ.push(`${method} ${path}: ${status} ${error}`);
    }
    expect(differ).toEqual([]);
  });

  it("runs with the admin scope only on an admin route (test 5)", () => {
    for (const route of PLATFORM_ROUTES) {
      const [method, path] = SAMPLES[route.id]!;
      expect([route.id, request(supportSession(), method, path).auth?.scopes]).toEqual([route.id, route.admin ? ["admin", "client"] : ["client"]]);
    }
    expect(mayUpdateServer(request(supportSession(), "POST", "/api/updates/server").auth!)).toBe(true);
    expect(mayUpdateServer(request(supportSession(), "GET", "/api/platform/overview").auth!)).toBe(false);
    expect(host.routeAccess(supportSession(), "GET", "/api/admin-activity", {})).toEqual({ kind: "refuse", status: 403, code: "permission_denied" });
  });

  it("holds PLATFORM_GRANTS and nothing else (test 6)", () => {
    const auth = request(supportSession(), "GET", "/api/platform/overview").auth as RequestAuth;
    const held = (key: Parameters<PeopleHost["allows"]>[1]) => host.allows(auth, key, undefined, () => true);
    for (const key of PLATFORM_GRANTS) expect([key, held(key)]).toEqual([key, true]);
    for (const key of ["bots.edit", "access.edit", "owner-ownership.edit", DEFAULT_ROUTE_PERMISSION] as const) expect([key, held(key)]).toEqual([key, false]);
  });

  it("gives no platform reach to a removed account's session, a script token, a move-in or other scopes (test 8)", () => {
    for (const [name, session] of [
      ["script token", supportSession({ token: true })],
      ["move-in", supportSession({ moveIn: "x0" })],
      ["admin scopes", supportSession({ scopes: ["admin", "client"] })],
    ] as const) {
      expect([name, host.routeAccess(session, "GET", "/api/platform/overview", {})]).toEqual([name, { kind: "legacy" }]);
      for (const path of ["/api/updates/check", "/api/updates/server"]) {
        const { auth, status } = request(session, "GET", path);
        expect([name, path, auth?.scopes.includes("admin") ?? false, status]).toEqual([name, path, false, 403]);
      }
    }
    people.removePlatform(who.support.id);
    for (const [id, [method, path]] of Object.entries(SAMPLES)) {
      const { auth, status, error } = request(supportSession(), method, path);
      expect([id, auth, status, error]).toEqual([id, null, 403, NO_CONTENT]);
    }
  });
});

describe("a support account's tool calls", () => {
  it("are refused every tool, its row there or removed; a key nobody has keeps today's rule (test 7)", () => {
    const support = personKey({ id: "", email: who.support.email });
    for (const key of ["bots.use", "documents.create", "clinic-data.use"] as const) expect([key, host.toolRefusal(support, key)]).toEqual([key, ACCESS_TOOL_REFUSED]);
    expect(host.toolRefusal(personKey({ id: "", email: who.nurse.email }), "documents.create")).toBeNull();
    people.removePlatform(who.support.id);
    expect(host.toolRefusal(support, "bots.use")).toBe(ACCESS_TOOL_REFUSED);
    expect(host.toolRefusal(personKey({ id: "", email: "nobody@clinic.example" }), "bots.use")).toBeNull();
  });

  it("are refused after a restart once the row is gone, and for an account the command line added and removed unseen (test 7)", () => {
    const support = personKey({ id: "", email: who.support.email });
    const cli = createPeopleStore(join(dir, PEOPLE_FILE));
    try {
      const unseen = cli.create({ email: "unseen@clinicle.example", role: "platform" });
      cli.removePlatform(unseen.id);
      cli.removePlatform(who.support.id);
    } finally {
      cli.close();
    }
    const restarted = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false });
    expect(restarted.toolRefusal(support, "bots.use")).toBe(ACCESS_TOOL_REFUSED);
    expect(restarted.toolRefusal(personKey({ id: "", email: "unseen@clinicle.example" }), "bots.use")).toBe(ACCESS_TOOL_REFUSED);
    expect(restarted.toolRefusal(personKey({ id: "", email: who.nurse.email }), "documents.create")).toBeNull();
  });
});
