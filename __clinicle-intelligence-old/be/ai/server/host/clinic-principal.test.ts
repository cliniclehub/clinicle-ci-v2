import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GROUP_MANAGERS_PATH, MANAGED_GROUPS_PATH } from "../../shared/group-managers.ts";
import type { SignInAllowList } from "../account-signin.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, type PeopleStore, type Person } from "../people-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Scope } from "../sessions.ts";
import type { RouteHandler } from "../routes/table.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createAgentPlatformHost } from "./agent-platform-host.ts";
import { CLINIC_REFUSED, clinicBotUse, clinicPrincipals, viewerOfPrincipal } from "./clinic-principal.ts";
import { createPeopleHost, type PeopleHost } from "./people-host.ts";

// The platform's workspace id is the id people.db carries (one clinic per process, SPEC-P6 S6-7); set with the store.
let WS: string;
let dir: string;
let people: PeopleStore;
let list: SignInAllowList;
let excluded: boolean;
let peopleHost: PeopleHost;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-clinic-principal-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  WS = people.workspaceId;
  people.setMeta("migrated_at", "2026-11-18T00:00:00.000Z");
  list = { admins: [], members: [] };
  excluded = false;
  peopleHost = createPeopleHost({ people, signInList: () => list, excluded: () => excluded });
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person, extra: Record<string, unknown> = {}): RequestAuth => {
  const scopes: Scope[] = person.role === "owner" || person.role === "admin" ? ["admin", "client"] : ["client"];
  return { kind: "session", via: "cookie", scopes, session: {
    id: `s-${person.id}`, tokenHash: "x".repeat(64), label: person.email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000,
    userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }), ...extra,
  } } as RequestAuth;
};
const keyOf = (email: string) => personKey({ id: "", email });

function clinic() {
  const owner = people.create({ email: "olive@clinic.test", name: "Olive Owner", role: "owner" });
  const admin = people.create({ email: "adam@clinic.test", name: "Adam Admin", role: "admin" });
  const staff = people.create({ email: "sara@clinic.test", name: "Sara Staff", role: "staff" });
  const gone = people.create({ email: "dina@clinic.test", name: "Dina Disabled", role: "admin" });
  people.update(gone.id, { status: "disabled" });
  const support = people.create({ email: "support@clinicle.test", name: "Support", role: "platform" });
  return { owner, admin, staff, gone, support };
}

describe("clinicPrincipals: people.db is the platform's identity (R1)", () => {
  it("S6-7: a platform workspace that is not people.db's makes every person nobody, and says so once", () => {
    const { owner, admin } = clinic();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const source = clinicPrincipals(peopleHost, people);
      for (const person of [owner, admin]) {
        expect(source.principalOf(sessionOf(person), "ws_elsewhere")).toEqual({ workspaceId: "ws_elsewhere", kind: "system", id: "system:inactive", email: null, admin: false });
      }
      expect(source.personFor(keyOf(admin.email), "ws_elsewhere")).toMatchObject({ kind: "system", id: "system:inactive" });
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]![0])).toContain(`people.db belongs to ${WS} but agent-platform.db to ws_elsewhere`);
      expect(source.principalOf(sessionOf(owner), WS)).toMatchObject({ kind: "person", admin: true });
    } finally {
      error.mockRestore();
    }
  });

  it("makes the owner the platform and organization owner, an admin an admin, and staff a person without admin", () => {
    const { owner, admin, staff } = clinic();
    const source = clinicPrincipals(peopleHost, people);
    expect(source.principalOf(sessionOf(owner), WS)).toEqual({ workspaceId: WS, kind: "person", id: keyOf(owner.email), email: owner.email, admin: true, platformOwner: true, organizationOwner: true });
    expect(source.principalOf(sessionOf(admin), WS)).toEqual({ workspaceId: WS, kind: "person", id: keyOf(admin.email), email: admin.email, admin: true });
    expect(source.principalOf(sessionOf(staff), WS)).toEqual({ workspaceId: WS, kind: "person", id: keyOf(staff.email), email: staff.email, admin: false });
    // The key is the one conversation_people and memory ownership use (personKey of the session).
    expect(source.principalOf(sessionOf(staff), WS)!.id).toBe(personKey((sessionOf(staff) as { session: { id: string; email?: string } }).session));
    // A script token or a move-in never holds the owner's powers.
    expect(source.principalOf(sessionOf(owner, { token: true }), WS)).not.toHaveProperty("platformOwner");
  });

  it("gives an admin the owner's powers while the clinic has no owner", () => {
    const admin = people.create({ email: "adam@clinic.test", role: "admin" });
    people.create({ email: "sara@clinic.test", role: "staff" });
    expect(clinicPrincipals(peopleHost, people).principalOf(sessionOf(admin), WS)).toMatchObject({ admin: true, platformOwner: true, organizationOwner: true });
  });

  it("makes a disabled account, a person session whose row is gone and Clinicle support nobody", () => {
    const { gone, support } = clinic();
    const source = clinicPrincipals(peopleHost, people);
    expect(source.principalOf(sessionOf(gone), WS)).toEqual({ workspaceId: WS, kind: "system", id: "system:inactive", email: null, admin: false });
    expect(source.principalOf(sessionOf({ ...gone, id: "u_missing" }, { email: "ghost@clinic.test" }), WS)).toMatchObject({ id: "system:inactive", admin: false });
    expect(source.principalOf(sessionOf(support), WS)).toEqual({ workspaceId: WS, kind: "system", id: "system:platform", email: null, admin: false });
    people.removePlatform(support.id);
    expect(source.principalOf(sessionOf(support), WS)).toMatchObject({ kind: "system", admin: false });
  });

  it("finds a turn's requester by key: active accounts only, a disabled list admin included", () => {
    const { admin, staff, gone } = clinic();
    list = { admins: [gone.email], members: [] };
    const source = clinicPrincipals(peopleHost, people);
    expect(source.personFor(keyOf(admin.email), WS)).toEqual({ workspaceId: WS, kind: "person", id: keyOf(admin.email), email: admin.email, admin: true });
    expect(source.personFor(keyOf(staff.email), WS)).toMatchObject({ email: staff.email, admin: false });
    expect(source.personFor(keyOf(gone.email), WS)).toEqual({ workspaceId: WS, kind: "system", id: "system:inactive", email: null, admin: false });
    expect(source.personFor("p_nobodyknowsthiskey000", WS)).toMatchObject({ kind: "system", admin: false });
  });

  it("lists the active owner, admin and staff rows only", () => {
    clinic();
    expect(clinicPrincipals(peopleHost, people).directory()).toEqual([
      { email: "adam@clinic.test", name: "Adam Admin", role: "admin" },
      { email: "olive@clinic.test", name: "Olive Owner", role: "owner" },
      { email: "sara@clinic.test", name: "Sara Staff", role: "member" },
    ]);
  });

  it("has no say where people are not accounts, nor for a loopback caller", () => {
    const { owner } = clinic();
    excluded = true;
    peopleHost = createPeopleHost({ people, signInList: () => list, excluded: () => excluded });
    expect(clinicPrincipals(peopleHost, people).principalOf(sessionOf(owner), WS)).toBeNull();
    expect(clinicPrincipals(createPeopleHost({ people, signInList: () => list, excluded: () => false }), people, { teamCloud: true }).active()).toBe(false);
    expect(clinicPrincipals(createPeopleHost({ people, signInList: () => list, excluded: () => false }), people).principalOf({ kind: "loopback", scopes: ["admin", "client"] }, WS)).toBeNull();
  });

  it("has no say on a server whose people.db holds no one yet (its owner at this computer)", () => {
    expect(clinicPrincipals(peopleHost, people).active()).toBe(false);
    people.create({ email: "olive@clinic.test", role: "owner" });
    expect(clinicPrincipals(peopleHost, people).active()).toBe(true);
  });
});

describe("clinicPrincipals fails closed wherever our walls apply", () => {
  const emailSession = (email: string, scopes: Scope[] = ["client"], extra: Record<string, unknown> = {}): RequestAuth => ({ kind: "session", via: "cookie", scopes, session: {
    id: `s-${email}`, tokenHash: "x".repeat(64), label: email, scopes, createdAt: 0, lastSeenAt: 0, expiresAt: Date.now() + 60_000, email, ...extra,
  } } as RequestAuth);

  it("is active on a migrated server shared only through an @domain list, where everyone without a row is nobody", () => {
    list = { admins: [], members: ["@clinic.test"] };
    const source = clinicPrincipals(peopleHost, people);
    expect(peopleHost.hasAccounts()).toBe(false);
    expect(source.active()).toBe(true);
    expect(source.guarded()).toBe(true);
    expect(source.principalOf(emailSession("walk-in@clinic.test"), WS)).toEqual({ workspaceId: WS, kind: "system", id: "system:inactive", email: null, admin: false });
    expect(source.personFor(keyOf("walk-in@clinic.test"), WS)).toMatchObject({ id: "system:inactive" });
    expect(source.principalOf({ kind: "loopback", scopes: ["admin", "client"] }, WS)).toBeNull();
  });

  it("treats a session through an @domain entry with no row as nobody, and a named list address as the turn sees it", () => {
    people.create({ email: "olive@clinic.test", role: "owner" });
    list = { admins: ["named@clinic.test", "@clinic.test"], members: [] };
    const source = clinicPrincipals(peopleHost, people);
    expect(source.principalOf(emailSession("walk-in@clinic.test", ["admin", "client"]), WS)).toMatchObject({ kind: "system", id: "system:inactive", admin: false });
    const named = source.principalOf(emailSession("named@clinic.test", ["admin", "client"]), WS);
    expect(named).toEqual(source.personFor(keyOf("named@clinic.test"), WS));
    expect(named).toEqual({ workspaceId: WS, kind: "person", id: keyOf("named@clinic.test"), email: "named@clinic.test", admin: true });
  });

  it("keeps walls, own-only work, the ignored environment owner and group managers off on a shared server whose migration was skipped", async () => {
    people.close();
    people = createPeopleStore(join(dir, "unmigrated.db"), { now: () => 1_000 });
    list = { admins: ["adam@clinic.test"], members: ["@clinic.test"] };
    peopleHost = createPeopleHost({ people, signInList: () => list, excluded: () => false });
    const source = clinicPrincipals(peopleHost, people);
    expect(peopleHost.clinicShared()).toBe(true);
    expect(source.active()).toBe(false);
    expect(source.guarded()).toBe(true);
    const use = clinicBotUse({ active: source.guarded, perPerson: () => true, level: () => "none" });
    expect(use({ workspaceId: WS, kind: "person", id: keyOf("sara@clinic.test"), email: "sara@clinic.test", admin: false }, "walled")).toBe(false);
    // Beside people.db, so the platform takes its organisation id (SPEC-P6 S6-7).
    const dataDir = dir;
    const host = createAgentPlatformHost({
      dataDir, bots: () => [], bot: () => null, knowledge: createKnowledgeStore(dataDir),
      vault: { saveSecret: () => { throw new Error("no secrets"); }, secret: () => null, removeSecret: () => false },
      teamPeople: () => null, sessions: () => [], signIn: () => list, sessionLive: () => true, shared: () => peopleHost.clinicShared(),
      provenPerson: () => null, messagesFor: () => [], clinic: source, platformOwnerEmail: "adam@clinic.test",
    });
    expect(host.principalOf(emailSession("adam@clinic.test", ["admin", "client"], { membershipAuthority: "portal" }))).not.toHaveProperty("platformOwner");
    let status = 0;
    await host.groupManagerRoutes({
      req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${GROUP_MANAGERS_PATH}/team_1`), path: `${GROUP_MANAGERS_PATH}/team_1`,
      method: "GET", auth: emailSession("adam@clinic.test", ["admin", "client"]), json: ((_res: ServerResponse, code: number) => { status = code; }) as never, readBody: (async () => undefined) as never,
    });
    expect(status).toBe(403);
    host.platform.close();
  });
});

describe("clinicBotUse: our visibility AND the audience (R3)", () => {
  const person = (email: string, admin = false) => ({ workspaceId: WS, kind: "person" as const, id: keyOf(email), email, admin });
  it("lets through only who may chat with the bot here, refuses nobody, and leaves unproven turns to the audience", () => {
    const seen: unknown[] = [];
    const use = clinicBotUse({ active: () => true, perPerson: () => true, level: (viewer, botId) => { seen.push(viewer); return botId === "walled" ? "none" : botId === "peek" ? "view" : "chat"; } });
    expect(use(person("sara@clinic.test"), "walled")).toBe(false);
    expect(use(person("sara@clinic.test"), "peek")).toBe(false);
    expect(use(person("sara@clinic.test"), "general")).toBe(true);
    expect(seen[0]).toEqual({ kind: "member", email: "sara@clinic.test", person: keyOf("sara@clinic.test") });
    for (const id of CLINIC_REFUSED) expect(use({ workspaceId: WS, kind: "system", id, email: null, admin: false }, "general")).toBe(false);
    expect(use({ workspaceId: WS, kind: "system", id: "system:unproven", email: null, admin: false }, "general")).toBe(true);
    expect(clinicBotUse({ active: () => false, perPerson: () => true, level: () => "none" })(person("sara@clinic.test"), "walled")).toBe(true);
  });

  it("makes an admin the same viewer as their own session", () => {
    expect(viewerOfPrincipal(person("adam@clinic.test", true), true)).toEqual({ kind: "all", email: "adam@clinic.test", person: keyOf("adam@clinic.test") });
    expect(viewerOfPrincipal(person("adam@clinic.test", true), false)).toEqual({ kind: "all" });
    expect(viewerOfPrincipal(person("sara@clinic.test"), false)).toEqual({ kind: "member", email: "sara@clinic.test" });
  });
});

describe("the agent platform host on a clinic server", () => {
  function hostFor(options: { platformOwnerEmail?: string } = {}) {
    // Beside people.db, so the platform takes its organisation id (SPEC-P6 S6-7).
    const dataDir = dir;
    const proven: { key: string | null } = { key: null };
    const host = createAgentPlatformHost({
      dataDir, bots: () => [], bot: () => null, knowledge: createKnowledgeStore(dataDir),
      vault: { saveSecret: () => { throw new Error("no secrets"); }, secret: () => null, removeSecret: () => false },
      teamPeople: () => null,
      // Main's other sources name people the clinic does not have, or no longer has: none of them may count.
      sessions: () => [{ email: "dina@clinic.test", scopes: ["admin", "client"] }, { email: "stale@clinic.test", scopes: ["client"] }],
      signIn: () => ({ admins: ["listed@clinic.test"], members: [] }),
      sessionLive: () => true,
      shared: () => peopleHost.clinicShared(),
      provenPerson: () => proven.key,
      messagesFor: () => [],
      clinic: clinicPrincipals(peopleHost, people),
      ...(options.platformOwnerEmail ? { platformOwnerEmail: options.platformOwnerEmail } : {}),
    });
    async function call(routes: RouteHandler, auth: RequestAuth, method: string, path: string, body?: unknown) {
      let status = 0;
      let answer: unknown;
      await routes({
        req: {} as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse, url: new URL(`http://127.0.0.1${path}`), path, method, auth,
        json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
        readBody: (async () => body) as never,
      });
      return { status, answer: answer as Record<string, unknown> };
    }
    return { host, proven, request: (auth: RequestAuth, method: string, path: string, body?: unknown) => call(host.routes, auth, method, path, body),
      groups: (auth: RequestAuth, method: string, path: string, body?: unknown) => call(host.groupManagerRoutes, auth, method, path, body) };
  }

  it("13: a workspace id in the query, the body or a header changes no answer; the Principal's is people.db's", async () => {
    const { owner, staff } = clinic();
    const { host } = hostFor();
    expect(clinicPrincipals(peopleHost, people).principalOf(sessionOf(staff), host.platform.workspaceId)!.workspaceId).toBe(people.workspaceId);
    // Another organisation's run in the same file, which a request naming it must not reach.
    host.platform.db.db.prepare(`INSERT INTO workflow_runs (id, workspace_id, orchestrator_bot_id, requested_by, principal_json, goal, pinned_json, status, created_at, updated_at)
      VALUES ('run_other', 'ws_other', 'orchestrator', 'staff@other.test', '{}', 'Other clinic', '{}', 'running', 1, 1)`).run();
    const FORGED = {
      query: "?workspaceId=ws_other&workspace_id=ws_other",
      headers: { "x-organization-id": "ws_other", "x-workspace-id": "ws_other", "x-organization-domain": "other.test" },
      body: { workspaceId: "ws_other", workspace_id: "ws_other" },
    };
    const ask = async (auth: RequestAuth, path: string, forged?: typeof FORGED) => {
      let status = 0;
      let answer: unknown;
      await host.routes({
        req: { headers: forged?.headers ?? {} } as unknown as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse,
        url: new URL(`http://127.0.0.1${path}${forged?.query ?? ""}`), path, method: "GET", auth,
        json: ((_res: ServerResponse, code: number, value: unknown) => { status = code; answer = value; }) as never,
        readBody: (async () => forged?.body) as never,
      });
      return { status, answer };
    };
    for (const auth of [sessionOf(owner), sessionOf(staff)]) {
      for (const path of ["/api/agent-platform/semantic/overview", "/api/agent-platform/people", "/api/agent-platform/runs", "/api/agent-platform/runs/run_other"]) {
        const plain = await ask(auth, path);
        expect({ path, answer: await ask(auth, path, FORGED) }).toEqual({ path, answer: plain });
        expect(JSON.stringify(plain)).not.toContain("Other clinic");
      }
    }
    host.platform.close();
  });

  it("lists people.db's active rows only: no phantom owner, no sign-in list, no stale session, no disabled or support row", async () => {
    const { owner } = clinic();
    const { host, request } = hostFor();
    expect(host.mapPeople().map(({ email }) => email)).toEqual(["adam@clinic.test", "olive@clinic.test", "sara@clinic.test"]);
    const listed = (await request(sessionOf(owner), "GET", "/api/agent-platform/people")).answer.people as Array<{ key: string; email: string | null; admin: boolean }>;
    expect(listed.map(({ key, email, admin }) => [key, email, admin])).toEqual([
      [keyOf("adam@clinic.test"), "adam@clinic.test", true], [keyOf("olive@clinic.test"), "olive@clinic.test", true], [keyOf("sara@clinic.test"), "sara@clinic.test", false],
    ]);
    host.platform.close();
  });

  it("turns a disabled person's or an unproven turn into nobody on a shared clinic", () => {
    const { staff, gone } = clinic();
    const { host, proven } = hostFor();
    const turn = { botId: "b", threadId: "t", generation: "g" };
    expect(host.turnPrincipal(turn)).toMatchObject({ kind: "system", id: "system:unproven", admin: false });
    proven.key = keyOf(gone.email);
    expect(host.turnPrincipal(turn)).toMatchObject({ kind: "system", id: "system:inactive", admin: false });
    proven.key = keyOf(staff.email);
    expect(host.turnPrincipal(turn)).toMatchObject({ kind: "person", email: staff.email, admin: false });
    // A shared clinic never turns back into one person's server: disabling down to one keeps unproven turns nobody's.
    for (const person of people.list()) if (person.role === "admin" || person.role === "staff") people.update(person.id, { status: "disabled" });
    proven.key = null;
    expect(host.turnPrincipal(turn)).toMatchObject({ kind: "system", id: "system:unproven" });
    host.platform.close();
  });

  it("lets only the clinic owner set the builder policy and templates; the environment's platform owner is ignored", async () => {
    const { owner, admin } = clinic();
    const { host, request } = hostFor({ platformOwnerEmail: admin.email });
    const policy = "/api/agent-platform/builder-policy";
    const templates = "/api/agent-platform/builder-templates";
    // As main's own rule would have it: a verified session of the named address.
    const named = sessionOf(admin, { membershipAuthority: "portal" });
    expect(host.principalOf(named)).not.toHaveProperty("platformOwner");
    expect((await request(named, "PUT", policy, { revision: 0, modes: {} })).status).toBe(403);
    expect((await request(sessionOf(admin), "PUT", templates, { revision: 0, sqlAgentTemplate: true })).status).toBe(403);
    expect((await request(sessionOf(owner), "PUT", policy, { revision: 0, modes: {} })).status).toBe(200);
    expect((await request(sessionOf(owner), "PUT", templates, { revision: 1, sqlAgentTemplate: true })).status).toBe(200);
    host.platform.close();
  });

  it("refuses a disabled admin's still-live session every administrator route", async () => {
    const { gone } = clinic();
    const { host, request } = hostFor();
    expect((await request(sessionOf(gone), "GET", "/api/agent-platform/overview")).status).toBe(403);
    expect((await request(sessionOf(gone), "GET", "/api/agent-platform/runs")).status).toBe(403);
    host.platform.close();
  });

  it("keeps group managers off: an empty own list, and every other route refused", async () => {
    const { owner, staff } = clinic();
    const { host, groups } = hostFor();
    expect(await groups(sessionOf(staff), "GET", MANAGED_GROUPS_PATH)).toEqual({ status: 200, answer: { rosters: [] } });
    expect((await groups(sessionOf(staff), "PUT", `${MANAGED_GROUPS_PATH}/team_1/members`, { email: "sara@clinic.test", member: true })).status).toBe(403);
    expect((await groups(sessionOf(owner), "GET", `${GROUP_MANAGERS_PATH}/team_1`)).status).toBe(403);
    expect((await groups(sessionOf(owner), "PUT", `${GROUP_MANAGERS_PATH}/team_1`, { email: "sara@clinic.test", manager: true })).status).toBe(403);
    host.platform.close();
  });

  it("is main's host where people are not accounts", async () => {
    clinic();
    excluded = true;
    peopleHost = createPeopleHost({ people, signInList: () => list, excluded: () => excluded });
    const { host } = hostFor();
    expect(host.mapPeople().map(({ email }) => email)).toEqual(expect.arrayContaining(["listed@clinic.test", "dina@clinic.test", "stale@clinic.test"]));
    host.platform.close();
  });
});
