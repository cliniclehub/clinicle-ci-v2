// The gate's live side (SPEC §B-3.6, S-8, S-9, S-11) on a real people.db: who a session is to the permission check, an
// edit applying at the next request, the fail-closed answer when the tables cannot be read, the test servers' tripwire,
// and what resolveRequestAuth makes of each answer. Also the hand-overs' edge timer (SPEC-P6 D §3.9, §4 test 26).
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { personKey } from "../person-key.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person } from "../people-store.ts";
import { resolveRequestAuth, type ResolveOptions } from "../request-auth.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { DAY_MS } from "./delegations.ts";
import type { RouteDecision } from "./gate.ts";

let dir: string;
let people: PeopleStore;
let host: PeopleHost;
const who: Record<"owner" | "admin" | "nurse" | "support", Person> = {} as never;

function makeHost(tripwire?: boolean) {
  return createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire,
    roles: () => ({ departmentsOf: (email) => (email === who.nurse.email ? ["Ops"] : []), departmentsManagedBy: () => [], isManager: () => false }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-access-host-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  who.owner = people.create({ email: "owner@clinic.example", role: "owner" });
  who.admin = people.create({ email: "admin@clinic.example", role: "admin" });
  who.nurse = people.create({ email: "nurse@clinic.example", role: "staff" });
  who.support = people.create({ email: "support@clinicle.example", role: "platform" });
  people.setMeta("migrated_at", "1");
  host = makeHost(false);
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person, more: Partial<SessionRecord> = {}): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: scopesOf(person.role), createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, userId: `${PERSON_SESSION_PREFIX}${person.id}`, email: person.email, ...more,
});
const ask = (session: SessionRecord, method: string, path: string) => host.routeAccess(session, method, path, {});
const allowed = (...scopes: string[]): RouteDecision => ({ kind: "allow", scopes: scopes as never });
const refused = (key: string): RouteDecision => ({ kind: "refuse", status: 403, code: "permission_denied", key: key as never });
const LEGACY: RouteDecision = { kind: "legacy" };

describe("the access host", () => {
  it("answers a clinic person session by the gate on the seeds", () => {
    expect(ask(sessionOf(who.nurse), "GET", "/api/bots")).toEqual(allowed("client"));
    expect(ask(sessionOf(who.nurse), "GET", "/api/admin-activity")).toEqual(refused("activity.view"));
    expect(ask(sessionOf(who.admin), "GET", "/api/admin-activity")).toEqual(allowed("admin", "client"));
    expect(ask(sessionOf(who.owner), "PATCH", "/api/bots/x0")).toEqual(allowed("admin", "client"));
  });

  it("leaves every other session to today's rule (S-9), and answers Clinicle support from PLATFORM_ROUTES (SPEC-P34 P3 §3.1)", () => {
    const gone: Person = { ...who.nurse, id: "u_gone000000000000", email: "gone@clinic.example" };
    expect(ask(sessionOf(who.support), "GET", "/api/admin-activity")).toEqual({ kind: "refuse", status: 403, code: "permission_denied" });
    for (const [name, session] of [
      ["platform script token", sessionOf(who.support, { token: true })],
      ["script token", sessionOf(who.admin, { token: true })],
      ["move-in", sessionOf(who.nurse, { moveIn: "x0" })],
      ["row gone", sessionOf(gone)],
      ["paired device", { ...sessionOf(who.nurse), userId: undefined, email: undefined }],
      ["scopes not its role's", sessionOf(who.nurse, { scopes: ["admin", "client"] })],
    ] as const) expect([name, ask(session, "GET", "/api/admin-activity")]).toEqual([name, LEGACY]);
    // Off a clinic (a Cloud home, a hosted workspace, the desktop app) nothing is read from the tables.
    const offClinic = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true });
    expect(offClinic.routeAccess(sessionOf(who.nurse), "GET", "/api/admin-activity", {})).toEqual(LEGACY);
  });

  it("applies a permission edit at the next request", () => {
    expect(ask(sessionOf(who.nurse), "GET", "/api/bots")).toEqual(allowed("client"));
    const subject = { kind: "person" as const, id: who.nurse.id };
    const version = people.permissions.write(0, { kind: "grants", subject, set: [{ key: "bots.view", scope: "all", effect: "deny" }] }, who.owner.id);
    expect(ask(sessionOf(who.nurse), "GET", "/api/bots")).toEqual(refused("bots.view"));
    people.permissions.write(version, { kind: "grants", subject, set: [{ key: "bots.view", scope: "all", effect: "clear" }, { key: "activity.view", scope: "all", effect: "allow" }] }, who.owner.id);
    expect(ask(sessionOf(who.nurse), "GET", "/api/bots")).toEqual(allowed("client"));
    expect(ask(sessionOf(who.nurse), "GET", "/api/admin-activity")).toEqual(allowed("admin", "client"));
  });

  it("answers 503 when the permission tables cannot be read, except to the owner (S-8)", () => {
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("DROP TABLE permission_grants");
    db.close();
    expect(ask(sessionOf(who.nurse), "GET", "/api/bots")).toEqual({ kind: "refuse", status: 503, code: "access_unavailable" });
    expect(ask(sessionOf(who.admin), "GET", "/api/auth/session")).toEqual({ kind: "refuse", status: 503, code: "access_unavailable" });
    expect(ask(sessionOf(who.owner), "GET", "/api/admin-activity")).toEqual(allowed("admin", "client"));
  });

  it("throws in a test server for a person's request no entry declares, and only there (S-8's tripwire)", () => {
    expect(ask(sessionOf(who.nurse), "GET", "/api/no-such-route")).toEqual(refused("system.unlisted"));
    host = makeHost(true);
    expect(() => ask(sessionOf(who.admin), "GET", "/api/no-such-route")).toThrow(/GET \/api\/no-such-route.*permissions\/routes\.ts/);
    expect(ask(sessionOf(who.admin), "GET", "/api/admin-activity")).toEqual(allowed("admin", "client"));
    expect(ask(sessionOf(who.support), "GET", "/api/no-such-route")).toEqual({ kind: "refuse", status: 403, code: "permission_denied" });
  });
});

describe("a clinic role's grant of a knowledge space or mapping set (SPEC-P34 P4 §3.2, §4 test 6)", () => {
  const ROLE = "r_financexxxxxxxxx";
  const SET = { kind: "mapping-set" as const, id: "ms_income" };
  const SPACE = { kind: "knowledge-space" as const, id: "k_policies" };

  it("itemGranted: a member of the role holding it, never after their own untick, the owner's fixed set, the platform account or a disabled member", () => {
    const clerk = people.create({ email: "clerk@clinic.example", role: "staff" });
    let version = people.permissions.write(0, { kind: "role.create", id: ROLE, name: "Finance", description: "" }, who.owner.id);
    version = people.permissions.write(version, { kind: "batch", writes: [
      { kind: "grants", subject: { kind: "role", id: ROLE }, set: [{ key: "clinic-data.use", scope: "all", item: SET, effect: "allow" }, { key: "knowledge.use", scope: "all", item: SPACE, effect: "allow" }] },
      { kind: "members", roleId: ROLE, add: [who.nurse.id, who.owner.id, who.support.id, clerk.id], remove: [] },
    ] }, who.owner.id);
    expect([host.itemGranted(who.nurse.email, SET), host.itemGranted(who.nurse.email, SPACE)]).toEqual([true, true]);
    expect(host.itemGranted(who.nurse.email, { kind: "mapping-set", id: "ms_other" })).toBe(false);
    expect(host.itemGranted(who.admin.email, SET), "not a member").toBe(false);
    expect(host.itemGranted(who.owner.email, SET), "no widening through the owner's fixed set").toBe(false);
    expect(host.itemGranted(who.support.email, SET)).toBe(false);
    people.update(clerk.id, { status: "disabled" });
    expect(host.itemGranted(clerk.email, SET)).toBe(false);
    people.permissions.write(version, { kind: "grants", subject: { kind: "person", id: who.nurse.id }, set: [{ key: "clinic-data.use", scope: "all", item: SET, effect: "deny" }] }, who.owner.id);
    expect([host.itemGranted(who.nurse.email, SET), host.itemGranted(who.nurse.email, SPACE)]).toEqual([false, true]);
  });

  it("only adds that item: a role's grant of one mapping set opens no other set and no task tool to staff whose clinic-data.use is unticked", () => {
    let version = people.permissions.write(0, { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "clinic-data.use", scope: "in", effect: "deny" }] }, who.owner.id);
    const TOOL = { kind: "api-tool" as const, id: "tool_pay" };
    const OTHER = { kind: "mapping-set" as const, id: "ms_other" };
    expect([host.itemRemoved(who.nurse.email, TOOL), host.itemRemoved(who.nurse.email, OTHER), host.itemRemoved(who.nurse.email, SET)]).toEqual([true, true, true]);
    version = people.permissions.write(version, { kind: "batch", writes: [
      { kind: "role.create", id: ROLE, name: "Finance", description: "" },
      { kind: "grants", subject: { kind: "role", id: ROLE }, set: [{ key: "clinic-data.use", scope: "all", item: SET, effect: "allow" }] },
      { kind: "members", roleId: ROLE, add: [who.nurse.id], remove: [] },
    ] }, who.owner.id);
    expect([host.itemRemoved(who.nurse.email, TOOL), host.itemRemoved(who.nurse.email, OTHER), host.itemRemoved(who.nurse.email, SET)]).toEqual([true, true, false]);
    expect(host.itemGranted(who.nurse.email, SET)).toBe(true);
  });
});

describe("rowScopeOf: what a row filter by department or clinic role reads of a person (SPEC-P34 P4 §3.2, S34-5)", () => {
  it("gives an active person's departments, clinic roles and ownerAuthority; nobody else has one", () => {
    const ROLE = "r_receptionxxxxxxx";
    const clerk = people.create({ email: "clerk@clinic.example", role: "staff" });
    let version = people.permissions.write(0, { kind: "role.create", id: ROLE, name: "Reception", description: "" }, who.owner.id);
    version = people.permissions.write(version, { kind: "members", roleId: ROLE, add: [who.nurse.id, clerk.id], remove: [] }, who.owner.id);
    expect(host.rowScopeOf(who.nurse.email)).toEqual({ owner: false, departments: ["Ops"], roles: [ROLE] });
    expect(host.rowScopeOf(who.owner.email)).toEqual({ owner: true, departments: [], roles: [] });
    expect(host.rowScopeOf(who.admin.email), "an admin under an owner is not exempt").toEqual({ owner: false, departments: [], roles: [] });
    expect(host.rowScopeOf(who.support.email)).toBeNull();
    expect(host.rowScopeOf("nobody@clinic.example")).toBeNull();
    people.update(clerk.id, { status: "disabled" });
    expect(host.rowScopeOf(clerk.email)).toBeNull();
    const offClinic = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true });
    expect(offClinic.rowScopeOf(who.nurse.email)).toBeNull();
  });
});

describe("API tools checked by role (SPEC-P34 P4 §3.2, S34-2, §4 tests 13, 15, 40 to 42)", () => {
  const ROLE = "r_receptionxxxxxxx";
  const TOOL = { kind: "api-tool" as const, id: "tool_lookup" };
  const key = (person: Person) => personKey({ id: "", email: person.email });
  const person = (email: string, room?: true) => ({ kind: "person", email, ...(room ? { room } : {}) });
  const register = (...ids: string[]) => {
    let version = people.permissions.generation();
    for (const id of ids) version = people.permissions.write(version, { kind: "apiTool.set", id, name: id }, who.owner.id);
    return version;
  };
  const grantRole = (version: number, ...ids: string[]) => people.permissions.write(version, { kind: "batch", writes: [
    { kind: "role.create", id: ROLE, name: "Reception", description: "" },
    { kind: "grants", subject: { kind: "role", id: ROLE }, set: ids.map((id) => ({ key: "clinic-data.use" as const, scope: "all" as const, item: { kind: "api-tool" as const, id }, effect: "allow" as const })) },
    { kind: "members", roleId: ROLE, add: [who.nurse.id], remove: [] },
  ] }, who.owner.id);

  it("13: a registered task tool is removed for staff without a grant, a routine and a room, and theirs with a role's grant; an unregistered one stays as today", () => {
    expect([host.itemRemoved(who.nurse.email, TOOL), host.itemDenied(person(who.nurse.email), TOOL), host.itemDenied({ kind: "system", email: null }, TOOL)]).toEqual([false, false, false]);
    const version = register(TOOL.id);
    expect([host.itemRemoved(who.nurse.email, TOOL), host.itemDenied(person(who.nurse.email), TOOL)]).toEqual([true, true]);
    expect([host.itemDenied(person(who.admin.email), TOOL), host.itemDenied({ kind: "system", email: null }, TOOL), host.itemDenied({ kind: "owner", email: null }, TOOL)]).toEqual([false, true, true]);
    grantRole(version, TOOL.id);
    expect([host.itemRemoved(who.nurse.email, TOOL), host.itemDenied(person(who.nurse.email), TOOL)]).toEqual([false, false]);
    // S34-1: a room's answer is read by every reader of the room, so it is nobody's for a registered tool.
    expect(host.itemDenied(person(who.nurse.email, true), TOOL)).toBe(true);
    expect([host.itemDenied({ kind: "system", email: null }, { kind: "mapping-set", id: "ms_a" }), host.itemDenied(person(who.nurse.email, true), { kind: "api-tool", id: "tool_other" })]).toEqual([false, false]);
  });

  it("15: a turn's scope denies the registered MCP servers and tools its asker does not hold, fails closed with nobody proven, and stays as it was off a clinic", () => {
    const bot = { allow: ["native:*", "mcp:srv:*", "mcp:other:*"] };
    expect(host.turnToolScope(bot, key(who.nurse))).toEqual({ scope: bot });
    const version = register("mcp:srv", "mcp:other:send", "tool_lookup");
    expect(host.turnToolScope(bot, key(who.nurse))).toEqual({ scope: { ...bot, deny: ["mcp:srv:*", "mcp:other:send"] } });
    expect(host.turnToolScope(undefined, null)).toEqual({ scope: { deny: ["mcp:srv:*", "mcp:other:send"] } });
    expect(host.turnToolScope(undefined, key(who.support))).toEqual({ scope: { deny: ["mcp:srv:*", "mcp:other:send"] } });
    expect(host.turnToolScope(bot, key(who.admin))).toEqual({ scope: bot });
    expect(host.turnToolScope(bot, personKey({ id: "", email: "nobody@clinic.example" })), "a key no clinic person has keeps today's rule").toEqual({ scope: bot });
    expect(host.turnToolScope(undefined, key(who.nurse), []), "a bot that mounts none of them keeps no selection").toEqual({ scope: undefined });
    expect(host.turnToolScope(undefined, key(who.nurse), ["other"])).toEqual({ scope: { deny: ["mcp:other:send"] } });
    grantRole(version, "mcp:srv");
    expect(host.turnToolScope(undefined, key(who.nurse))).toEqual({ scope: { deny: ["mcp:other:send"] } });
    const offClinic = createPeopleHost({ people, signInList: () => ({ admins: [], members: [] }), excluded: () => true });
    expect(offClinic.turnToolScope(undefined, null)).toEqual({ scope: undefined });
  });

  it("16: with nobody proven (a room, a routine), a Staff role's grant of a registered server does not mount it (S34-1)", () => {
    const version = register("mcp:srv");
    people.permissions.write(version, { kind: "grants", subject: { kind: "role", id: "staff" }, set: [{ key: "clinic-data.use", scope: "all", item: { kind: "api-tool", id: "mcp:srv" }, effect: "allow" }] }, who.owner.id);
    expect(host.turnToolScope(undefined, key(who.nurse))).toEqual({ scope: undefined });
    expect(host.turnToolScope(undefined, null)).toEqual({ scope: { deny: ["mcp:srv:*"] } });
    expect(host.itemDenied({ kind: "system", email: null }, { kind: "api-tool", id: "mcp:srv" })).toBe(true);
  });

  it("15: with the registry unreadable, a turn is refused rather than handed the servers it may not hold (S-8)", () => {
    register("mcp:srv");
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec("DROP TABLE permission_api_tools");
    db.close();
    expect(host.turnToolScope(undefined, key(who.admin))).toEqual({ refused: true });
  });

  describe("S34-2: a connection added on a clinic is checked from its first day", () => {
    let saved: (before?: unknown, after?: unknown) => void;
    let check: boolean;
    const rows: unknown[] = [];
    const autoHost = (excluded = false) => createPeopleHost({
      people, signInList: () => ({ admins: [], members: [] }), excluded: () => excluded, onConfigSaved: (listener) => { saved = listener; },
      checkNewApiTools: () => check, record: (_auth, row) => { rows.push(row); },
    });
    beforeEach(() => {
      check = true;
      rows.length = 0;
    });
    const ids = () => people.permissions.apiTools().map(({ id, name, createdBy }) => [id, name, createdBy]);

    it("40: a custom MCP server added to the config and a task tool created are registered by the system; servers kept are untouched", () => {
      host = autoHost();
      saved({ mcpServers: { kept: {} } }, { mcpServers: { kept: {}, clinic_api: { command: "node" }, "Not A Name": {} } });
      host.apiToolCreated({ id: "tool_lookup", name: "Lookup" });
      expect(ids()).toEqual([["mcp:clinic_api", "clinic_api", "system"], ["tool_lookup", "Lookup", "system"]]);
      expect(rows).toEqual([
        { category: "people", action: "api-tool.register", target: { kind: "api-tool", id: "mcp:clinic_api", name: "clinic_api" }, changed: ["auto"], actor: { kind: "system" } },
        { category: "people", action: "api-tool.register", target: { kind: "api-tool", id: "tool_lookup", name: "Lookup" }, changed: ["auto"], actor: { kind: "system" } },
      ]);
      // Saved again, or removed and added back while still registered: nothing more is written.
      saved({ mcpServers: {} }, { mcpServers: { clinic_api: {} } });
      expect(rows).toHaveLength(2);
      expect(host.turnToolScope(undefined, key(who.nurse))).toEqual({ scope: { deny: ["mcp:clinic_api:*"] } });
      expect(host.turnToolScope(undefined, key(who.admin))).toEqual({ scope: undefined });
      // The editor lists a registered MCP id beside the task tools, so a role or a person can be given it (G6d).
      expect(host.itemsOf(null)["api-tool"]).toEqual([{ id: "mcp:clinic_api", name: "clinic_api", department: "" }]);
    });

    it("40: a connection added with the registry at clinic.access.apiToolsMax is still registered, so it is never left open", () => {
      host = autoHost();
      people.permissions.write(people.permissions.generation(), { kind: "batch", writes: Array.from({ length: 100 }, (_, i) => ({ kind: "apiTool.set" as const, id: `tool_t${i}`, name: `T${i}` })) }, who.owner.id);
      saved({}, { mcpServers: { clinic_api: {} } });
      host.apiToolCreated({ id: "tool_lookup", name: "Lookup" });
      expect(ids().slice(100)).toEqual([["mcp:clinic_api", "clinic_api", "system"], ["tool_lookup", "Lookup", "system"]]);
      expect(host.turnToolScope(undefined, key(who.nurse))).toEqual({ scope: { deny: ["mcp:clinic_api:*"] } });
    });

    it("41: with clinic.access.checkNewApiTools false, nothing is registered", () => {
      check = false;
      host = autoHost();
      saved({}, { mcpServers: { clinic_api: {} } });
      host.apiToolCreated({ id: "tool_lookup", name: "Lookup" });
      expect([ids(), rows]).toEqual([[], []]);
    });

    it("42: off a clinic, nothing is registered", () => {
      host = autoHost(true);
      saved({}, { mcpServers: { clinic_api: {} } });
      host.apiToolCreated({ id: "tool_lookup", name: "Lookup" });
      expect([ids(), rows]).toEqual([[], []]);
    });
  });
});

describe("resolveRequestAuth's access hook", () => {
  const session = sessionOf({ id: "u_nurse00000000000", email: "nurse@clinic.example", role: "staff" } as Person);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const answer = (method: string, path: string, decision: RouteDecision, more: Partial<ResolveOptions> = {}) => {
    const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_hook" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    const { auth, ...rest } = resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"), access: () => decision, ...more });
    return auth ? { scopes: auth.scopes } : rest;
  };

  it("runs an allowed request with the gate's scopes, past today's scope check", () => {
    expect(answer("GET", "/api/admin-activity", allowed("admin", "client"))).toEqual({ scopes: ["admin", "client"] });
    expect(answer("GET", "/api/bots", allowed("client"))).toEqual({ scopes: ["client"] });
  });

  it("keeps today's refusal body where today refuses too, and says why where only an edit refuses (S-11)", () => {
    expect(answer("GET", "/api/admin-activity", refused("activity.view"))).toEqual({ status: 403, error: "forbidden: this session lacks the admin scope" });
    expect(answer("GET", "/api/admin-activity", refused("activity.view"), { scopeRefusal: () => "today's words" })).toEqual({ status: 403, error: "today's words" });
    expect(answer("GET", "/api/bots", refused("bots.view"))).toEqual({
      status: 403, error: "Your permissions don't include this. An admin can change them in People.", errorKey: "serverError.access.denied", code: "permission_denied",
    });
    expect(answer("GET", "/api/bots", { kind: "refuse", status: 503, code: "access_unavailable" })).toEqual({
      status: 503, error: "Permissions can't be read right now. Try again in a moment, or ask the owner.", errorKey: "serverError.access.unavailable", code: "access_unavailable",
    });
  });

  it("keeps today's check for a legacy answer", () => {
    expect(answer("GET", "/api/bots", LEGACY)).toEqual({ scopes: ["client"] });
    expect(answer("GET", "/api/admin-activity", LEGACY)).toEqual({ status: 403, error: "forbidden: this session lacks the admin scope" });
  });
});

describe("the hand-overs' edge timer (SPEC-P6 D §3.9, §4 test 26)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells people's listeners once at each window edge, re-arms for the next, keeps no timer with no open row, and waits at most a day", () => {
    vi.useFakeTimers({ now: 10_000 });
    host = makeHost(false);
    let heard = 0;
    people.onChange(() => { heard += 1; });
    const hand = (startsAt: number, endsAt: number) =>
      people.permissions.delegations.create({ key: "departments.approve", delegatorId: who.admin.id, delegateId: who.nurse.id, startsAt, endsAt });
    const edge = (ms: number) => {
      people.permissions.frames();
      heard = 0;
      vi.advanceTimersByTime(ms);
      return [heard, people.permissions.frames()];
    };
    expect(vi.getTimerCount()).toBe(0);
    hand(10_000, 10_050);
    hand(10_100, 10_200);
    expect(vi.getTimerCount()).toBe(1);
    expect(edge(49)).toEqual([0, []]);
    expect(edge(1), "the first ends").toEqual([1, ["access"]]);
    expect(edge(50), "the second starts").toEqual([1, ["access"]]);
    expect(edge(100), "the second ends").toEqual([1, ["access"]]);
    expect(vi.getTimerCount()).toBe(0);
    hand(10_200, 10_200 + 3 * DAY_MS);
    expect(edge(DAY_MS), "a day passed, no edge yet").toEqual([0, []]);
    expect(vi.getTimerCount()).toBe(1);
    expect(edge(2 * DAY_MS)).toEqual([1, ["access"]]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
