import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SignInAllowList } from "../account-signin.ts";
import { createPeopleStore, PEOPLE_FILE, type PeopleStore } from "../people-store.ts";
import { createTeamRoles } from "../team-roles.ts";
import type { DepartmentChange } from "../section-context.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPeopleHost } from "./people-host.ts";
import { createTeamRolesHost } from "./team-roles-host.ts";

const departmentListeners = vi.hoisted(() => [] as Array<(change: DepartmentChange) => void>);
vi.mock("../section-context.ts", async (original) => ({
  ...await original<typeof import("../section-context.ts")>(),
  onDepartmentChange: (listener: (change: DepartmentChange) => void) => { departmentListeners.push(listener); return () => {}; },
}));

const ADA = "ada@clinic.example", FAY = "fay@clinic.example", GUS = "gus@clinic.example";

let dir: string;
let people: PeopleStore;
let list: SignInAllowList;
let configSaved: Array<() => void>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-team-roles-host-"));
  people = createPeopleStore(join(dir, PEOPLE_FILE), { now: () => 1_000 });
  list = { admins: [ADA], members: [] };
  configSaved = [];
  departmentListeners.length = 0;
});
afterEach(async () => {
  people.close();
  await removeTempDir(dir);
});

// Wired as index.ts wires it off a Team Cloud: the clinic's accounts, and the one membership resolver.
const host = (requests?: Parameters<typeof createTeamRolesHost>[0]["requests"]) => {
  const peopleHost = createPeopleHost({
    people, signInList: () => list, excluded: () => false, onConfigSaved: () => {}, now: () => 7_000,
    roles: () => createTeamRoles(dir), approval: () => ({ approvalDefault: "ask", approvalCeiling: "auto" }), bot: () => undefined,
  });
  return createTeamRolesHost({
    dataDir: dir, teamCloud: false, people: null, signInList: () => list, signedIn: () => [], sections: () => ["Nursing", "Front Desk"], changed: () => {},
    onConfigSaved: (listener) => { configSaved.push(listener); },
    accounts: { people: () => people.list(), scopes: peopleHost.scopesForEmail, onChange: (listener) => { people.onChange(listener); } },
    ...(requests ? { requests } : {}),
  });
};

describe("C12: a clinic's people accounts in its departments", () => {
  it("knows and offers a staff account that is on no sign-in list, and keeps it across a settings save", () => {
    const teams = host();
    people.create({ email: FAY, name: "Fay", role: "staff" });
    const directory = teams.directory()!;
    expect(directory.people()).toEqual([{ email: ADA }, { email: FAY, name: "Fay" }]);
    expect(directory.knows(FAY)).toBe(true);
    expect(directory.knows(GUS)).toBe(false);
    teams.roles.change("Nursing", { add: { members: [FAY], managers: [FAY] } });
    list = { admins: [], members: [] };
    for (const listener of configSaved) listener();
    expect(teams.roles.get("Nursing")).toEqual({ members: [FAY], managers: [FAY], access: "chat" });
  });

  it("takes a disabled person out of every department", () => {
    const teams = host();
    const fay = people.create({ email: FAY, role: "staff" });
    people.create({ email: GUS, role: "staff" });
    teams.roles.change("Nursing", { add: { members: [FAY, GUS], managers: [FAY] } });
    teams.roles.change("Front Desk", { add: { members: [FAY] } });
    people.update(fay.id, { status: "disabled" });
    expect(teams.roles.list()).toEqual([{ department: "Nursing", members: [GUS], managers: [], access: "chat" }]);
    expect(teams.directory()!.knows(FAY)).toBe(false);
  });

  it("lists a department that only team-roles.json has, beside the named ones", async () => {
    const teams = host();
    teams.roles.set("Lab", { members: [FAY], managers: [], access: "chat" });
    let listed: { teams: Array<{ department: string }> } | undefined;
    const ctx = { req: {}, res: {}, path: "/api/teams/people", method: "GET", auth: { kind: "loopback", scopes: ["admin"] }, json: (_res: unknown, _status: number, body: unknown) => { listed = body as typeof listed; } };
    await teams.routes(ctx as never);
    expect(listed?.teams.map((team) => team.department)).toEqual(["Nursing", "Front Desk", "Lab"]);
  });

  it("moves a renamed department's people and pending requests together, and withdraws a deleted one's (G4, §B-3.10)", () => {
    const calls: unknown[] = [];
    const teams = host({ approves: () => true, open: () => { throw new Error("not here"); },
      renamed: (from, to) => { calls.push(["renamed", from, to]); }, removed: (name) => { calls.push(["removed", name]); } });
    people.create({ email: FAY, role: "staff" });
    teams.roles.change("Nursing", { add: { members: [FAY] } });
    for (const listener of departmentListeners) listener({ kind: "renamed", from: "Nursing", to: "Care" });
    for (const listener of departmentListeners) listener({ kind: "deleted", name: "Front Desk" });
    expect(teams.roles.get("Care").members).toEqual([FAY]);
    expect(calls).toEqual([["renamed", "Nursing", "Care"], ["removed", "Front Desk"]]);
  });
});
