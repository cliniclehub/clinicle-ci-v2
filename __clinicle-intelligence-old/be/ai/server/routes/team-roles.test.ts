import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { GENERAL_SEGMENT, TEAM_ROLES_PATH, teamPeoplePath, type TeamRolesListing } from "../../shared/team-roles.ts";
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import { DATA_DIR } from "../config.ts";
import { createTeamRolesHost } from "../host/team-roles-host.ts";
import { closeMessageDb } from "../message-db.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { Store } from "../store.ts";
import { createTeamPeople } from "../team-people.ts";
import { PASS } from "./table.ts";

const ADA = "ada@acme.test", BOB = "bob@acme.test", CLEO = "cleo@acme.test", DAN = "dan@acme.test";

const session = (email: string, over: Partial<SessionRecord> = {}): RequestAuth => {
  const record: SessionRecord = {
    id: `s-${email}`, tokenHash: "0".repeat(64), label: "Desktop", scopes: ["client"], createdAt: 1_000, lastSeenAt: 1_000, expiresAt: 9_000,
    email, teamRole: "member", membershipAuthority: "team", ...over,
  };
  return { kind: "session", scopes: record.scopes, session: record, via: "cookie" } as RequestAuth;
};
const ADMIN = session(ADA, { scopes: ["admin", "client"], teamRole: "admin" });
const LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;

type Answer = { status: number; body: Record<string, unknown> };
type AccountRow = { email: string; name: string; role: "owner" | "admin" | "staff" | "platform"; status: "active" | "disabled" };
function world(options: { teamCloud?: boolean; signIn?: SignInAllowList; sections?: string[]; accounts?: AccountRow[] } = {}) {
  const teamCloud = options.teamCloud ?? true;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-team-roles-routes-"));
  const people = createTeamPeople(dataDir);
  for (const email of [ADA, BOB, CLEO, DAN]) people.seen(email, email === ADA ? "admin" : "member");
  let signIn = options.signIn ?? { admins: [], members: [] };
  const configSaved: Array<() => void> = [];
  const records: Array<{ auth: RequestAuth; row: Record<string, unknown> }> = [];
  let broadcasts = 0;
  const sections = options.sections ?? ["Sales", "Ops", "@general"];
  const rows = options.accounts;
  const accountsChanged: Array<() => void> = [];
  // As host/people-host.ts scopesForEmail: a person's row decides, else the sign-in list.
  const accounts = rows ? {
    people: () => rows,
    scopes: (email: string) => {
      const row = rows.find((one) => one.email === email.trim().toLowerCase());
      return row ? (row.status === "active" && row.role !== "platform" ? ["client" as const] : null) : allowedScopes(email, signIn);
    },
    onChange: (listener: () => void) => { accountsChanged.push(listener); },
  } : undefined;
  const host = createTeamRolesHost({
    dataDir, teamCloud, people: teamCloud ? people : null, signInList: () => signIn, signedIn: () => [{ email: "erin@acme.test" }, { email: "x@else.test" }, {}],
    sections: () => sections, nameOf: (email) => (email === ADA ? "Ada Lovelace" : undefined), changed: () => { broadcasts += 1; },
    record: (auth, row) => { records.push({ auth, row }); }, onConfigSaved: (listener) => { configSaved.push(listener); }, ...(accounts ? { accounts } : {}),
  });
  const call = async (auth: RequestAuth, method: string, path: string, body?: unknown): Promise<Answer & { passed?: boolean }> => {
    const answer = {} as Answer;
    const json = ((_res: ServerResponse, status: number, sent: Record<string, unknown>) => { answer.status = status; answer.body = sent; }) as never;
    const out = await host.routes({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}`), path, method, auth, json,
      readBody: (async () => body) as never });
    return out === PASS ? { ...answer, passed: true } : answer;
  };
  const list = async (auth: RequestAuth) => call(auth, "GET", TEAM_ROLES_PATH);
  const put = async (auth: RequestAuth, department: string, body: unknown) => call(auth, "PUT", teamPeoplePath(department), body);
  const patch = async (auth: RequestAuth, department: string, body: unknown) => call(auth, "PATCH", teamPeoplePath(department), body);
  return {
    host, people, records, call, list, put, patch, dataDir,
    get broadcasts() { return broadcasts; },
    setSignIn(next: SignInAllowList) { signIn = next; for (const listener of configSaved) listener(); },
    accountsChanged() { for (const listener of accountsChanged) listener(); },
  };
}

describe("GET /api/teams/people", () => {
  it("shows an admin every named department, each with its people, and the people to pick from", async () => {
    const team = world();
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    const answer = await team.list(ADMIN);
    expect(answer.status).toBe(200);
    const body = answer.body as unknown as TeamRolesListing;
    expect(body.admin).toBe(true);
    expect(body.teams).toEqual([
      { department: "Sales", members: [BOB, CLEO], managers: [CLEO], access: "view" },
      { department: "Ops", members: [], managers: [], access: "chat" },
      { department: "@general", members: [], managers: [], access: "chat" },
    ]);
    expect(body.people).toEqual([{ email: ADA, name: "Ada Lovelace" }, { email: BOB }, { email: CLEO }, { email: DAN }]);
    expect((await team.list(LOOPBACK)).status, "the desktop app's own owner").toBe(200);
  });

  it("shows a manager only the departments they manage, and refuses everyone else", async () => {
    const team = world();
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    team.host.roles.set("Ops", { members: [CLEO], managers: [], access: "edit" });
    const manager = await team.list(session(CLEO));
    expect(manager.status).toBe(200);
    expect((manager.body as unknown as TeamRolesListing).admin).toBe(false);
    expect((manager.body as unknown as TeamRolesListing).teams.map((one) => one.department)).toEqual(["Sales"]);
    expect((await team.list(session(BOB))).status, "a member").toBe(403);
    expect((await team.list(session(DAN))).status, "someone in no department").toBe(403);
    expect((await team.list({ kind: "loopback", scopes: ["client"], trust: "service" } as RequestAuth)).status, "a bot's shell").toBe(403);
    expect((await team.list(session(CLEO, { membershipAuthority: undefined }))).status, "a session the Admin never signed").toBe(403);
    expect((await team.list(session(CLEO, { moveIn: "bot-1" }))).status, "a move-in sign-in").toBe(403);
  });

  it("is nothing where nobody but the owner signs in", async () => {
    const alone = world({ teamCloud: false });
    expect((await alone.list(LOOPBACK)).status).toBe(404);
    expect((await alone.put(LOOPBACK, "Sales", { members: [] })).status).toBe(404);
  });

  it("passes on every other path, and answers only its own methods", async () => {
    const team = world();
    expect((await team.call(ADMIN, "GET", "/api/team/people")).passed).toBe(true);
    expect((await team.call(ADMIN, "GET", "/api/teams/export")).passed).toBe(true);
    expect((await team.call(ADMIN, "POST", TEAM_ROLES_PATH)).status).toBe(405);
    expect((await team.call(ADMIN, "GET", teamPeoplePath("Sales"))).status).toBe(405);
  });
});

describe("PUT /api/teams/<department>/people", () => {
  it("lets an admin set members, managers and access, records counts without addresses, and tells the app", async () => {
    const team = world();
    const answer = await team.put(ADMIN, "Sales", { members: [BOB, "Dan@Acme.test"], managers: [CLEO], access: "edit" });
    expect(answer).toEqual({ status: 200, body: { team: { department: "Sales", members: [BOB, CLEO, DAN], managers: [CLEO], access: "edit" } } });
    expect(team.host.roles.get("Sales")).toEqual({ members: [BOB, CLEO, DAN], managers: [CLEO], access: "edit" });
    expect(team.records).toEqual([{ auth: ADMIN, row: {
      category: "people", action: "team.update", target: { kind: "department", id: "Sales", name: "Sales" },
      changed: ["members", "managers", "access"], before: { members: 0, managers: 0, access: "chat" }, after: { members: 3, managers: 1, access: "edit" },
    } }]);
    expect(JSON.stringify(team.records.map(({ row }) => row))).not.toMatch(/acme\.test/);
    expect(team.broadcasts).toBe(1);
    const access = await team.put(ADMIN, "Sales", { access: "view" });
    expect(access.body).toEqual({ team: { department: "Sales", members: [BOB, CLEO, DAN], managers: [CLEO], access: "view" } });
    expect(team.records[1]!.row.changed).toEqual(["access"]);
    await team.put(ADMIN, "Sales", { access: "view" });
    expect(team.records, "nothing logged for a save that changed nothing").toHaveLength(2);
  });

  it("keeps General out of teams, and never confuses it with a department called @general", async () => {
    const team = world();
    expect(teamPeoplePath("")).toBe(`/api/teams/${GENERAL_SEGMENT}/people`);
    expect(teamPeoplePath("@general")).toBe("/api/teams/%40general/people");
    // General holds every bot without a department, a member's private bots included: it has no people of its own.
    expect((await team.put(ADMIN, "", { members: [BOB] })).status).toBe(404);
    expect((await team.put(ADMIN, "@general", { members: [DAN] })).status).toBe(200);
    expect(team.host.roles.get("").members).toEqual([]);
    expect(team.host.roles.get("@general").members).toEqual([DAN]);
    expect(team.records.map(({ row }) => row.target)).toEqual([{ kind: "department", id: "@general", name: "@general" }]);
  });

  it("lets a manager change only who is in their own department, keeping its managers among its people", async () => {
    const team = world();
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    team.host.roles.set("Ops", { members: [DAN], managers: [], access: "chat" });
    const cleo = session(CLEO);
    const answer = await team.put(cleo, "Sales", { members: [DAN] });
    expect(answer).toEqual({ status: 200, body: { team: { department: "Sales", members: [CLEO, DAN], managers: [CLEO], access: "view" } } });
    expect(team.records[0]).toMatchObject({ auth: cleo, row: { action: "team.update", changed: ["members"] } });
    for (const body of [{ managers: [CLEO, DAN] }, { access: "edit" }, { members: [BOB], access: "view" }]) {
      expect((await team.put(cleo, "Sales", body)).status, JSON.stringify(body)).toBe(403);
    }
    expect((await team.put(cleo, "Ops", { members: [CLEO] })).status, "a department they don't manage").toBe(403);
    expect((await team.put(cleo, "", { members: [CLEO] })).status, "General, which is not a team").toBe(404);
    expect((await team.put(session(DAN), "Ops", { members: [DAN, BOB] })).status, "a member").toBe(403);
    expect(team.host.roles.get("Sales")).toEqual({ members: [CLEO, DAN], managers: [CLEO], access: "view" });
    expect(team.host.roles.get("Ops")).toEqual({ members: [DAN], managers: [], access: "chat" });
  });

  it("answers 404 for a department that doesn't exist, before anything else", async () => {
    const team = world();
    expect((await team.put(ADMIN, "Nowhere", { members: [BOB] })).status).toBe(404);
    expect((await team.put(session(BOB), "Nowhere", { members: [BOB] })).status).toBe(404);
    expect((await team.call(ADMIN, "PUT", "/api/teams/%E0%A4%A/people", { members: [] })).status, "a segment that decodes to nothing").toBe(404);
    expect(team.host.roles.list()).toEqual([]);
  });

  it("refuses an address this place doesn't know, and anything that isn't an address list", async () => {
    const team = world();
    const unknown = await team.put(ADMIN, "Sales", { members: [BOB, "eve@else.test"] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/eve@else\.test isn't someone who signs in here/);
    expect((await team.put(ADMIN, "Sales", { managers: ["eve@else.test"] })).status).toBe(400);
    team.people.left(DAN);
    expect((await team.put(ADMIN, "Sales", { members: [DAN] })).status, "someone who left").toBe(400);
    for (const body of [{ members: "bob@acme.test" }, { members: ["@acme.test"] }, { access: "owner" }, { members: [BOB], role: "x" }, null, []]) {
      expect((await team.put(ADMIN, "Sales", body)).status, JSON.stringify(body)).toBe(400);
    }
    const tooMany = Array.from({ length: 501 }, (_, index) => `p${index}@acme.test`);
    expect((await team.put(ADMIN, "Sales", { members: tooMany })).status).toBe(400);
    expect(team.host.roles.list()).toEqual([]);
    expect(team.records).toEqual([]);
  });
});

describe("who reaches the routes", () => {
  it("lets a client session reach the list and a department's PUT and PATCH through CLIENT_ALLOW, and nothing else there", () => {
    expect(requiredScope("GET", TEAM_ROLES_PATH)).toBe("client");
    for (const department of ["", "Sales", "R&D / Ops", "@general", "__proto__"]) {
      expect(requiredScope("PUT", teamPeoplePath(department)), department).toBe("client");
      expect(requiredScope("PATCH", teamPeoplePath(department)), department).toBe("client");
    }
    for (const [method, path] of [["PUT", TEAM_ROLES_PATH], ["POST", TEAM_ROLES_PATH], ["PATCH", TEAM_ROLES_PATH], ["DELETE", teamPeoplePath("Sales")], ["GET", teamPeoplePath("Sales")],
      ["PATCH", "/api/teams/Sales/people/extra"],
      ["PUT", "/api/teams/Sales/people/extra"], ["PUT", "/api/teams/a/b/people"], ["POST", "/api/teams/import"]] as const) {
      expect(requiredScope(method, path), `${method} ${path}`).toBe("admin");
    }
  });
});

describe("a server with a list of people who sign in", () => {
  const signIn = { admins: [ADA], members: [BOB, "@acme.test"] };

  it("offers the list's addresses and whoever signed in through its @domain entry, and knows anyone it lets in", async () => {
    const server = world({ teamCloud: false, signIn });
    const answer = await server.list(LOOPBACK);
    expect((answer.body as unknown as TeamRolesListing).people.map((person) => person.email)).toEqual([ADA, BOB, "erin@acme.test"]);
    expect((await server.patch(LOOPBACK, "Sales", { add: { members: [CLEO], managers: [BOB] } })).status, "an @acme.test address").toBe(200);
    expect((await server.patch(LOOPBACK, "Sales", { add: { members: ["x@else.test"] } })).status).toBe(400);
    const bob = session(BOB, { membershipAuthority: undefined, teamRole: undefined });
    expect((await server.list(bob)).status, "a manager signed in with their email").toBe(200);
  });

  it("drops someone the list no longer lets in, and keeps everyone it still does", async () => {
    const server = world({ teamCloud: false, signIn });
    server.host.roles.set("Sales", { members: [CLEO, "erin@acme.test"], managers: [BOB], access: "chat" });
    server.setSignIn({ admins: [ADA], members: [BOB, "erin@acme.test"] });
    expect(server.host.roles.get("Sales")).toEqual({ members: [BOB, "erin@acme.test"], managers: [BOB], access: "chat" });
    server.setSignIn({ admins: [], members: [] });
    expect(server.host.roles.list()).toEqual([]);
  });

  it("tells the app to read the pickers again when someone is invited, though no department changed", () => {
    const server = world({ teamCloud: false, signIn });
    server.setSignIn({ admins: [ADA], members: [BOB, "@acme.test", "dan@else.test"] });
    expect(server.broadcasts).toBe(1);
    server.setSignIn({ admins: [ADA], members: [BOB, "@acme.test", "dan@else.test"] });
    expect(server.broadcasts, "a settings save that leaves the list as it was").toBe(1);
  });
});

describe("keeping departments' people true on a Team Cloud", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("moves people with a renamed department, drops a deleted one's, and gives a new one under an old name nobody", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    store.createBot({ name: "Scout", section: "Sales" });
    store.createBot({ name: "Ledger", section: "Ops" });
    const team = world({ sections: store.sections });
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    team.host.roles.set("Ops", { members: [DAN], managers: [], access: "edit" });
    expect(store.renameSection("Sales", "Revenue")).toBeUndefined();
    expect(team.host.roles.get("Revenue")).toEqual({ members: [BOB, CLEO], managers: [CLEO], access: "view" });
    expect(team.host.roles.get("Sales").members).toEqual([]);
    expect(store.deleteSection("Ops")).toBeUndefined();
    expect(team.host.roles.get("Ops").members).toEqual([]);
    // An entry left under a name (a crash between the two saves) is not inherited by the next department called that.
    team.host.roles.set("Ops", { members: [DAN], managers: [DAN], access: "edit" });
    store.createBot({ name: "Pager", section: "Ops" });
    expect(team.host.roles.get("Ops")).toEqual({ members: [], managers: [], access: "chat" });
    expect(team.host.roles.list().map((entry) => entry.department)).toEqual(["Revenue"]);
  });

  it("takes a member who left out of every department", () => {
    const team = world();
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    team.host.roles.set("Ops", { members: [CLEO], managers: [], access: "chat" });
    team.people.left(CLEO);
    expect(team.host.roles.list()).toEqual([{ department: "Sales", members: [BOB], managers: [], access: "view" }]);
    expect(team.host.roles.departmentsManagedBy(CLEO)).toEqual([]);
  });
});

describe("A23: a clinic server's departments", () => {
  const FAY = "fay@acme.test", GUS = "gus@acme.test", SUPPORT = "support@clinicle.test";
  const rows = (): AccountRow[] => [
    { email: FAY, name: "Fay", role: "staff", status: "active" },
    { email: GUS, name: "", role: "staff", status: "disabled" },
    { email: SUPPORT, name: "Support", role: "platform", status: "active" },
  ];

  it("offers the people accounts with the list's addresses, never a disabled or platform one", async () => {
    const clinic = world({ teamCloud: false, signIn: { admins: [ADA], members: [] }, accounts: rows() });
    const listed = (await clinic.list(LOOPBACK)).body as unknown as TeamRolesListing;
    expect(listed.people).toEqual([{ email: ADA, name: "Ada Lovelace" }, { email: FAY, name: "Fay" }]);
    expect((await clinic.patch(LOOPBACK, "Sales", { add: { members: [FAY] } })).status).toBe(200);
    for (const email of [GUS, SUPPORT]) expect((await clinic.patch(LOOPBACK, "Sales", { add: { members: [email] } })).status, email).toBe(400);
    // Accounts alone make a directory, before anyone is on a sign-in list.
    expect((await world({ teamCloud: false, accounts: rows() }).list(LOOPBACK)).status).toBe(200);
  });

  it("keeps a person who has an account and is on no sign-in list in their departments across a settings save", async () => {
    const clinic = world({ teamCloud: false, signIn: { admins: [ADA], members: [BOB] }, accounts: rows() });
    clinic.host.roles.set("Sales", { members: [FAY, BOB], managers: [FAY], access: "chat" });
    clinic.setSignIn({ admins: [ADA], members: [] });
    expect(clinic.host.roles.list()).toEqual([expect.objectContaining({ department: "Sales", members: [FAY], managers: [FAY] })]);
    expect(clinic.host.roles.departmentsManagedBy(FAY)).toEqual(["Sales"]);
  });

  it("takes a disabled person out of every department", async () => {
    const accounts = rows();
    const clinic = world({ teamCloud: false, accounts });
    clinic.host.roles.set("Sales", { members: [FAY], managers: [FAY], access: "chat" });
    accounts[0]!.status = "disabled";
    clinic.accountsChanged();
    expect(clinic.host.roles.list()).toEqual([]);
  });

  it("names the addresses added and removed in the activity row, not counts", async () => {
    const clinic = world({ teamCloud: false, signIn: { admins: [ADA], members: [BOB, CLEO, DAN] }, accounts: rows() });
    // C11: a clinic server's people change by additions and removals (PATCH), its access by PUT.
    await clinic.patch(ADMIN, "Sales", { add: { members: [BOB, DAN], managers: [CLEO] } });
    await clinic.patch(ADMIN, "Sales", { remove: { members: [DAN], managers: [CLEO] } });
    await clinic.put(ADMIN, "Sales", { access: "edit" });
    await clinic.patch(ADMIN, "Sales", { remove: { members: [DAN] }, add: { members: [BOB] } });
    const target = { kind: "department", id: "Sales", name: "Sales" };
    expect(clinic.records.map(({ row }) => row), "nothing for a change that changed nothing").toEqual([
      { category: "people", action: "team.update", target, changed: ["members", "managers"], after: { added: { members: [BOB, CLEO, DAN], managers: [CLEO] }, removed: {} } },
      { category: "people", action: "team.update", target, changed: ["members", "managers"], after: { added: {}, removed: { members: [DAN], managers: [CLEO] } } },
      { category: "people", action: "team.update", target, changed: ["access"], before: { access: "chat" }, after: { added: {}, removed: {}, access: "edit" } },
    ]);
    expect(clinic.host.roles.get("Sales")).toEqual({ members: [BOB, CLEO], managers: [], access: "edit" });
  });
});

describe("PATCH /api/teams/<department>/people", () => {
  const ERIN = "erin@acme.test";
  const clinic = () => {
    const server = world({ teamCloud: false, signIn: { admins: [ADA], members: [BOB, CLEO, DAN, ERIN] } });
    server.host.roles.set("Sales", { members: [BOB], managers: [CLEO, ERIN], access: "chat" });
    server.host.roles.set("Ops", { members: [DAN], managers: [], access: "chat" });
    return server;
  };
  const refusal = (answer: Answer) => ({ status: answer.status, errorKey: answer.body.errorKey, code: answer.body.code, errorParams: answer.body.errorParams });

  it("C9: lets a head add and take out the members of their own department, and nothing more", async () => {
    const server = clinic();
    const cleo = session(CLEO, { membershipAuthority: undefined, teamRole: undefined });
    expect(await server.patch(cleo, "Sales", { add: { members: [DAN] } })).toEqual({ status: 200, body: { team: { department: "Sales", members: [BOB, CLEO, DAN, ERIN], managers: [CLEO, ERIN], access: "chat" } } });
    expect((await server.patch(cleo, "Sales", { remove: { members: [BOB] } })).body).toEqual({ team: { department: "Sales", members: [CLEO, DAN, ERIN], managers: [CLEO, ERIN], access: "chat" } });
    expect(refusal(await server.patch(cleo, "Ops", { add: { members: [BOB] } }))).toEqual({ status: 403, errorKey: "serverError.head.notYourDepartment", code: "not_your_department", errorParams: { department: "Ops" } });
    expect(refusal(await server.patch(session(BOB), "Sales", { add: { members: [ADA] } })).code, "a member").toBe("not_your_department");
    for (const body of [{ add: { managers: [DAN] } }, { remove: { managers: [ERIN] } }]) {
      expect(refusal(await server.patch(cleo, "Sales", body)), JSON.stringify(body)).toEqual({ status: 403, errorKey: "serverError.department.headsAdminOnly", code: "heads_admin_only", errorParams: undefined });
    }
    for (const email of [ERIN, CLEO]) {
      expect(refusal(await server.patch(cleo, "Sales", { remove: { members: [email] } })), email).toEqual({ status: 403, errorKey: "serverError.department.headRemove", code: "head_remove", errorParams: { department: "Sales" } });
    }
    const unknown = await server.patch(cleo, "Sales", { add: { members: ["eve@else.test"] } });
    expect(refusal(unknown)).toEqual({ status: 400, errorKey: "serverError.department.unknownPerson", code: "unknown_person", errorParams: { email: "eve@else.test" } });
    expect(unknown.body.error).toBe("eve@else.test isn't someone who signs in here. Add people from the list.");
    expect((await server.patch(cleo, "Sales", { remove: { members: ["eve@else.test"] } })).status, "taking out someone who isn't there changes nothing").toBe(200);
    expect(refusal(await server.patch(cleo, "", { add: { members: [DAN] } }))).toEqual({ status: 404, errorKey: "serverError.department.notFound", code: "no_department", errorParams: undefined });
    expect((await server.patch(cleo, "Nowhere", { add: { members: [DAN] } })).status).toBe(404);
    expect(server.host.roles.get("Sales")).toEqual({ members: [CLEO, DAN, ERIN], managers: [CLEO, ERIN], access: "chat" });
    expect(server.host.roles.get("Ops")).toEqual({ members: [DAN], managers: [], access: "chat" });
    expect((await world({ teamCloud: false }).patch(LOOPBACK, "Sales", { add: { members: [DAN] } })).status, "no directory").toBe(404);
  });

  it("refuses a change that isn't additions and removals of addresses, or names one address both ways", async () => {
    const server = clinic();
    for (const body of [null, [], { members: [DAN] }, { add: [DAN] }, { add: { members: DAN } }, { add: { members: ["@acme.test"] } }, { add: { heads: [DAN] } },
      { add: { members: [DAN] }, remove: { members: ["Dan@Acme.test"] } }, { add: { managers: [DAN] }, remove: { managers: [DAN] } },
      { add: { members: Array.from({ length: 501 }, (_, index) => `p${index}@acme.test`) } }]) {
      const answer = await server.patch(ADMIN, "Sales", body);
      expect({ status: answer.status, code: answer.body.code }, JSON.stringify(body).slice(0, 80)).toEqual({ status: 400, code: "bad_change" });
    }
    const many = Array.from({ length: 51 }, (_, index) => `m${index}@acme.test`);
    const capped = world({ teamCloud: false, signIn: { admins: [ADA], members: ["@acme.test"] } });
    const past = await capped.patch(ADMIN, "Sales", { add: { managers: many } });
    expect(past).toMatchObject({ status: 400, body: { error: "A department has at most 50 managers." } });
    expect((await server.call(ADMIN, "POST", teamPeoplePath("Sales"), {})).status).toBe(405);
    expect(server.records).toEqual([]);
  });

  it("C10: lets an admin choose the heads, and keeps PUT for access only", async () => {
    const server = clinic();
    expect((await server.patch(ADMIN, "Sales", { add: { managers: [DAN] }, remove: { managers: [ERIN] } })).body)
      .toEqual({ team: { department: "Sales", members: [BOB, CLEO, DAN, ERIN], managers: [CLEO, DAN], access: "chat" } });
    expect((await server.patch(ADMIN, "Sales", { remove: { members: [CLEO] } })).body, "an admin takes a head out").toEqual({ team: { department: "Sales", members: [BOB, DAN, ERIN], managers: [DAN], access: "chat" } });
    for (const body of [{ members: [BOB] }, { managers: [BOB], access: "edit" }]) {
      expect(refusal(await server.put(ADMIN, "Sales", body)), JSON.stringify(body)).toEqual({ status: 400, errorKey: "serverError.department.useChanges", code: "use_changes", errorParams: undefined });
    }
    expect(await server.put(ADMIN, "Sales", { access: "edit" })).toEqual({ status: 200, body: { team: { department: "Sales", members: [BOB, DAN, ERIN], managers: [DAN], access: "edit" } } });
  });

  it("checks again after the body arrives, so a head taken off the department while sending it changes nothing", async () => {
    const server = clinic();
    const cleo = session(CLEO, { membershipAuthority: undefined, teamRole: undefined });
    const answer = {} as Answer;
    const json = ((_res: ServerResponse, status: number, sent: Record<string, unknown>) => { answer.status = status; answer.body = sent; }) as never;
    const path = teamPeoplePath("Sales");
    await server.host.routes({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}`), path, method: "PATCH", auth: cleo, json,
      // While the head's body is still on its way an admin stops them heading Sales and takes them out of it.
      readBody: (async () => { server.host.roles.change("Sales", { remove: { members: [CLEO] } }); return { add: { members: [DAN] } }; }) as never });
    expect(refusal(answer)).toEqual({ status: 403, errorKey: "serverError.head.notYourDepartment", code: "not_your_department", errorParams: { department: "Sales" } });
    expect(server.host.roles.get("Sales")).toEqual({ members: [BOB, ERIN], managers: [ERIN], access: "chat" });
    expect(server.records).toEqual([]);
  });

  it("works on a Team Cloud too, where its activity row keeps counts and PUT still takes the whole list", async () => {
    const team = world();
    team.host.roles.set("Sales", { members: [BOB], managers: [CLEO], access: "view" });
    const answer = await team.patch(session(CLEO), "Sales", { add: { members: [DAN] } });
    expect(answer.body).toEqual({ team: { department: "Sales", members: [BOB, CLEO, DAN], managers: [CLEO], access: "view" } });
    expect(team.records.map(({ row }) => row)).toEqual([{ category: "people", action: "team.update", target: { kind: "department", id: "Sales", name: "Sales" },
      changed: ["members"], before: { members: 2, managers: 1, access: "view" }, after: { members: 3, managers: 1, access: "view" } }]);
    expect((await team.patch(session(BOB), "Sales", { remove: { members: [DAN] } })).status, "a member").toBe(403);
  });
});
