import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { ACCESS_MAP_APPLY_PATH, ACCESS_MAP_LAYOUT_PATH, ACCESS_MAP_PATH, ACCESS_MAP_PREVIEW_PATH, type AccessMapPerson, type AccessMapView } from "../../shared/access-map.ts";
import { platformFixture } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createAccessMapRoutes } from "./access-map.ts";
import { PASS } from "./table.ts";

const session = (scopes: Array<"admin" | "client">, email: string): RequestAuth => ({
  kind: "session", via: "cookie", scopes,
  session: { id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email },
});
const ADMIN = session(["admin", "client"], "admin@clinic.test");
const MEMBER = session(["client"], "bob@clinic.test");
/** Clinicle support as the gate passes it to the map's read (SPEC-P34 P3 §3.3: admin scope, no email); its principal is nobody. */
const SUPPORT: RequestAuth = { kind: "session", via: "cookie", scopes: ["admin", "client"],
  session: { id: "s-support", tokenHash: "x".repeat(64), label: "support", scopes: ["client"], createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000 } };

const PEOPLE: AccessMapPerson[] = [
  { email: "owner", name: "This computer's owner", role: "owner" },
  { email: "admin@clinic.test", name: "Ada", role: "admin" },
  { email: "bob@clinic.test", name: "Bob", role: "member" },
];

function harness() {
  const fixture = platformFixture();
  const extra = [
    { id: "own-bot", name: "Bob's own", description: "", defaultBot: { person: "bob@clinic.test" } },
    { id: "secret", name: "Hidden", description: "", hidden: true },
  ];
  const principalOf = (auth: RequestAuth): Principal => auth === SUPPORT ? { workspaceId: fixture.workspaceId, kind: "system", id: "system:platform", email: null, admin: false }
    : auth.kind === "session" ? { workspaceId: fixture.workspaceId, kind: "person", id: `p_${auth.session.email}`, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
    : fixture.people.owner;
  const routes = createAccessMapRoutes({ platform: fixture.platform, principalOf, bots: () => [...fixture.bots.values(), ...extra], people: () => PEOPLE, isPlatform: (auth) => auth === SUPPORT });
  async function request(auth: RequestAuth, method: string, path: string, body?: unknown) {
    let status = 0;
    let answer: unknown;
    const headers = new Map<string, string>();
    const res = { setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); }, headersSent: false, writableEnded: false } as unknown as ServerResponse;
    const out = await routes({
      req: {} as IncomingMessage, res, url: new URL(`http://127.0.0.1${path}`), path, method, auth,
      json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
      readBody: (async () => body) as never,
    });
    return { status, answer: answer as Record<string, unknown>, headers, passed: out === PASS };
  }
  return { fixture, routes, request };
}

describe("the Access Map routes", () => {
  it("are admin-only under the server's default deny", () => {
    for (const [method, path] of [["GET", ACCESS_MAP_PATH], ["POST", ACCESS_MAP_APPLY_PATH], ["PUT", ACCESS_MAP_LAYOUT_PATH]] as const) {
      expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
    }
  });

  it("refuse a member session on every route and change nothing", async () => {
    const { fixture, request } = harness();
    fixture.publish("dosage", () => undefined);
    const admin = await request(ADMIN, "GET", ACCESS_MAP_PATH);
    const revision = (admin.answer as unknown as AccessMapView).revision;
    for (const [method, path, body] of [
      ["GET", ACCESS_MAP_PATH, undefined],
      ["POST", ACCESS_MAP_APPLY_PATH, { revision, changes: [{ kind: "grant", botId: "dosage", target: { kind: "everyone" } }] }],
      ["PUT", ACCESS_MAP_LAYOUT_PATH, { nodes: { everyone: { x: 1, y: 1 } } }],
      ["DELETE", ACCESS_MAP_PATH, undefined],
    ] as const) {
      const answer = await request(MEMBER, method, path, body);
      expect(answer.status, `${method} ${path}`).toBe(403);
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(fixture.platform.registry.versions("dosage")).toHaveLength(1);
    expect((await request(ADMIN, "GET", ACCESS_MAP_PATH)).answer).toEqual(admin.answer);
    expect(fixture.platform.audit.list({ action: "api.refused" })).toHaveLength(4);
    expect(fixture.platform.audit.list({ action: "access_map.apply" })).toEqual([]);
  });

  it("let Clinicle support read the map and change nothing (SPEC-P34 P3 test 10)", async () => {
    const { fixture, request } = harness();
    fixture.publish("dosage", () => undefined);
    const read = await request(SUPPORT, "GET", ACCESS_MAP_PATH);
    expect(read.status).toBe(200);
    const admin = (await request(ADMIN, "GET", ACCESS_MAP_PATH)).answer as unknown as AccessMapView;
    expect(read.answer).toEqual({ ...admin, bots: admin.bots.map((bot) => ({ ...bot, description: "" })), teams: admin.teams.map((team) => ({ ...team, description: "" })) });
    const revision = (read.answer as unknown as AccessMapView).revision;
    for (const [method, path, body] of [
      ["POST", ACCESS_MAP_APPLY_PATH, { revision, changes: [{ kind: "grant", botId: "dosage", target: { kind: "everyone" } }] }],
      ["PUT", ACCESS_MAP_LAYOUT_PATH, { nodes: { everyone: { x: 1, y: 1 } } }],
    ] as const) expect([method, (await request(SUPPORT, method, path, body)).status]).toEqual([method, 403]);
    expect(fixture.platform.registry.versions("dosage")).toHaveLength(1);
    expect(fixture.platform.audit.list({ action: "access_map.apply" })).toEqual([]);
  });

  it("give Clinicle support no bot's or team's description, the clinic's own words (SPEC-P34 P3 §3.3)", async () => {
    const { fixture, request } = harness();
    fixture.publish("dosage", () => undefined);
    fixture.bots.set("dosage", { id: "dosage", name: "Dosage", description: "Follows up CANARY-patient" });
    fixture.platform.teams.save({ name: "Ops", members: ["bob@clinic.test"], description: "CANARY-team" }, fixture.people.admin);
    const admin = (await request(ADMIN, "GET", ACCESS_MAP_PATH)).answer as unknown as AccessMapView;
    expect(JSON.stringify(admin)).toMatch(/CANARY-patient[\s\S]*CANARY-team|CANARY-team[\s\S]*CANARY-patient/);
    const read = await request(SUPPORT, "GET", ACCESS_MAP_PATH);
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.answer)).not.toMatch(/CANARY-/);
    expect(read.answer).toEqual({ ...admin, bots: admin.bots.map((bot) => ({ ...bot, description: "" })), teams: admin.teams.map((team) => ({ ...team, description: "" })) });
  });

  it("show the bots an admin manages, without hidden bots or people's own bots, and people with their roles", async () => {
    const { fixture, request } = harness();
    fixture.addBot("dosage", "Dosage");
    const { answer, headers } = await request(ADMIN, "GET", ACCESS_MAP_PATH);
    const view = answer as unknown as AccessMapView;
    expect(view.bots.map(({ id }) => id)).toEqual(["dosage"]);
    expect(view.people).toEqual([
      { email: "owner", name: "This computer's owner", role: "owner" },
      { email: "admin@clinic.test", name: "Ada", role: "admin" },
      { email: "bob@clinic.test", name: "Bob", role: "member" },
    ]);
    expect(headers.get("cache-control")).toBe("private, no-store");
  });

  it("answer a stale revision with 409 and the current map, and a bad change with 400 and its index", async () => {
    const { fixture, request } = harness();
    fixture.publish("dosage", () => undefined);
    const stale = await request(ADMIN, "POST", ACCESS_MAP_APPLY_PATH, { revision: "old", changes: [] });
    expect(stale.status).toBe(409);
    expect(stale.answer.view).toEqual((await request(ADMIN, "GET", ACCESS_MAP_PATH)).answer);
    const revision = (stale.answer.view as AccessMapView).revision;
    const bad = await request(ADMIN, "POST", ACCESS_MAP_APPLY_PATH, { revision, changes: [
      { kind: "grant", botId: "dosage", target: { kind: "everyone" } },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "team_missing" } },
    ] });
    expect(bad).toMatchObject({ status: 400, answer: { index: 1, error: "Group team_missing does not exist." } });
    expect(fixture.platform.registry.versions("dosage")).toHaveLength(1);
    expect((await request(ADMIN, "PUT", ACCESS_MAP_LAYOUT_PATH, { nodes: { everyone: { x: "far", y: 0 } } })).status).toBe(400);
    expect((await request(ADMIN, "POST", ACCESS_MAP_PATH, {})).status).toBe(405);
  });

  it("leave other paths, including the preview, to the routes after them", async () => {
    const { request } = harness();
    for (const path of [ACCESS_MAP_PREVIEW_PATH, "/api/agent-platform/overview", `${ACCESS_MAP_PATH}/`]) {
      expect((await request(ADMIN, "POST", path, {})).passed, path).toBe(true);
      expect((await request(MEMBER, "GET", path)).passed, path).toBe(true);
    }
  });
});

describe("the Access Map over HTTP", () => {
  let server: Server | null = null;
  afterEach(() => new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); }));

  it("loads the map, publishes a batch and saves the layout through the real route module", async () => {
    const { fixture, routes } = harness();
    fixture.publish("dosage", () => undefined);
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers["x-test-role"] === "member" ? MEMBER : ADMIN;
      void routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }).then((out) => {
        if (out === PASS) json(res, 404, { error: "not this module" });
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });

    const loaded = await call("GET", ACCESS_MAP_PATH);
    expect(loaded.status).toBe(200);
    expect(loaded.headers.get("cache-control")).toBe("private, no-store");
    const view = await loaded.json() as AccessMapView;

    const applied = await call("POST", ACCESS_MAP_APPLY_PATH, { revision: view.revision, changes: [
      { kind: "createTeam", teamId: "new:pharmacy", name: "Pharmacy", color: "green", description: "" },
      { kind: "addMember", teamId: "new:pharmacy", email: "bob@clinic.test" },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "new:pharmacy" } },
    ] });
    expect(applied.status).toBe(200);
    const result = await applied.json() as { view: AccessMapView; published: unknown[]; createdTeams: Record<string, string> };
    const team = result.createdTeams["new:pharmacy"]!;
    expect(result.published).toEqual([{ botId: "dosage", version: 2 }]);
    expect(result.view.bots.find(({ id }) => id === "dosage")?.access).toEqual({ everyone: false, teams: [team], people: [] });
    expect(fixture.platform.authorizer.invokable(fixture.people.bob, "dosage")).toBe(true);

    const replay = await call("POST", ACCESS_MAP_APPLY_PATH, { revision: view.revision, changes: [] });
    expect(replay.status).toBe(409);
    expect(((await replay.json()) as { view: AccessMapView }).view.revision).toBe(result.view.revision);

    const layout = await call("PUT", ACCESS_MAP_LAYOUT_PATH, { nodes: { [`team:${team}`]: { x: 120, y: 80 } } });
    expect(layout.status).toBe(200);
    expect(((await layout.json()) as AccessMapView).layout).toEqual({ [`team:${team}`]: { x: 120, y: 80 } });

    expect((await call("POST", ACCESS_MAP_APPLY_PATH, "{not json")).status).toBe(400);
    expect((await call("GET", ACCESS_MAP_PATH, undefined, { "x-test-role": "member" })).status).toBe(403);
    expect((await call("GET", ACCESS_MAP_PREVIEW_PATH)).status).toBe(404);
  });
});
