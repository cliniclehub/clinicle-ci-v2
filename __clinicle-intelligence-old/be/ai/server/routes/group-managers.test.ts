import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ACCESS_MAP_APPLY_PATH, ACCESS_MAP_PATH } from "../../shared/access-map.ts";
import { groupManagersPath, MANAGED_GROUPS_PATH, managedGroupMembersPath } from "../../shared/group-managers.ts";
import { createAudit } from "../agent-platform/audit.ts";
import { openPlatformDb } from "../agent-platform/db.ts";
import { asWorkspace, unscoped } from "../agent-platform/platform.testkit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { createTeams } from "../agent-platform/teams.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createGroupManagerRoutes } from "./group-managers.ts";
import { PASS } from "./table.ts";

const ada = "ada@clinic.test";
const dana = "dana@clinic.test";
const rami = "rami@clinic.test";
const lena = "lena@clinic.test";
const omar = "omar@clinic.test";
const stranger = "unverified@clinic.test";

function session(email: string, role: "admin" | "member" = "member"): RequestAuth {
  const scopes: Array<"admin" | "client"> = role === "admin" ? ["admin", "client"] : ["client"];
  return { kind: "session", via: "cookie", scopes, session: {
    id: email, email, teamRole: role, membershipAuthority: "team", label: email, scopes,
    createdAt: 0, lastSeenAt: 0, expiresAt: 60_000, tokenHash: "x".repeat(64),
  } };
}

function fixture() {
  const workspaceId = "clinic";
  const database = openPlatformDb(":memory:", { workspaceId });
  const audit = createAudit(database);
  const left = new Set<string>();
  const ended = new Set<string>();
  const directory = new Map<string, "admin" | "member">([[ada, "admin"], [dana, "member"], [rami, "member"], [lena, "member"], [omar, "member"]]);
  const teams = createTeams({ platform: database, audit, leftTeam: (email) => left.has(email) });
  const principalOf = (auth: RequestAuth): Principal => auth.kind === "session"
    ? { workspaceId, kind: "person", id: auth.session.id, email: auth.session.email ?? null, admin: auth.scopes.includes("admin") }
    : { workspaceId, kind: "owner", id: "owner", email: null, admin: true };
  const adminAuth = session(ada, "admin");
  const admin = principalOf(adminAuth);
  const doctors = teams.save({ name: "Doctors", members: [dana, rami, stranger] }, admin);
  const pharmacy = teams.save({ name: "Pharmacy", members: [rami, lena] }, admin);
  const deps = { platform: { workspaceId, teams }, principalOf, sessionLive: (id: string) => !ended.has(id),
    verifiedPeople: () => [...directory].map(([email, role]) => ({ email, role })) };

  async function request(auth: RequestAuth, method: string, path: string, input?: unknown, beforeBody?: () => void, route = createGroupManagerRoutes(deps)) {
    const headers = new Map<string, string>();
    const res = { setHeader(name: string, value: string) { headers.set(name, value); } } as unknown as ServerResponse;
    let status = 0;
    let body: unknown;
    const result = await route({
      req: {} as IncomingMessage, res, method, path, url: new URL(path, "http://127.0.0.1"), auth,
      json: (_res, code, answer) => { status = code; body = answer; },
      readBody: async () => { beforeBody?.(); return input; },
    });
    return { status, body, headers, passed: result === PASS };
  }

  return {
    database, audit, left, ended, directory, teams, deps, admin, doctors, pharmacy, request,
    assign: (email: string, manager = true, teamId = doctors.id) => request(adminAuth, "PUT", groupManagersPath(teamId), { email, manager }),
    roster: (email: string) => request(session(email), "GET", MANAGED_GROUPS_PATH),
    change: (teamId: string, email: string, member: boolean, actor = dana, beforeBody?: () => void) =>
      request(session(actor), "PUT", managedGroupMembersPath(teamId), { email, member }, beforeBody),
  };
}

describe("scoped group managers", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(() => f.database.close());

  it("allows only the scoped member methods through the client gate", async () => {
    expect(requiredScope("GET", MANAGED_GROUPS_PATH)).toBe("client");
    expect(requiredScope("PUT", managedGroupMembersPath(f.doctors.id))).toBe("client");
    expect(requiredScope("GET", managedGroupMembersPath(f.doctors.id))).toBe("admin");
    expect(requiredScope("POST", MANAGED_GROUPS_PATH)).toBe("admin");
    expect(requiredScope("GET", groupManagersPath(f.doctors.id))).toBe("admin");
    expect(requiredScope("PUT", groupManagersPath(f.doctors.id))).toBe("admin");
    expect(requiredScope("GET", ACCESS_MAP_PATH)).toBe("admin");
    expect(requiredScope("POST", ACCESS_MAP_APPLY_PATH)).toBe("admin");
    expect((await f.request(session(dana), "GET", ACCESS_MAP_PATH)).passed).toBe(true);
    expect((await f.request({ kind: "loopback", scopes: ["client"], trust: "service" }, "GET", MANAGED_GROUPS_PATH)).status).toBe(403);
  });

  it("lets an administrator assign and remove only current verified group members", async () => {
    expect((await f.assign(lena)).status).toBe(409);
    expect((await f.assign(stranger)).status).toBe(409);
    expect((await f.assign(" DANA@Clinic.Test ")).body).toEqual({ managers: [dana], eligibleMembers: [dana, rami] });
    expect((await f.assign(dana)).status).toBe(200);
    expect((await f.request(session(dana), "PUT", groupManagersPath(f.doctors.id), { email: rami, manager: true })).status).toBe(403);
    expect((await f.request(session(dana), "GET", groupManagersPath(f.doctors.id))).status).toBe(403);
    expect((await f.assign(dana, false)).body).toEqual({ managers: [], eligibleMembers: [dana, rami] });
    expect(f.teams.get(f.doctors.id)?.members).toContain(dana);
    expect(f.audit.list({ targetId: f.doctors.id }).slice(0, 2).map(({ action, actor }) => [action, actor]))
      .toEqual([["team.manager.remove", ada], ["team.manager.assign", ada]]);
    f.directory.set(ada, "member");
    expect((await f.assign(dana)).status).toBe(403);
  });

  it("shows only assigned rosters and allows scoped changes to ordinary memberships", async () => {
    await f.assign(dana);
    await f.assign(rami);
    const loaded = await f.roster(dana);
    expect(loaded.headers.get("Cache-Control")).toBe("private, no-store");
    expect(loaded.body).toEqual({ rosters: [{ id: f.doctors.id, name: f.doctors.name, members: [dana, rami], managers: [dana, rami] }] });
    expect((await f.roster(lena)).body).toEqual({ rosters: [] });
    expect((await f.change(f.doctors.id, lena, true)).status).toBe(200);
    expect((await f.change(f.doctors.id, lena, false)).status).toBe(200);
    f.left.add(omar);
    expect((await f.change(f.doctors.id, omar, true)).status).toBe(409);
    f.left.delete(omar);
    expect((await f.change(f.doctors.id, stranger, true)).status).toBe(409);
    expect((await f.change(f.doctors.id, stranger, false)).status).toBe(409);
    expect((await f.change(f.doctors.id, rami, false)).status).toBe(409);
    expect((await f.change(f.doctors.id, dana, false)).status).toBe(409);
    const cross = await f.change(f.pharmacy.id, omar, true);
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual((await f.change("missing", omar, true)).body);
    expect(f.teams.get(f.pharmacy.id)?.members).toEqual([rami, lena]);
    expect((await f.request(session(dana), "PUT", managedGroupMembersPath(f.doctors.id), { email: omar, member: true, manager: true })).status).toBe(400);
    expect(f.teams.get(f.doctors.id)?.members).toEqual([dana, rami, stranger]);
  });

  it("checks assignment, workspace and session liveness at write time", async () => {
    await f.assign(dana);
    expect((await f.change(f.doctors.id, omar, true, dana, () => { f.ended.add(dana); })).status).toBe(401);
    f.ended.delete(dana);
    expect((await f.change(f.doctors.id, omar, true, dana, () => { f.left.add(dana); })).status).toBe(404);
    expect((await f.roster(dana)).body).toEqual({ rosters: [] });
    f.left.delete(dana);
    const crossTenant = createGroupManagerRoutes({ ...f.deps, principalOf: (auth) => ({ ...f.deps.principalOf(auth), workspaceId: "other" }) });
    expect((await f.request(session(dana), "GET", MANAGED_GROUPS_PATH, undefined, undefined, crossTenant)).status).toBe(403);
    expect((await f.request(session(ada, "admin"), "PUT", groupManagersPath(f.doctors.id),
      { email: omar, manager: true }, undefined, crossTenant)).status).toBe(403);
    expect((await f.change(f.doctors.id, omar, true, dana, () => {
      f.teams.setManager(f.doctors.id, dana, false, f.admin, new Set([dana]));
    })).status).toBe(404);
    expect(f.teams.get(f.doctors.id)?.members).not.toContain(omar);
  });

  it("clears assignments on roster replacement, leaver cleanup and archival", async () => {
    await f.assign(dana);
    const { id, name } = f.doctors;
    f.teams.save({ name, members: [rami] }, f.admin, id);
    f.teams.addMember(id, dana, f.admin);
    expect((await f.roster(dana)).body).toEqual({ rosters: [] });
    await f.assign(dana);
    f.teams.removeEverywhere(dana, f.admin);
    f.teams.addMember(id, dana, f.admin);
    expect((await f.roster(dana)).body).toEqual({ rosters: [] });
    await f.assign(dana);
    f.teams.archive(id, f.admin);
    expect((await f.roster(dana)).body).toEqual({ rosters: [] });
    expect((await f.change(id, omar, true)).status).toBe(404);
    expect(unscoped(f.database).all("SELECT email FROM access_team_managers")).toEqual([]);
  });

  it("isolates stored assignments by workspace even when the same email manages both", async () => {
    await f.assign(dana);
    const foreignDb = asWorkspace(f.database, "other");
    const foreign = createTeams({ platform: foreignDb, audit: createAudit(foreignDb) });
    const admin = { ...f.admin, workspaceId: foreignDb.workspaceId };
    const manager: Principal = { workspaceId: foreignDb.workspaceId, id: dana, kind: "person", email: dana, admin: false };
    const people = new Set([dana]);
    const team = foreign.save({ name: "Doctors Abroad", members: [dana] }, admin);
    foreign.setManager(team.id, dana, true, admin, people);
    expect(foreign.managedGroups(manager, people).map(({ id }) => id)).toEqual([team.id]);
    foreign.removeEverywhere(dana, admin);
    expect((await f.roster(dana)).body).toEqual({ rosters: [{ id: f.doctors.id, name: f.doctors.name, members: [dana, rami], managers: [dana] }] });
  });
});
