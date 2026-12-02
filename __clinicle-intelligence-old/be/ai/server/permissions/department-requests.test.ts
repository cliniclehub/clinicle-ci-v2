// T13, G4 (SPEC §B-3.10, §B-3.11 A13 to A17, §B-4 tests 18, 19, 38, §D-3.4 step 5d, decision 9): a head's addition to
// their department becomes a request that waits for someone holding departments.approve on it; their removals apply at
// once; an admin's addition applies at once. A head's new account is made at once, in no department, with one request per
// department asked. Membership, and so the person's walls, do not move until the request is approved.
// SPEC-P6 D §4 tests 13 to 25 and 39 to 42: a colleague decides them while the approval is handed to them.
import type { IncomingMessage } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamPeoplePath } from "../../shared/team-roles.ts";
import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { resolveRequestAuth, type RequestAuth } from "../request-auth.ts";
import { createAccessRoutes } from "../routes/access.ts";
import { createPeopleRoutes, type PeopleRouteDeps } from "../routes/people.ts";
import { createPlatformRoutes, type PlatformRouteDeps } from "../routes/platform.ts";
import { PASS, type RouteContext, type RouteHandler } from "../routes/table.ts";
import { createTeamRoleRoutes, sessionPerson } from "../routes/team-roles.ts";
import type { SessionRecord, SessionRegistry } from "../sessions.ts";
import { createTeamRoles, type TeamRoles } from "../team-roles.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { routeSamples } from "../testing/permissions-legacy/route-samples.ts";
import { createRefusal, DAY_MS, stateOf } from "./delegations.ts";
import { resolve } from "./resolve.ts";

const EMAIL = { owner: "owner@clinic.example", admin: "admin@clinic.example", head: "head@clinic.example", ada: "ada@clinic.example", bob: "bob@clinic.example" };
const DEPARTMENTS = ["Ops", "Front Desk"];

let dir: string;
let people: PeopleStore;
let roles: TeamRoles;
let host: PeopleHost;
let records: Array<Record<string, unknown>>;
let clock: number;
const rows = new Map<string, Person>();

beforeEach(() => {
  DEPARTMENTS.splice(0, DEPARTMENTS.length, "Ops", "Front Desk");
  dir = mkdtempSync(join(tmpdir(), "omb-department-requests-"));
  clock = 1_000;
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => clock });
  roles = createTeamRoles(dir);
  rows.clear();
  for (const [name, role] of [["owner", "owner"], ["admin", "admin"], ["head", "staff"], ["ada", "staff"], ["bob", "staff"]] as const) {
    rows.set(name, people.create({ email: EMAIL[name], name, role: role as PersonRole }));
  }
  people.setMeta("migrated_at", "1");
  roles.set("Ops", { members: [EMAIL.bob], managers: [EMAIL.head], access: "chat" });
  host = createPeopleHost({
    people, signInList: () => ({ admins: [], members: [] }), excluded: () => false, tripwire: false, roles: () => roles,
    departments: { list: () => DEPARTMENTS, roles: () => roles }, now: () => clock,
  });
  records = [];
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

const sessionOf = (person: Person, more: Partial<SessionRecord> = {}): SessionRecord => ({
  id: `s-${person.id}`, tokenHash: "0".repeat(64), label: person.email, scopes: [...scopesOf(person.role)], createdAt: 0, lastSeenAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, email: person.email, userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...more,
});
/** The auth a handler at `method path` sees, through the gate, or the gate's refusal. */
function authOf(name: string, method: string, path: string, more: Partial<SessionRecord> = {}) {
  const session = sessionOf(rows.get(name)!, more);
  const sessions = { authenticate: () => session, redeemStreamTicket: () => null, renew: () => undefined, leftTeam: () => false } as unknown as SessionRegistry;
  const req = { method, url: path, headers: { host: "127.0.0.1:8799", authorization: "Bearer omb_sess_requests" }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  return resolveRequestAuth(req, { sessions, cookieName: "omb_session", streamPath: "/api/events", url: new URL(path, "http://127.0.0.1:8799"),
    access: host.routeAccess, allows: host.allows });
}

const record = (_auth: RequestAuth, row: Record<string, unknown>) => { records.push(row); };
const teamRoutes = () => createTeamRoleRoutes({
  roles, departments: () => DEPARTMENTS, personOf: (auth) => sessionPerson(auth, false), record, byAddress: true, requests: host.requests,
  directory: () => ({ people: () => [], knows: (email) => people.byEmail(email) !== undefined }),
});
const accessRoutes = () => createAccessRoutes({ requests: host.requests, active: host.active, record, people, host, activity: () => [] });
const peopleRoutes = () => createPeopleRoutes({ people, roles: () => roles, departments: () => DEPARTMENTS, host, record } as unknown as PeopleRouteDeps);

async function call(routes: RouteHandler, name: string, method: string, path: string, body?: unknown) {
  const { auth, ...refused } = authOf(name, method, path);
  if (!auth) return { status: refused.status, body: refused as any };
  const reply = { status: 0, body: undefined as any };
  const out = await routes({
    req: { headers: {} } as never, res: { setHeader: () => {}, writeHead: (status: number) => ({ end: () => { reply.status = status; } }) } as never, url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never, readBody: (async () => body) as never,
  } as RouteContext);
  if (out === PASS) throw new Error(`${method} ${path} passed`);
  return reply;
}
const patch = (name: string, department: string, change: unknown) => call(teamRoutes(), name, "PATCH", teamPeoplePath(department), change);
const requests = (name: string) => call(accessRoutes(), name, "GET", "/api/access/requests");
const decide = (name: string, id: string, verb: "approve" | "deny") => call(accessRoutes(), name, "POST", `/api/access/requests/${id}/${verb}`);
const withdraw = (name: string, id: string) => call(accessRoutes(), name, "DELETE", `/api/access/requests/${id}`);
const refusal = (reply: { status: number; body: any }) => [reply.status, reply.body?.code];
const walls = (email: string) => host.wallsOf(email)!.departments;

describe("T13: G4, a head's department additions wait for approval", () => {
  it("answers a head's addition 202 approval_needed and changes nobody's membership or walls; the same addition again is the same request", async () => {
    const asked = await patch("head", "Ops", { add: { members: [EMAIL.ada] } });
    expect(asked.status).toBe(202);
    expect(asked.body).toEqual({ code: "approval_needed", request: {
      id: expect.stringMatching(/^dr_/), department: "Ops", person: { id: rows.get("ada")!.id, name: "ada", email: EMAIL.ada, status: "active" },
      requestedBy: { id: rows.get("head")!.id, name: "head" }, at: 1_000, status: "pending",
    } });
    expect(roles.get("Ops").members).toEqual([EMAIL.bob, EMAIL.head]);
    expect(walls(EMAIL.ada)).toEqual([]);
    expect((await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request.id, "one pending request per person and department").toBe(asked.body.request.id);
    expect(records).toEqual([{ category: "people", action: "department.request.create", target: { kind: "department", id: "Ops", name: "Ops" },
      after: { person: EMAIL.ada, request: asked.body.request.id } }]);
  });

  it("applies a head's removal at once, and an admin's addition at once", async () => {
    expect((await patch("head", "Ops", { remove: { members: [EMAIL.bob] } })).body).toEqual({ team: { department: "Ops", members: [EMAIL.head], managers: [EMAIL.head], access: "chat" } });
    expect((await patch("admin", "Ops", { add: { members: [EMAIL.ada] } })).body).toEqual({ team: { department: "Ops", members: [EMAIL.ada, EMAIL.head], managers: [EMAIL.head], access: "chat" } });
    expect(people.permissions.requests({})).toEqual([]);
  });

  it("lets a head whose role gives departments.approve on their department add at once", async () => {
    const head = rows.get("head")!;
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: head.id }, set: [{ key: "departments.approve", scope: "headed", effect: "allow" }] }, rows.get("owner")!.id);
    expect((await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).status).toBe(200);
    expect(roles.get("Ops").members).toContain(EMAIL.ada);
  });

  it("lists every pending request to an admin, a head's own to the head, and refuses staff", async () => {
    const asked = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    expect((await requests("admin")).body).toEqual({ requests: [asked] });
    expect((await requests("head")).body).toEqual({ requests: [asked] });
    expect(refusal(await requests("ada")), "the gate: staff hold no departments.edit").toEqual([403, "permission_denied"]);
  });

  it("lists to an admin (departments.approve at all) on a clinic with no departments yet: none pending, not a 403", async () => {
    DEPARTMENTS.splice(0, DEPARTMENTS.length);
    const listed = await requests("admin");
    expect([listed.status, listed.body]).toEqual([200, { requests: [] }]);
    expect((await requests("owner")).body).toEqual({ requests: [] });
  });

  it("adds the person when an admin approves, and writes team.update and department.request.approve", async () => {
    const asked = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    records = [];
    expect(refusal(await decide("head", asked.id, "approve")), "the gate: a head holds no departments.approve").toEqual([403, "permission_denied"]);
    const approved = await decide("admin", asked.id, "approve");
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ request: { ...asked, status: "approved" }, team: { department: "Ops", members: [EMAIL.ada, EMAIL.bob, EMAIL.head], managers: [EMAIL.head], access: "chat" } });
    expect(walls(EMAIL.ada)).toEqual(["Ops"]);
    expect(records).toEqual([
      { category: "people", action: "team.update", target: { kind: "department", id: "Ops", name: "Ops" }, changed: ["members"], after: { added: { members: [EMAIL.ada] }, removed: {} } },
      { category: "people", action: "department.request.approve", target: { kind: "department", id: "Ops", name: "Ops" }, after: { person: EMAIL.ada, request: asked.id } },
    ]);
    expect(refusal(await decide("admin", asked.id, "approve")), "already answered").toEqual([409, "request_closed"]);
    expect((await requests("admin")).body).toEqual({ requests: [] });
  });

  it("counts a department that only team-roles.json has: its request is listed and approved, not withdrawn as gone", async () => {
    roles.set("Lab", { members: [], managers: [EMAIL.head], access: "chat" });
    const asked = host.requests.open(authOf("head", "PATCH", teamPeoplePath("Lab")).auth!, "Lab", EMAIL.ada);
    if ("refused" in asked) throw new Error("refused");
    expect((await requests("admin")).body).toEqual({ requests: [asked.request] });
    expect((await decide("admin", asked.request.id, "approve")).status).toBe(200);
    expect(roles.get("Lab").members).toContain(EMAIL.ada);
  });

  it("refuses approving one's own request, a request for a disabled account, and one that does not exist", async () => {
    const asked = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    const head = rows.get("head")!;
    people.permissions.write(people.permissions.generation(), { kind: "grants", subject: { kind: "person", id: head.id }, set: [{ key: "departments.approve", scope: "headed", effect: "allow" }] }, rows.get("owner")!.id);
    expect(refusal(await decide("head", asked.id, "approve"))).toEqual([403, "request_own"]);
    people.update(rows.get("ada")!.id, { status: "disabled" });
    expect(refusal(await decide("admin", asked.id, "approve"))).toEqual([409, "person_inactive"]);
    expect(refusal(await decide("admin", "dr_nosuchrequest0000", "approve"))).toEqual([404, "request_not_found"]);
    expect(roles.get("Ops").members).not.toContain(EMAIL.ada);
  });

  it("closes a request as denied, or withdrawn by the head who asked, and leaves membership as it was", async () => {
    const first = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    expect((await decide("admin", first.id, "deny")).body).toEqual({ request: { ...first, status: "denied" } });
    const second = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    expect(second.id).not.toBe(first.id);
    expect(refusal(await withdraw("admin", second.id)), "only the head who asked").toEqual([403, "access_forbidden"]);
    expect((await withdraw("head", second.id)).status).toBe(204);
    expect(people.permissions.request(second.id)?.status).toBe("withdrawn");
    expect(roles.get("Ops").members).toEqual([EMAIL.bob, EMAIL.head]);
  });

  it("closes as withdrawn, at the next listing, a pending request whose person was disabled", async () => {
    const asked = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    people.update(rows.get("ada")!.id, { status: "disabled" });
    expect((await requests("admin")).body).toEqual({ requests: [] });
    expect(people.permissions.request(asked.id)?.status).toBe("withdrawn");
  });

  it("carries a pending request over a department rename, and withdraws it when the department is deleted (test 39)", async () => {
    const asked = (await patch("head", "Ops", { add: { members: [EMAIL.ada] } })).body.request;
    host.requests.renamed("Ops", "Operations");
    DEPARTMENTS.splice(0, 1, "Operations");
    roles.rename("Ops", "Operations");
    expect((await requests("admin")).body).toEqual({ requests: [{ ...asked, department: "Operations" }] });
    expect((await decide("admin", asked.id, "approve")).status).toBe(200);
    expect(roles.get("Operations").members).toContain(EMAIL.ada);
    const again = (await patch("head", "Operations", { remove: { members: [EMAIL.ada] } }), await patch("head", "Operations", { add: { members: [EMAIL.ada] } })).body.request;
    host.requests.removed("Operations");
    expect(people.permissions.request(again.id)).toMatchObject({ status: "withdrawn", decidedBy: "system" });
    // A new department under the old name starts with nothing waiting.
    roles.set("Operations", { members: [], managers: [EMAIL.head], access: "chat" });
    expect(refusal(await decide("admin", again.id, "approve"))).toEqual([409, "request_closed"]);
    expect(roles.get("Operations").members).not.toContain(EMAIL.ada);
  });

  it("refuses a head's addition of an address only the sign-in lists know as an admin's to make, and an admin adds it at once", async () => {
    const LISTED = "listed@clinic.example";
    const routes = () => createTeamRoleRoutes({
      roles, departments: () => DEPARTMENTS, personOf: (auth) => sessionPerson(auth, false), record, byAddress: true, requests: host.requests,
      directory: () => ({ people: () => [], knows: (email) => email === LISTED || people.byEmail(email) !== undefined }),
    });
    const asked = await call(routes(), "head", "PATCH", teamPeoplePath("Ops"), { add: { members: [LISTED] } });
    expect([asked.status, asked.body]).toEqual([403, expect.objectContaining({ code: "admin_only", errorKey: "serverError.people.adminOnly" })]);
    expect(people.permissions.requests({})).toEqual([]);
    expect((await call(routes(), "admin", "PATCH", teamPeoplePath("Ops"), { add: { members: [LISTED] } })).status).toBe(200);
    expect(roles.get("Ops").members).toContain(LISTED);
  });

  it("makes a head's new account at once, in no department, with one pending request per department asked (test 19)", async () => {
    const made = await call(peopleRoutes(), "head", "POST", "/api/people", { email: "nurse@clinic.example", role: "staff", departments: ["Ops"] });
    expect(made.status).toBe(201);
    expect(made.body.person.departments).toEqual([]);
    expect(roles.get("Ops").members).not.toContain("nurse@clinic.example");
    const nurse = people.byEmail("nurse@clinic.example")!;
    expect(made.body.requests).toEqual([expect.objectContaining({ department: "Ops", status: "pending", person: expect.objectContaining({ id: nurse.id }) })]);
    expect(people.permissions.requests({ status: "pending" }).map((one) => one.personId)).toEqual([nurse.id]);
    const byAdmin = await call(peopleRoutes(), "admin", "POST", "/api/people", { email: "clerk@clinic.example", role: "staff", departments: ["Ops"] });
    expect([byAdmin.status, byAdmin.body.person.departments, byAdmin.body.requests]).toEqual([201, ["Ops"], undefined]);
  });

  it("opens the request for a head's new account in a department only team-roles.json has", async () => {
    roles.set("Lab", { members: [], managers: [EMAIL.head], access: "chat" });
    const made = await call(peopleRoutes(), "head", "POST", "/api/people", { email: "tech@clinic.example", role: "staff", departments: ["Lab"] });
    expect(made.status).toBe(201);
    expect(made.body.requests).toEqual([expect.objectContaining({ department: "Lab", status: "pending" })]);
  });
});

describe("SPEC-P6 D: a department request decided under a hand-over", () => {
  const KEY = "departments.approve";
  const HOUR = 3_600_000;
  const CARA = "cara@clinic.example";
  beforeEach(() => {
    rows.set("cara", people.create({ email: CARA, name: "cara", role: "staff" }));
  });
  const hand = (from: string, to: string, window: { startsAt?: number; endsAt?: number } = {}) => people.permissions.delegations.create({
    key: KEY, delegatorId: rows.get(from)!.id, delegateId: rows.get(to)!.id, startsAt: window.startsAt ?? clock, endsAt: window.endsAt ?? clock + DAY_MS });
  const ask = async (head: string, department: string, email: string) => (await patch(head, department, { add: { members: [email] } })).body.request;
  const gate = (name: string, method: string, path: string, more: Partial<SessionRecord> = {}) => host.routeAccess(sessionOf(rows.get(name)!, more), method, path, {});
  const approvePath = (id: string) => `/api/access/requests/${id}/approve`;
  const grant = (name: string, key: string, scope: "all" | "headed", effect: "allow" | "deny" | "clear") => people.permissions.write(people.permissions.generation(),
    { kind: "grants", subject: { kind: "person", id: rows.get(name)!.id }, set: [{ key: key as never, scope, effect }] }, rows.get("owner")!.id);
  /** Bob heads Front Desk, so a request for it waits too. */
  const frontDesk = () => roles.set("Front Desk", { members: [], managers: [EMAIL.bob], access: "chat" });

  it("13: a staff member handed the approval by an admin approves a head's request, and the addition applies", async () => {
    hand("admin", "ada");
    const asked = await ask("head", "Ops", CARA);
    const approved = await decide("ada", asked.id, "approve");
    expect([approved.status, approved.body.request.status]).toEqual([200, "approved"]);
    expect(roles.get("Ops").members).toContain(CARA);
  });

  it("14: grants nothing at the end, before the start, or after a revoke, with no people.db write in between and the cache warm", async () => {
    const asked = await ask("head", "Ops", CARA);
    // Hours apart, so the edge timer (real here) never fires while the test runs.
    const ending = hand("admin", "ada", { endsAt: clock + HOUR });
    expect((await requests("ada")).status, "warms the cache").toBe(200);
    clock += HOUR;
    expect(refusal(await decide("ada", asked.id, "approve"))).toEqual([403, "permission_denied"]);
    expect(ending.endsAt).toBe(clock);
    hand("admin", "ada", { startsAt: clock + HOUR, endsAt: clock + DAY_MS });
    expect(refusal(await decide("ada", asked.id, "approve")), "not started").toEqual([403, "permission_denied"]);
    const revoked = hand("admin", "bob");
    expect((await requests("bob")).status).toBe(200);
    people.permissions.delegations.revoke(revoked.id, rows.get("admin")!.id);
    expect(refusal(await decide("bob", asked.id, "approve")), "revoked").toEqual([403, "permission_denied"]);
    expect(people.permissions.request(asked.id)?.status).toBe("pending");
  });

  it("15, 42: reads the delegator's power live and per department, and follows a team-roles.json change with a warm cache", async () => {
    frontDesk();
    const ops = await ask("head", "Ops", CARA), again = await ask("head", "Ops", EMAIL.owner), desk = await ask("bob", "Front Desk", CARA);
    grant("head", KEY, "headed", "allow");
    hand("head", "ada");
    expect(refusal(await decide("ada", desk.id, "approve")), "the head does not head Front Desk").toEqual([403, "access_forbidden"]);
    expect((await decide("ada", ops.id, "deny")).status).toBe(200);
    expect((await requests("ada")).body.requests.map((one: { id: string }) => one.id)).toEqual([again.id]);
    roles.set("Ops", { members: [EMAIL.bob], managers: [], access: "chat" });
    expect(refusal(await decide("ada", again.id, "approve")), "the delegator heads Ops no more").toEqual([403, "access_forbidden"]);
    expect(roles.get("Ops").members).not.toContain(EMAIL.owner);
  });

  it("16: the delegator unticked, demoted or disabled: refused at once and listed paused; given back inside the window, allowed again", async () => {
    const asked = await ask("head", "Ops", CARA);
    const row = hand("admin", "ada");
    const admin = rows.get("admin")!.id;
    const now = () => [gate("ada", "POST", approvePath(asked.id)).kind, stateOf(row, clock, host.delegatorHolds(admin, KEY))];
    expect(now()).toEqual(["allow", "active"]);
    for (const [lose, back] of [
      [() => grant("admin", KEY, "all", "deny"), () => grant("admin", KEY, "all", "clear")],
      [() => people.update(admin, { role: "staff" }), () => people.update(admin, { role: "admin" })],
      [() => people.update(admin, { status: "disabled" }), () => people.update(admin, { status: "active" })],
    ] as const) {
      lose();
      expect(now()).toEqual(["refuse", "paused"]);
      back();
      expect(now()).toEqual(["allow", "active"]);
    }
  });

  it("17: is never passed on: the delegate holds the key no more than before, cannot hand it on, and cannot grant it in the editor", async () => {
    grant("ada", "access.view", "all", "allow");
    grant("ada", "access.edit", "all", "allow");
    hand("admin", "ada");
    const auth = authOf("ada", "GET", "/api/access/requests").auth!;
    const held = host.held(rows.get("ada")!).resolved!;
    expect([resolve(held, KEY).allowed, host.allows(auth, KEY, undefined, () => true), host.delegatedTo(auth, KEY)?.from.id]).toEqual([false, false, rows.get("admin")!.id]);
    expect(createRefusal({ me: held, heldByDelegation: host.delegatedTo(auth, KEY) !== null, key: KEY, delegate: rows.get("bob"), startsAt: clock, endsAt: clock + DAY_MS,
      now: clock, maxDays: 30 })).toEqual({ status: 403, code: "delegation_chain" });
    const given = await call(accessRoutes(), "ada", "PATCH", `/api/access/people/${rows.get("bob")!.id}`,
      { version: String(people.permissions.generation()), boxes: [{ area: "departments", action: "approve", set: "add", scope: "all" }] });
    expect(refusal(given)).toEqual([403, "access_above_own"]);
  });

  it("18: never elevates: every other route answers the delegate as before, and a delegate head's own addition still waits", async () => {
    const samples = routeSamples();
    const before = samples.map(({ method, path }) => JSON.stringify(gate("ada", method, path)));
    hand("admin", "ada");
    const moved = samples.filter(({ method, path }, index) => JSON.stringify(gate("ada", method, path)) !== before[index]);
    expect(moved.map(({ method, path }) => `${method} ${path}`)).toContain("GET /api/access/requests");
    for (const { method, path } of moved) {
      expect(`${method} ${path}`).toMatch(/^(?:GET \/api\/access\/requests|POST \/api\/access\/requests\/[\w-]+\/(?:approve|deny))$/);
      expect(gate("ada", method, path)).toEqual({ kind: "allow", scopes: ["client"] });
    }
    hand("admin", "head");
    const asked = await patch("head", "Ops", { add: { members: [CARA] } });
    expect([asked.status, asked.body.code]).toEqual([202, "approval_needed"]);
  });

  it("19: a delegate never decides their own request, nor approves one that adds them; denying it is allowed", async () => {
    hand("admin", "head");
    hand("admin", "ada");
    const own = await ask("head", "Ops", CARA);
    expect(refusal(await decide("head", own.id, "approve"))).toEqual([403, "request_own"]);
    const adds = await ask("head", "Ops", EMAIL.ada);
    const refused = await decide("ada", adds.id, "approve");
    expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "delegation_self_request", "serverError.access.delegationSelfRequest"]);
    expect(roles.get("Ops").members).not.toContain(EMAIL.ada);
    expect((await decide("ada", adds.id, "deny")).status).toBe(200);
  });

  it("20: the gate lets a staff delegate reach the list and the decision with the client scope only, and nobody else", async () => {
    const asked = await ask("head", "Ops", CARA);
    expect(gate("ada", "GET", "/api/access/requests")).toEqual({ kind: "refuse", status: 403, code: "permission_denied", key: "departments.edit" });
    expect(gate("ada", "POST", approvePath(asked.id))).toEqual({ kind: "refuse", status: 403, code: "permission_denied", key: KEY });
    hand("admin", "ada");
    expect(gate("ada", "GET", "/api/access/requests")).toEqual({ kind: "allow", scopes: ["client"] });
    expect(gate("ada", "POST", approvePath(asked.id))).toEqual({ kind: "allow", scopes: ["client"] });
    expect(gate("bob", "POST", approvePath(asked.id))).toEqual({ kind: "refuse", status: 403, code: "permission_denied", key: KEY });
  });

  it("21: lists to the delegate the delegator's departments' pending requests only, each with the delegator", async () => {
    frontDesk();
    const ops = await ask("head", "Ops", CARA);
    await ask("bob", "Front Desk", CARA);
    grant("head", KEY, "headed", "allow");
    hand("head", "ada");
    expect((await requests("ada")).body).toEqual({ requests: [{ ...ops, via: { id: rows.get("head")!.id, name: "head" } }] });
    expect((await requests("admin")).body.requests.every((one: object) => !("via" in one)), "an own decision names nobody").toBe(true);
  });

  it("22: writes one row per decision under a hand-over, by the delegate, with both people", async () => {
    const row = hand("admin", "ada");
    const delegation = { id: row.id, from: { email: EMAIL.admin, name: "admin" }, to: { email: EMAIL.ada, name: "ada" } };
    const first = await ask("head", "Ops", CARA);
    records = [];
    expect((await decide("ada", first.id, "approve")).status).toBe(200);
    const second = await ask("head", "Ops", EMAIL.owner);
    expect((await decide("ada", second.id, "deny")).status).toBe(200);
    const target = { kind: "department", id: "Ops", name: "Ops" };
    expect(records.filter((one) => String(one.action).startsWith("department.request.") && one.action !== "department.request.create")).toEqual([
      { category: "people", action: "department.request.approve", target, after: { person: CARA, request: first.id, delegation } },
      { category: "people", action: "department.request.deny", target, after: { person: EMAIL.owner, request: second.id, delegation } },
    ]);
  });

  it("23: the owner's hand-over lets the delegate decide every department", async () => {
    frontDesk();
    hand("owner", "ada");
    const ops = await ask("head", "Ops", CARA), desk = await ask("bob", "Front Desk", CARA);
    expect((await requests("ada")).body.requests.map((one: { via?: { name: string } }) => one.via?.name)).toEqual(["owner", "owner"]);
    expect([(await decide("ada", ops.id, "approve")).status, (await decide("ada", desk.id, "deny")).status]).toEqual([200, 200]);
  });

  it("24: the platform account is never a delegate", () => {
    const support = people.create({ email: "support@clinicle.example", role: "platform" });
    rows.set("support", support);
    const path = approvePath("dr_x0");
    const before = gate("support", "POST", path);
    // The store keeps people of this clinic only; the create rule (delegations.ts) is what refuses the platform account.
    hand("admin", "support");
    const session = sessionOf(support);
    expect([gate("support", "POST", path), host.delegatedTo({ kind: "session", via: "cookie", scopes: session.scopes, session }, KEY)]).toEqual([before, null]);
  });

  it("25: asks no hand-over when the person's own permissions decide", async () => {
    hand("admin", "ada");
    const asked = await ask("head", "Ops", CARA);
    const inEffect = vi.spyOn(people.permissions.delegations, "inEffect");
    expect((await requests("admin")).status).toBe(200);
    expect((await decide("admin", asked.id, "approve")).status).toBe(200);
    expect(inEffect).not.toHaveBeenCalled();
    expect((await requests("ada")).status).toBe(200);
    expect(inEffect).toHaveBeenCalled();
  });

  it("39: leaves the finance second approver as it was", () => {
    // The people host's, which index.ts hands approveMappingSet (agent-platform/sql-connectors.ts). With one owner and one
    // admin it is true: a mapping set still needs the other one.
    const secondApprover = () => host.secondApprover();
    const approveSet = () => gate("ada", "POST", "/api/agent-platform/mapping-sets/x0/approve");
    const before = [secondApprover(), approveSet()];
    hand("admin", "ada");
    expect([secondApprover(), approveSet()]).toEqual(before);
    expect(before).toEqual([true, { kind: "refuse", status: 403, code: "permission_denied", key: "system.unlisted" }]);
  });

  it("40: only an active person session uses a hand-over: not a script token, a move-in, or a disabled delegate", async () => {
    hand("admin", "ada");
    const asked = await ask("head", "Ops", CARA);
    for (const more of [{ token: true }, { moveIn: "x0" }] as const) {
      const { auth } = authOf("ada", "POST", approvePath(asked.id), more);
      expect(gate("ada", "POST", approvePath(asked.id), more)).toEqual({ kind: "legacy" });
      expect(host.delegatedTo(auth!, KEY)).toBeNull();
      expect(host.requests.approve(auth!, asked.id)).toEqual({ refused: expect.objectContaining({ status: 403, code: "access_forbidden" }) });
    }
    const auth = authOf("ada", "POST", approvePath(asked.id)).auth!;
    people.update(rows.get("ada")!.id, { status: "disabled" });
    expect(refusal(await decide("ada", asked.id, "approve"))).toEqual([403, "permission_denied"]);
    expect(host.delegatedTo(auth, KEY)).toBeNull();
    expect(people.permissions.request(asked.id)?.status).toBe("pending");
  });

  it("41b: a hand-over never undoes an untick on the delegate's own row, made before or after it (decision 5)", async () => {
    rows.set("admin2", people.create({ email: "admin2@clinic.example", name: "admin2", role: "admin" }));
    const asked = await ask("head", "Ops", CARA);
    hand("admin", "admin2");
    hand("admin", "ada");
    grant("admin2", KEY, "all", "deny");
    grant("ada", KEY, "all", "deny");
    for (const name of ["admin2", "ada"]) {
      expect([name, refusal(await decide(name, asked.id, "approve"))]).toEqual([name, [403, "permission_denied"]]);
      expect(host.delegatedTo(authOf(name, "GET", "/api/access/me").auth!, KEY)).toBeNull();
    }
    expect(people.permissions.request(asked.id)?.status).toBe("pending");
    expect(roles.get("Ops").members).not.toContain(CARA);
  });

  it("41: decisions 5 and 6 hold while a hand-over is in effect", async () => {
    rows.set("admin2", people.create({ email: "admin2@clinic.example", name: "admin2", role: "admin" }));
    const platformRoutes = () => createPlatformRoutes({ people, host } as unknown as PlatformRouteDeps);
    const answers = async () => [
      refusal(await call(accessRoutes(), "admin", "PATCH", `/api/access/people/${rows.get("admin2")!.id}`,
        { version: String(people.permissions.generation()), boxes: [{ area: "bots", action: "delete", set: "remove" }] })),
      refusal(await call(accessRoutes(), "admin", "PATCH", `/api/access/people/${rows.get("owner")!.id}`,
        { version: String(people.permissions.generation()), boxes: [{ area: "bots", action: "delete", set: "remove" }] })),
      refusal(await call(peopleRoutes(), "admin", "POST", "/api/people/owner", { personId: rows.get("admin")!.id })),
      refusal(await call(platformRoutes(), "admin", "POST", "/api/platform/owner", { personId: rows.get("admin")!.id, reason: "a reason" })),
    ];
    const before = await answers();
    hand("owner", "admin");
    expect(await answers()).toEqual(before);
    expect(before).toEqual([[403, "access_owner_only"], [403, "access_role_fixed"], [403, "owner_only"], [403, "platform_only"]]);
    expect(people.owner()!.id).toBe(rows.get("owner")!.id);
  });
});
