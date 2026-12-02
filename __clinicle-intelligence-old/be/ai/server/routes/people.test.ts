// A16, A17: the clinic's people over HTTP. Who may list, add, change and reset whom (A§3.7), the temporary password shown
// once, the owner's hand-over, and a person's own password change.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { createPeopleHost, type PeopleHost } from "../host/people-host.ts";
import { hashPassword } from "../password-hash.ts";
import { createPasswordSignIn } from "../password-signin.ts";
import { watchPersonSessions } from "../person-sessions.ts";
import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX, scopesOf, type PeopleStore, type Person, type PersonRole } from "../people-store.ts";
import { platformRoute } from "../permissions/platform.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type SessionRecord } from "../sessions.ts";
import { createTeamRoles, type TeamRoles } from "../team-roles.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPeopleRoutes, type PeopleRouteDeps } from "./people.ts";
import { PASS, type RouteContext } from "./table.ts";

const CHEAP = { logN: 14 } as const;
const hash = (password: string) => hashPassword(password, CHEAP);
let dir: string;
let people: PeopleStore;
let roles: TeamRoles;
let host: PeopleHost;
let sessions: SessionRegistry;
let record: Mock<PeopleRouteDeps["record"]>;
let departments: string[];
let signInLists: { admins: string[]; members: string[] };
/** When set, how the next requests' bodies arrive (by default at once). */
let bodyArrives: (() => Promise<unknown>) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-people-routes-"));
  signInLists = { admins: [], members: [] };
  people = createPeopleStore(join(dir, PEOPLE_FILE));
  roles = createTeamRoles(dir);
  host = createPeopleHost({ people, signInList: () => signInLists, excluded: () => false, roles: () => roles });
  sessions = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopesSnapshot: host.emailScopes });
  watchPersonSessions(people, sessions);
  record = vi.fn<PeopleRouteDeps["record"]>();
  departments = ["Nursing", "Front Desk"];
  bodyArrives = undefined;
});
afterEach(async () => {
  sessions.close();
  people.close();
  await removeTempDir(dir);
});

interface Reply { status: number; body: any; headers: Record<string, string> }

async function call(auth: RequestAuth, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply | "pass"> {
  const reply: Reply = { status: 0, body: undefined, headers: {} };
  const routes = createPeopleRoutes({
    people, roles: () => roles, departments: () => departments, host,
    passwordSignIn: createPasswordSignIn({ people, dummyHash: hash("nobody has this password"), hash }),
    sessions, cookieName: "omb_session_test", hash, record,
  });
  const answered = await routes({
    req: { headers: { host: "clinic.example", "x-forwarded-proto": "https", ...headers }, socket: { remoteAddress: "203.0.113.9" } } as never,
    res: { setHeader: (name: string, value: string) => { reply.headers[name.toLowerCase()] = String(value); } } as never,
    url: new URL(`http://x${path}`), path: new URL(`http://x${path}`).pathname, method, auth,
    json: ((_res: unknown, status: number, value: unknown) => { reply.status = status; reply.body = value; }) as never,
    readBody: (async () => (bodyArrives ? bodyArrives() : body)) as never,
  } as RouteContext);
  return answered === PASS ? "pass" : reply;
}
const reply = async (...args: Parameters<typeof call>) => {
  const answer = await call(...args);
  if (answer === "pass") throw new Error("the people routes passed on this request");
  return answer;
};

const signedIn = (person: Person): RequestAuth => {
  const scopes = scopesOf(person.role);
  return { kind: "session", via: "cookie", scopes, session: {
    id: `s_${person.id}`, label: "Browser", scopes, createdAt: Date.now(), lastSeenAt: Date.now(), expiresAt: Date.now() + 60_000, tokenHash: "x",
    userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }),
  } as SessionRecord };
};
const add = (email: string, role: PersonRole, extra: { departments?: string[]; head?: string[] } = {}) => {
  const person = people.create({ email, role });
  for (const department of extra.departments ?? []) {
    const entry = roles.get(department);
    roles.set(department, { ...entry, members: [...entry.members, email], managers: [...entry.managers, ...(extra.head?.includes(department) ? [email] : [])] });
  }
  return person;
};
const SERVICE: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

describe("GET /api/people", () => {
  it("lists every clinic person (never a platform admin) for the owner and admins, with departments and heads", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    add("support@clinicle.example", "platform");
    for (const viewer of [owner, admin]) {
      const listed = await reply(signedIn(viewer), "GET", "/api/people");
      expect(listed.status).toBe(200);
      expect(listed.body.people.map((p: { email: string }) => p.email)).toEqual(["owner@clinic.example", "admin@clinic.example", "head@clinic.example"]);
      expect(listed.body.ownerId).toBe(owner.id);
      expect(listed.body.you).toBe(viewer.id);
    }
    const head = (await reply(signedIn(owner), "GET", "/api/people")).body.people[2];
    expect(head).toMatchObject({ role: "staff", status: "active", departments: ["Nursing"], heads: ["Nursing"], mustChangePassword: false, lastSignInAt: null });
    expect(head).not.toHaveProperty("passwordHash");
  });

  it("lists a head only the people of the departments they head", async () => {
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    add("nurse@clinic.example", "staff", { departments: ["Nursing"] });
    add("desk@clinic.example", "staff", { departments: ["Front Desk"] });
    add("admin@clinic.example", "admin");
    const listed = await reply(signedIn(head), "GET", "/api/people");
    expect(listed.status).toBe(200);
    expect(listed.body.people.map((p: { email: string }) => p.email)).toEqual(["head@clinic.example", "nurse@clinic.example"]);
  });

  it("refuses staff, the platform admin and a service caller", async () => {
    const staff = add("staff@clinic.example", "staff");
    const platform = add("support@clinicle.example", "platform");
    for (const auth of [signedIn(staff), signedIn(platform), SERVICE]) {
      const refused = await reply(auth, "GET", "/api/people");
      expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "admin_only", "serverError.people.adminOnly"]);
    }
  });

  it("leaves other paths alone", async () => {
    expect(await call(SERVICE, "GET", "/api/peoplex")).toBe("pass");
    expect(await call(SERVICE, "GET", "/api/teams/people")).toBe("pass");
  });
});

describe("POST /api/people", () => {
  it("returns the temporary password once, never stored or logged in clear, and the person must change it", async () => {
    const owner = add("owner@clinic.example", "owner");
    const made = await reply(signedIn(owner), "POST", "/api/people", { email: "New@Clinic.example", name: "Nia", role: "staff" });
    expect(made.status).toBe(201);
    expect(made.headers["cache-control"]).toBe("no-store");
    expect(made.body.temporaryPassword).toMatch(/^[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){3}$/);
    expect(made.body.person).toMatchObject({ email: "new@clinic.example", name: "Nia", role: "staff", mustChangePassword: true });
    const row = people.byEmail("new@clinic.example")!;
    expect(row.mustChangePassword).toBe(true);
    expect(made.body.expiresAt).toBe(row.tempPasswordExpiresAt);
    expect(people.passwordHash(row.id)).not.toContain(made.body.temporaryPassword);
    expect(record).toHaveBeenCalledTimes(1);
    const [, row_] = record.mock.calls[0]!;
    expect(row_).toMatchObject({ category: "people", action: "account.create", target: { kind: "person", id: row.id, name: "new@clinic.example" }, after: { email: "new@clinic.example", role: "staff", departments: [] } });
    expect(JSON.stringify(record.mock.calls)).not.toContain(made.body.temporaryPassword);
  });

  it("a head's new person joins the department named", async () => {
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    const made = await reply(signedIn(head), "POST", "/api/people", { email: "nurse@clinic.example", role: "staff", departments: ["Nursing"] });
    expect(made.status).toBe(201);
    expect(roles.get("Nursing").members).toContain("nurse@clinic.example");
    expect(made.body.person.departments).toEqual(["Nursing"]);
    const elsewhere = await reply(signedIn(head), "POST", "/api/people", { email: "desk@clinic.example", role: "staff", departments: ["Front Desk"] });
    expect([elsewhere.status, elsewhere.body.code]).toEqual([403, "not_your_department"]);
    expect(people.byEmail("desk@clinic.example")).toBeUndefined();
  });

  it("refuses a department that does not exist, and adds nobody", async () => {
    const owner = add("owner@clinic.example", "owner");
    const refused = await reply(signedIn(owner), "POST", "/api/people", { email: "x@clinic.example", role: "staff", departments: ["Pharmacy"] });
    expect([refused.status, refused.body.code]).toEqual([404, "no_department"]);
    expect(people.byEmail("x@clinic.example")).toBeUndefined();
  });

  it("adds to a department only team-roles.json has (no sidebar section), as the owner and as its head", async () => {
    const owner = add("owner@clinic.example", "owner");
    const head = add("head@clinic.example", "staff", { departments: ["Lab"], head: ["Lab"] });
    expect(departments).not.toContain("Lab");
    expect((await reply(signedIn(owner), "POST", "/api/people", { email: "x@clinic.example", role: "staff", departments: ["Lab"] })).status).toBe(201);
    expect((await reply(signedIn(head), "POST", "/api/people", { email: "y@clinic.example", role: "staff", departments: ["Lab"] })).status).toBe(201);
    expect(roles.get("Lab").members).toEqual(expect.arrayContaining(["x@clinic.example", "y@clinic.example"]));
  });

  it("refuses an address that already has an account", async () => {
    const owner = add("owner@clinic.example", "owner");
    add("ada@clinic.example", "staff");
    const refused = await reply(signedIn(owner), "POST", "/api/people", { email: "ADA@clinic.example", role: "staff" });
    expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([409, "person_exists", "serverError.people.exists"]);
  });

  it("an address that already signs in through the sign-in lists: a head is refused, an admin may make staff but not an admin identity, the owner may do both", async () => {
    signInLists = { admins: ["boss@clinic.example"], members: ["@clinic.example"] };
    const owner = add("owner@clinic.example", "owner");
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    const admin = add("admin@clinic.example", "admin");
    expect(host.scopesForEmail("boss@clinic.example")).toEqual(["admin", "client"]);
    for (const email of ["boss@clinic.example", "listed@clinic.example"]) {
      const refused = await reply(signedIn(head), "POST", "/api/people", { email, role: "staff", departments: ["Nursing"] });
      expect([refused.status, refused.body.code, refused.body.errorKey]).toEqual([403, "admin_only", "serverError.people.adminOnly"]);
      expect(refused.body.temporaryPassword).toBeUndefined();
      expect(people.byEmail(email)).toBeUndefined();
    }
    const adminBoss = await reply(signedIn(admin), "POST", "/api/people", { email: "boss@clinic.example", role: "staff" });
    expect([adminBoss.status, adminBoss.body.code, adminBoss.body.errorKey]).toEqual([403, "owner_only", "serverError.people.ownerOnly"]);
    expect(adminBoss.body.temporaryPassword).toBeUndefined();
    expect(people.byEmail("boss@clinic.example")).toBeUndefined();
    expect(host.scopesForEmail("boss@clinic.example")).toEqual(["admin", "client"]);
    expect((await reply(signedIn(admin), "POST", "/api/people", { email: "listed@clinic.example", role: "staff" })).status).toBe(201);
    expect(roles.get("Nursing").members).not.toContain("boss@clinic.example");
    expect((await reply(signedIn(owner), "POST", "/api/people", { email: "boss@clinic.example", role: "staff" })).status).toBe(201);
  });

  it("an address with a list entry for nobody (not listed) is added as before", async () => {
    signInLists = { admins: ["boss@clinic.example"], members: [] };
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    expect((await reply(signedIn(head), "POST", "/api/people", { email: "nurse@clinic.example", role: "staff", departments: ["Nursing"] })).status).toBe(201);
  });

  it("a department that fails to save leaves no account and keeps a membership the address already had (K21)", async () => {
    const owner = add("owner@clinic.example", "owner");
    departments = ["Nursing", "Desk"];
    roles.set("Nursing", { ...roles.get("Nursing"), members: ["new@clinic.example"] });
    roles.set("Desk", { ...roles.get("Desk"), members: Array.from({ length: 500 }, (_, i) => `p${i}@clinic.example`) });
    const failed = await call(signedIn(owner), "POST", "/api/people", { email: "new@clinic.example", role: "staff", departments: ["Nursing", "Desk"] }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(RangeError);
    expect(people.byEmail("new@clinic.example")).toBeUndefined();
    expect(roles.get("Nursing").members).toEqual(["new@clinic.example"]);
    expect(roles.get("Desk").members).toHaveLength(500);
  });

  it("C23: a head makes staff for the departments they head, never an admin", async () => {
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    const admin = await reply(signedIn(head), "POST", "/api/people", { email: "a2@clinic.example", role: "admin", departments: ["Nursing"] });
    expect([admin.status, admin.body.code]).toEqual([403, "owner_only"]);
    expect((await reply(signedIn(head), "POST", "/api/people", { email: "x@clinic.example", role: "staff" })).status, "no department").toBe(403);
    expect(people.byEmail("a2@clinic.example")).toBeUndefined();
    expect(people.byEmail("x@clinic.example")).toBeUndefined();
  });

  it("X13: a head's new person whose second department fails to save: no account, no department change, the request fails", async () => {
    departments = ["Nursing", "Desk"];
    roles.set("Desk", { ...roles.get("Desk"), members: Array.from({ length: 499 }, (_, i) => `p${i}@clinic.example`) });
    const head = add("head@clinic.example", "staff", { departments: ["Nursing", "Desk"], head: ["Nursing", "Desk"] });
    const nursing = roles.get("Nursing");
    const failed = await call(signedIn(head), "POST", "/api/people", { email: "new@clinic.example", role: "staff", departments: ["Nursing", "Desk"] }).catch((error: unknown) => error);
    // Thrown to the route table, which answers 500.
    expect(failed).toBeInstanceOf(RangeError);
    expect(people.byEmail("new@clinic.example")).toBeUndefined();
    expect(roles.get("Nursing")).toEqual(nursing);
    expect(roles.get("Desk").members).toHaveLength(500);
    expect(roles.get("Desk").members).not.toContain("new@clinic.example");
    expect(record).not.toHaveBeenCalled();
  });

  it("an admin account is the owner's to make", async () => {
    add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const refused = await reply(signedIn(admin), "POST", "/api/people", { email: "a2@clinic.example", role: "admin" });
    expect([refused.status, refused.body.code]).toEqual([403, "owner_only"]);
    expect(people.byEmail("a2@clinic.example")).toBeUndefined();
  });

  it("refuses a body that is not a person, and an owner or platform role", async () => {
    const owner = add("owner@clinic.example", "owner");
    expect((await reply(signedIn(owner), "POST", "/api/people", { email: "x@clinic.example", role: "staff", extra: 1 })).body.code).toBe("invalid_body");
    expect((await reply(signedIn(owner), "POST", "/api/people", { email: "not an email", role: "staff" })).body.code).toBe("invalid_email");
    expect((await reply(signedIn(owner), "POST", "/api/people", { email: "x@clinic.example", name: "n".repeat(121), role: "staff" })).body.code).toBe("invalid_name");
    for (const role of ["owner", "platform"]) expect((await reply(signedIn(owner), "POST", "/api/people", { email: "x@clinic.example", role })).body.code).toBe("invalid_role");
  });

  it("refuses staff", async () => {
    const staff = add("staff@clinic.example", "staff");
    const refused = await reply(signedIn(staff), "POST", "/api/people", { email: "x@clinic.example", role: "staff" });
    expect([refused.status, refused.body.code]).toEqual([403, "admin_only"]);
  });
});

describe("PATCH /api/people/:id", () => {
  it("changes a person as the matrix allows and records what changed", async () => {
    const owner = add("owner@clinic.example", "owner");
    const staff = add("staff@clinic.example", "staff");
    const changed = await reply(signedIn(owner), "PATCH", `/api/people/${staff.id}`, { role: "admin", name: "Sam" });
    expect(changed.status).toBe(200);
    expect(changed.body.person).toMatchObject({ role: "admin", name: "Sam" });
    expect(record.mock.calls.at(-1)![1]).toMatchObject({ action: "account.update", changed: ["name", "role"], before: { name: "", role: "staff" }, after: { name: "Sam", role: "admin" } });
  });

  it("protects the owner, refuses yourself and an admin changing an admin", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const other = add("other@clinic.example", "admin");
    expect((await reply(signedIn(admin), "PATCH", `/api/people/${owner.id}`, { status: "disabled" })).body.code).toBe("owner_protected");
    expect((await reply(signedIn(owner), "PATCH", `/api/people/${owner.id}`, { role: "staff" })).body.code).toBe("owner_protected");
    expect((await reply(signedIn(admin), "PATCH", `/api/people/${admin.id}`, { status: "disabled" })).body.code).toBe("self");
    expect((await reply(signedIn(admin), "PATCH", `/api/people/${other.id}`, { status: "disabled" })).body.code).toBe("owner_only");
    expect(people.get(other.id)!.status).toBe("active");
  });

  it("answers 404 for nobody and 400 for a bad change", async () => {
    const owner = add("owner@clinic.example", "owner");
    expect((await reply(signedIn(owner), "PATCH", "/api/people/u_AAAAAAAAAAAAAAAA", { name: "x" })).status).toBe(404);
    const staff = add("staff@clinic.example", "staff");
    expect((await reply(signedIn(owner), "PATCH", `/api/people/${staff.id}`, { status: "gone" })).body.code).toBe("invalid_body");
    expect((await reply(signedIn(owner), "PATCH", `/api/people/${staff.id}`, {})).body.code).toBe("invalid_body");
  });

  it("disabling ends the person's sessions", async () => {
    const owner = add("owner@clinic.example", "owner");
    const staff = add("staff@clinic.example", "staff");
    const issued = sessions.issue({ label: "x", scopes: ["client"], userId: `${PERSON_SESSION_PREFIX}${staff.id}`, email: staff.email });
    expect((await reply(signedIn(owner), "PATCH", `/api/people/${staff.id}`, { status: "disabled" })).status).toBe(200);
    expect(sessions.isLive(issued.session.id)).toBe(false);
  });
});

describe("POST /api/people/:id/password-reset", () => {
  it("gives a new temporary password once and ends the person's sessions", async () => {
    const admin = add("admin@clinic.example", "admin");
    const staff = add("staff@clinic.example", "staff");
    const issued = sessions.issue({ label: "x", scopes: ["client"], userId: `${PERSON_SESSION_PREFIX}${staff.id}`, email: staff.email });
    const reset = await reply(signedIn(admin), "POST", `/api/people/${staff.id}/password-reset`);
    expect(reset.status).toBe(200);
    expect(reset.headers["cache-control"]).toBe("no-store");
    expect(reset.body.temporaryPassword).toMatch(/^[\w]{4}-/);
    expect(people.get(staff.id)!.mustChangePassword).toBe(true);
    expect(sessions.isLive(issued.session.id)).toBe(false);
    expect(record.mock.calls.at(-1)![1]).toMatchObject({ action: "account.password-reset", target: { id: staff.id } });
    expect(JSON.stringify(record.mock.calls)).not.toContain(reset.body.temporaryPassword);
  });

  it("an admin's reset is the owner's", async () => {
    add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const other = add("other@clinic.example", "admin");
    expect((await reply(signedIn(admin), "POST", `/api/people/${other.id}/password-reset`)).body.code).toBe("owner_only");
  });
});

describe("A17: POST /api/people/owner", () => {
  it("the owner hands over to an active admin; the old owner becomes an admin; recorded", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const handed = await reply(signedIn(owner), "POST", "/api/people/owner", { personId: admin.id });
    expect(handed.status).toBe(200);
    expect([handed.body.owner.id, handed.body.owner.role, handed.body.previous.id, handed.body.previous.role]).toEqual([admin.id, "owner", owner.id, "admin"]);
    expect(people.owner()!.id).toBe(admin.id);
    expect(record.mock.calls.at(-1)![1]).toMatchObject({ category: "people", action: "clinic-owner.transfer", target: { kind: "person", id: admin.id }, before: { owner: "owner@clinic.example" }, after: { owner: "admin@clinic.example" } });
  });

  it("refuses staff as the new owner, and an admin who is not the owner", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const staff = add("staff@clinic.example", "staff");
    const toStaff = await reply(signedIn(owner), "POST", "/api/people/owner", { personId: staff.id });
    expect([toStaff.status, toStaff.body.code]).toEqual([409, "not_admin"]);
    const byAdmin = await reply(signedIn(admin), "POST", "/api/people/owner", { personId: admin.id });
    expect([byAdmin.status, byAdmin.body.code]).toEqual([403, "owner_only"]);
    expect(people.owner()!.id).toBe(owner.id);
  });
});

describe("POST /api/me/password", () => {
  it("checks the current password, sets the new one, ends the other sessions and hands this browser a new one", async () => {
    const staff = people.create({ email: "staff@clinic.example", role: "staff", passwordHash: await hash("the current password") });
    const other = sessions.issue({ label: "phone", scopes: ["client"], userId: `${PERSON_SESSION_PREFIX}${staff.id}`, email: staff.email });
    const changed = await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "the current password", newPassword: "a brand new password" });
    expect(changed.status).toBe(200);
    expect(changed.headers["set-cookie"]).toMatch(/^omb_session_test=omb_sess_/);
    expect(sessions.isLive(other.session.id)).toBe(false);
    expect(sessions.isLive(changed.body.session.id)).toBe(true);
    expect((await createPasswordSignIn({ people, dummyHash: hash("x"), hash }).check(staff.email, "a brand new password")).ok).toBe(true);
    expect(record.mock.calls.at(-1)![1]).toMatchObject({ action: "account.password-change", target: { id: staff.id } });
  });

  it("refuses a wrong current password (counted toward the lockout), a weak one and the same one", async () => {
    const staff = people.create({ email: "staff@clinic.example", role: "staff", passwordHash: await hash("the current password") });
    const wrong = await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "not the password", newPassword: "a brand new password" });
    expect([wrong.status, wrong.body.code]).toEqual([401, "password_wrong"]);
    expect((await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "the current password", newPassword: "short" })).body.code).toBe("password_weak");
    expect((await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "the current password", newPassword: "the current password" })).body.code).toBe("password_same");
    for (let i = 0; i < 9; i += 1) await call(signedIn(staff), "POST", "/api/me/password", { currentPassword: "not the password", newPassword: "a brand new password" });
    expect((await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "the current password", newPassword: "a brand new password" })).status).toBe(429);
  });

  it("counts a burst of wrong current passwords as they start (DECISIONS 112)", async () => {
    const staff = people.create({ email: "staff@clinic.example", role: "staff", passwordHash: await hash("the current password") });
    const burst = await Promise.all(Array.from({ length: 20 }, () => reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "not the password", newPassword: "a brand new password" })));
    expect(burst.filter((answer) => answer.body.code === "password_wrong")).toHaveLength(10);
    expect(burst.filter((answer) => answer.body.code === "too_many")).toHaveLength(10);
  });

  it("holds no try while a request's body is still arriving (DECISIONS 112)", async () => {
    const staff = people.create({ email: "staff@clinic.example", role: "staff", passwordHash: await hash("the current password") });
    let arrive!: (value: unknown) => void;
    const arrived = new Promise((resolve) => (arrive = resolve));
    bodyArrives = () => arrived;
    const held = Array.from({ length: 12 }, () => reply(signedIn(staff), "POST", "/api/me/password", {}));
    await new Promise((resolve) => setTimeout(resolve, 10));
    bodyArrives = undefined;
    expect((await reply(signedIn(staff), "POST", "/api/me/password", { currentPassword: "the current password", newPassword: "a brand new password" })).status).toBe(200);
    arrive(null);
    expect((await Promise.all(held)).map((answer) => answer.body.code)).toEqual(Array(12).fill("missing"));
  });

  it("answers 404 to a session with no account behind it", async () => {
    const noPassword = add("staff@clinic.example", "staff");
    expect((await reply(signedIn(noPassword), "POST", "/api/me/password", { currentPassword: "x", newPassword: "a brand new password" })).body.code).toBe("no_account");
    expect((await reply({ kind: "loopback", scopes: ["admin", "client"] }, "POST", "/api/me/password", { currentPassword: "x", newPassword: "y" })).body.code).toBe("no_account");
  });
});

describe("Clinicle support's notices to the owner and admins", () => {
  const NOTICES = "/api/clinic/support-notices";
  const notice = (reason = "The owner is away and asked by phone.") =>
    people.addSupportNotice({ action: "password-reset", actorEmail: "sara@clinicle.example", targetId: "u_x", targetEmail: "adam@clinic.example", targetName: "Adam", reason });

  it("lists them, newest first, for the owner and for an admin, with the wire shape, no-store", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const first = notice("first reason here");
    const second = notice("second reason here");
    for (const viewer of [owner, admin]) {
      const listed = await reply(signedIn(viewer), "GET", NOTICES);
      expect(listed.status).toBe(200);
      expect(listed.headers["cache-control"]).toBe("no-store");
      expect(listed.body.notices.map((n: { id: string }) => n.id)).toEqual([second.id, first.id]);
      expect(listed.body.notices[0]).toEqual({ id: second.id, at: second.at, action: "password-reset", actorEmail: "sara@clinicle.example", target: { id: "u_x", email: "adam@clinic.example", name: "Adam" }, reason: "second reason here" });
    }
  });

  it("is for the owner and admins only: staff, a head and the platform admin are refused; scope is admin and the platform page cannot reach it", async () => {
    add("owner@clinic.example", "owner");
    const staff = add("staff@clinic.example", "staff");
    const head = add("head@clinic.example", "staff", { departments: ["Nursing"], head: ["Nursing"] });
    const support = add("support@clinicle.example", "platform");
    notice();
    for (const viewer of [staff, head, support]) {
      const refused = await reply(signedIn(viewer), "GET", NOTICES);
      expect([refused.status, refused.body.code], viewer.email).toEqual([403, "admin_only"]);
      expect((await reply(signedIn(viewer), "POST", `${NOTICES}/seen`, { upTo: Date.now() })).status).toBe(403);
    }
    expect([requiredScope("GET", NOTICES), requiredScope("POST", `${NOTICES}/seen`)]).toEqual(["admin", "admin"]);
    expect([platformRoute("GET", NOTICES), platformRoute("POST", `${NOTICES}/seen`)]).toEqual([null, null]);
  });

  it("answers nothing, and ignores a dismissal, where no person is signed in", async () => {
    notice();
    const local: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    expect((await reply(local, "GET", NOTICES)).body).toEqual({ notices: [] });
    expect(await reply(local, "POST", `${NOTICES}/seen`, { upTo: Date.now() })).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("hides what a person dismissed from that person only", async () => {
    const owner = add("owner@clinic.example", "owner");
    const admin = add("admin@clinic.example", "admin");
    const old = notice("an older reason");
    const heard = vi.fn();
    people.onChange(heard);
    expect((await reply(signedIn(admin), "POST", `${NOTICES}/seen`, { upTo: old.at })).body).toEqual({ ok: true });
    expect(heard).not.toHaveBeenCalled();
    expect((await reply(signedIn(admin), "GET", NOTICES)).body.notices).toEqual([]);
    expect((await reply(signedIn(owner), "GET", NOTICES)).body.notices).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = notice("a newer reason");
    expect(heard).toHaveBeenCalled();
    expect((await reply(signedIn(admin), "GET", NOTICES)).body.notices.map((n: { id: string }) => n.id)).toEqual([newer.id]);
  });

  it("refuses a dismissal that is not a whole time, or is more than a minute ahead", async () => {
    const admin = add("admin@clinic.example", "admin");
    for (const body of [{}, { upTo: "1" }, { upTo: 1.5 }, { upTo: -1 }, { upTo: Date.now() + 120_000 }, { upTo: 1, extra: true }]) {
      const refused = await reply(signedIn(admin), "POST", `${NOTICES}/seen`, body);
      expect([refused.status, refused.body.code], JSON.stringify(body)).toEqual([400, "invalid_body"]);
    }
    expect(people.supportSeen(admin.id)).toBe(0);
  });

  it("shows at most 20 and none older than 90 days", async () => {
    const admin = add("admin@clinic.example", "admin");
    const raw = new DatabaseSync(join(dir, PEOPLE_FILE));
    const put = (id: string, at: number) => raw.prepare("INSERT INTO support_notices (id, at, action, actor_email, target_id, target_email, reason, workspace_id) VALUES (?, ?, 'password-reset', 's@x.example', 'u', 'a@x.example', 'a reason here', ?)").run(id, at, people.workspaceId);
    put("sn_old", Date.now() - 91 * 86_400_000);
    for (let n = 0; n < 2; n += 1) put(`sn_${n}`, Date.now() - 1_000 + n);
    const ids = async () => ((await reply(signedIn(admin), "GET", NOTICES)).body.notices as Array<{ id: string }>).map((n) => n.id);
    expect(await ids()).toEqual(["sn_1", "sn_0"]);
    for (let n = 2; n < 25; n += 1) put(`sn_${n}`, Date.now() - 1_000 + n);
    raw.close();
    const listed = await ids();
    expect(listed).toHaveLength(20);
    expect(listed[0]).toBe("sn_24");
  });
});

describe("SPEC-P6 T test 14: another organisation's person answers as a missing one", () => {
  it("on PATCH /api/people/:id, its password reset and the owner hand-over", async () => {
    const owner = add("owner@clinic.example", "owner");
    add("admin@clinic.example", "admin");
    const foreign = "u_otherpersonxxxxx";
    const missing = "u_missingpersonxxx";
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id)
      VALUES ('${foreign}', 'admin@other.test', 'Other Admin', 'admin', 'active', 'hash', 1, 1, 'ws_other')`);
    const before = db.prepare("SELECT * FROM people ORDER BY rowid").all();
    db.close();
    const of = async (id: string, method: string, path: string, body?: unknown) =>
      JSON.stringify(await reply(signedIn(owner), method, path.replace("<id>", id), body)).replaceAll(id, "<id>");
    for (const [method, path, body] of [
      ["PATCH", "/api/people/<id>", { name: "Renamed" }],
      ["PATCH", "/api/people/<id>", { status: "disabled" }],
      ["POST", "/api/people/<id>/password-reset", undefined],
    ] as const) {
      const foreignAnswer = await of(foreign, method, path, body);
      expect({ route: `${method} ${path}`, answer: foreignAnswer }).toEqual({ route: `${method} ${path}`, answer: await of(missing, method, path, body) });
      expect(foreignAnswer).toMatch(/"status":404/);
    }
    const handOver = async (id: string) => JSON.stringify(await reply(signedIn(owner), "POST", "/api/people/owner", { personId: id })).replaceAll(id, "<id>");
    expect(await handOver(foreign)).toBe(await handOver(missing));
    const after = new DatabaseSync(join(dir, PEOPLE_FILE));
    expect(after.prepare("SELECT * FROM people ORDER BY rowid").all()).toEqual(before);
    after.close();
  });
});

describe("SPEC-P6 T test 13: a workspace id the request carries is never used", () => {
  it("changes nothing GET /api/people answers, from the query, the body or a header", async () => {
    const owner = add("owner@clinic.example", "owner");
    add("staff@clinic.example", "staff");
    const db = new DatabaseSync(join(dir, PEOPLE_FILE));
    db.exec(`INSERT INTO people (id, email, name, role, status, password_hash, created_at, updated_at, workspace_id)
      VALUES ('u_otherpersonxxxxx', 'admin@other.test', 'Other Admin', 'admin', 'active', 'hash', 1, 1, 'ws_other')`);
    db.close();
    const plain = await reply(signedIn(owner), "GET", "/api/people");
    const forged = await reply(signedIn(owner), "GET", "/api/people?workspaceId=ws_other&workspace_id=ws_other", { workspaceId: "ws_other", workspace_id: "ws_other" },
      { "x-organization-id": "ws_other", "x-workspace-id": "ws_other", "x-organization-domain": "other.test" });
    expect(forged).toEqual(plain);
    expect(JSON.stringify(plain)).not.toContain("other.test");
  });
});
