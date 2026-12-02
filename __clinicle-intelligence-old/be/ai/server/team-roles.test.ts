import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MAX_TEAM_MANAGERS, MAX_TEAM_MEMBERS } from "../shared/team-roles.ts";
import { createTeamRoles, normalizeEntry, TEAM_ROLES_FILE } from "./team-roles.ts";

const ADA = "ada@acme.test", BOB = "bob@acme.test", CLEO = "cleo@acme.test";
const dir = () => mkdtempSync(join(tmpdir(), "omb-team-roles-"));
const fileOf = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, TEAM_ROLES_FILE), "utf8")) as { version: number; teams: Array<Record<string, unknown>> };

describe("a department's people", () => {
  it("starts with nobody and chat access, lowercases addresses and keeps every manager among the members", () => {
    const roles = createTeamRoles(dir());
    expect(roles.get("Sales")).toEqual({ members: [], managers: [], access: "chat" });
    const saved = roles.set("Sales", { members: [" Bob@Acme.test ", BOB], managers: ["ADA@acme.test"], access: "view" });
    expect(saved).toEqual({ members: [ADA, BOB], managers: [ADA], access: "view" });
    expect(roles.get("Sales")).toEqual(saved);
    expect(roles.managersOf("Sales")).toEqual([ADA]);
    expect(roles.isManager("Ada@Acme.test", "Sales")).toBe(true);
    expect(roles.isManager(BOB, "Sales")).toBe(false);
    expect(roles.departmentsManagedBy(ADA)).toEqual(["Sales"]);
    expect(roles.departmentsOf(BOB)).toEqual(["Sales"]);
  });

  it("persists atomically as a versioned file only its owner reads, and reads it back", () => {
    const dataDir = dir();
    const roles = createTeamRoles(dataDir);
    roles.set("", { members: [CLEO], managers: [], access: "edit" });
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "chat" });
    expect(fileOf(dataDir)).toEqual({ version: 1, teams: [
      { department: "", members: [CLEO], managers: [], access: "edit" },
      { department: "Sales", members: [ADA, BOB], managers: [ADA], access: "chat" },
    ] });
    if (process.platform !== "win32") expect(statSync(join(dataDir, TEAM_ROLES_FILE)).mode & 0o777).toBe(0o600);
    const again = createTeamRoles(dataDir);
    expect(again.list()).toEqual(roles.list());
  });

  it("keeps no entry for a department with nobody and the default access", () => {
    const dataDir = dir();
    const roles = createTeamRoles(dataDir);
    roles.set("Sales", { members: [BOB], managers: [], access: "chat" });
    roles.set("Sales", { members: [], managers: [], access: "chat" });
    expect(roles.list()).toEqual([]);
    expect(fileOf(dataDir).teams).toEqual([]);
  });

  it("holds a department called __proto__ like any other", () => {
    const roles = createTeamRoles(dir());
    roles.set("__proto__", { members: [BOB], managers: [], access: "view" });
    expect(roles.get("__proto__").members).toEqual([BOB]);
    expect(roles.get("constructor").members).toEqual([]);
  });

  it("refuses more people or managers than a department holds, counting managers among the people", () => {
    const roles = createTeamRoles(dir());
    const many = (count: number, tag: string) => Array.from({ length: count }, (_, index) => `${tag}${index}@acme.test`);
    expect(() => roles.set("Sales", { members: many(MAX_TEAM_MEMBERS + 1, "p"), managers: [], access: "chat" })).toThrow(RangeError);
    expect(() => roles.set("Sales", { members: [], managers: many(MAX_TEAM_MANAGERS + 1, "m"), access: "chat" })).toThrow(RangeError);
    expect(() => normalizeEntry({ members: many(MAX_TEAM_MEMBERS, "p"), managers: [ADA], access: "chat" })).toThrow(/at most 500 people/);
    expect(roles.list(), "nothing half-saved").toEqual([]);
    expect(normalizeEntry({ members: many(MAX_TEAM_MEMBERS - 1, "p"), managers: [ADA], access: "chat" }).members).toHaveLength(MAX_TEAM_MEMBERS);
  });

  it("starts fresh from a file that is not a team roles file, and leaves out an entry past a cap", () => {
    const damaged = dir();
    writeFileSync(join(damaged, TEAM_ROLES_FILE), "{ not json");
    expect(createTeamRoles(damaged).list()).toEqual([]);
    const handMade = dir();
    writeFileSync(join(handMade, TEAM_ROLES_FILE), JSON.stringify({ version: 1, teams: [
      { department: "Sales", members: [BOB], managers: [], access: "chat" },
      { department: "Ops", members: Array.from({ length: MAX_TEAM_MEMBERS }, (_, index) => `p${index}@acme.test`), managers: [ADA], access: "chat" },
    ] }));
    expect(createTeamRoles(handMade).list().map((team) => team.department)).toEqual(["Sales"]);
    const wrongShape = dir();
    writeFileSync(join(wrongShape, TEAM_ROLES_FILE), JSON.stringify({ version: 2, teams: [] }));
    expect(createTeamRoles(wrongShape).list()).toEqual([]);
  });
});

describe("changing a department's people by additions and removals", () => {
  it("applies each change to the people as they are when it is saved, so two edits made from one stale read both land", () => {
    const roles = createTeamRoles(dir());
    roles.set("Sales", { members: [BOB], managers: [], access: "view" });
    const stale = roles.get("Sales");
    expect(roles.change("Sales", { add: { members: [CLEO] } })).toEqual({ before: stale, after: { members: [BOB, CLEO], managers: [], access: "view" } });
    roles.change("Sales", { add: { members: [" Ada@Acme.test "] }, remove: { members: [BOB] } });
    expect(roles.get("Sales")).toEqual({ members: [ADA, CLEO], managers: [], access: "view" });
  });

  it("keeps a former manager among the members, takes a removed member out of the managers too, and adds a manager as a member", () => {
    const roles = createTeamRoles(dir());
    roles.set("Sales", { members: [BOB], managers: [ADA, CLEO], access: "chat" });
    expect(roles.change("Sales", { remove: { managers: [ADA] } }).after).toEqual({ members: [ADA, BOB, CLEO], managers: [CLEO], access: "chat" });
    expect(roles.change("Sales", { remove: { members: [CLEO] } }).after).toEqual({ members: [ADA, BOB], managers: [], access: "chat" });
    expect(roles.change("Ops", { add: { managers: [BOB] } }).after).toEqual({ members: [BOB], managers: [BOB], access: "chat" });
    expect(roles.isManager(BOB, "Ops")).toBe(true);
  });

  it("throws a RangeError past a cap and saves nothing", () => {
    const dataDir = dir();
    const roles = createTeamRoles(dataDir);
    roles.set("Sales", { members: [BOB], managers: [], access: "chat" });
    const many = (count: number, tag: string) => Array.from({ length: count }, (_, index) => `${tag}${index}@acme.test`);
    expect(() => roles.change("Sales", { add: { members: many(MAX_TEAM_MEMBERS, "p") } })).toThrow(RangeError);
    expect(() => roles.change("Sales", { add: { managers: many(MAX_TEAM_MANAGERS + 1, "m") } })).toThrow(RangeError);
    expect(roles.get("Sales").members).toEqual([BOB]);
    expect(createTeamRoles(dataDir).get("Sales").members, "nothing half-saved").toEqual([BOB]);
  });

  it("saves nothing and tells nobody for a change that changes nothing", () => {
    const dataDir = dir();
    const roles = createTeamRoles(dataDir);
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "chat" });
    const saved = readFileSync(join(dataDir, TEAM_ROLES_FILE), "utf8");
    let told = 0;
    roles.onChange(() => { told += 1; });
    for (const op of [{}, { add: { members: [BOB, ADA] } }, { add: { managers: ["ADA@acme.test"] } }, { remove: { members: [CLEO], managers: [BOB] } }]) {
      const { before, after } = roles.change("Sales", op);
      expect(after, JSON.stringify(op)).toEqual(before);
    }
    expect(roles.change("Ops", { remove: { members: [BOB] } })).toEqual({ before: roles.get("Ops"), after: roles.get("Ops") });
    expect(told).toBe(0);
    expect(readFileSync(join(dataDir, TEAM_ROLES_FILE), "utf8")).toBe(saved);
    expect(roles.list().map((team) => team.department)).toEqual(["Sales"]);
  });

  it("reads a file written before changes existed, managers and an unknown extra key included, and saves managers as managers", () => {
    const dataDir = dir();
    writeFileSync(join(dataDir, TEAM_ROLES_FILE), JSON.stringify({ version: 1, teams: [
      { department: "Sales", members: [BOB], managers: [ADA], access: "view", heads: [CLEO] },
    ] }));
    const roles = createTeamRoles(dataDir);
    expect(roles.get("Sales")).toEqual({ members: [ADA, BOB], managers: [ADA], access: "view" });
    roles.change("Sales", { add: { members: [CLEO] } });
    expect(fileOf(dataDir).teams).toEqual([{ department: "Sales", members: [ADA, BOB, CLEO], managers: [ADA], access: "view" }]);
  });
});

describe("keeping departments' people true", () => {
  it("moves a renamed department's people with it, replacing anything stale under the new name", () => {
    const roles = createTeamRoles(dir());
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "view" });
    roles.set("Revenue", { members: [CLEO], managers: [], access: "edit" });
    roles.rename("Sales", "Revenue");
    expect(roles.get("Sales")).toEqual({ members: [], managers: [], access: "chat" });
    expect(roles.get("Revenue")).toEqual({ members: [ADA, BOB], managers: [ADA], access: "view" });
    roles.rename("Nowhere", "Revenue");
    expect(roles.get("Revenue").members, "a department with nobody renamed onto a stale name keeps nobody").toEqual([]);
  });

  it("drops a deleted department's people", () => {
    const roles = createTeamRoles(dir());
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "view" });
    roles.remove("Sales");
    expect(roles.list()).toEqual([]);
    expect(roles.isManager(ADA, "Sales")).toBe(false);
  });

  it("takes a person who left out of every department, as member and as manager", () => {
    const dataDir = dir();
    const roles = createTeamRoles(dataDir);
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "chat" });
    roles.set("Ops", { members: [ADA, CLEO], managers: [], access: "edit" });
    roles.set("Legal", { members: [ADA], managers: [ADA], access: "chat" });
    expect(roles.dropPerson("ADA@acme.test").sort()).toEqual(["Legal", "Ops", "Sales"]);
    expect(roles.list()).toEqual([
      { department: "Ops", members: [CLEO], managers: [], access: "edit" },
      { department: "Sales", members: [BOB], managers: [], access: "chat" },
    ]);
    expect(roles.departmentsManagedBy(ADA)).toEqual([]);
    expect(roles.everyone()).toEqual([BOB, CLEO]);
    expect(createTeamRoles(dataDir).list()).toEqual(roles.list());
    expect(roles.dropPerson("nobody@acme.test")).toEqual([]);
  });

  it("tells its listeners after each saved change, and not for one that changed nothing", () => {
    const roles = createTeamRoles(dir());
    let told = 0;
    const stop = roles.onChange(() => { told += 1; });
    roles.set("Sales", { members: [BOB], managers: [], access: "chat" });
    roles.set("Sales", { members: ["BOB@acme.test"], managers: [], access: "chat" });
    roles.set("Ops", { members: [], managers: [], access: "chat" });
    roles.remove("Nowhere");
    roles.rename("Nowhere", "Elsewhere");
    roles.dropPerson(CLEO);
    expect(told).toBe(1);
    stop();
    roles.remove("Sales");
    expect(told).toBe(1);
  });
});

describe("what a department gives its people on its bots", () => {
  it("is its access level for a member, at least chat for a manager, and nothing for anyone else", () => {
    const roles = createTeamRoles(dir());
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "view" });
    expect(roles.teamLevelFor(BOB, "Sales")).toBe("view");
    expect(roles.teamLevelFor(ADA, "Sales")).toBe("chat");
    expect(roles.teamLevelFor(CLEO, "Sales")).toBeNull();
    expect(roles.teamLevelFor(BOB, "Ops")).toBeNull();
    roles.set("Sales", { members: [BOB], managers: [ADA], access: "edit" });
    expect(roles.teamLevelFor(ADA, "Sales")).toBe("edit");
    expect(roles.teamLevelFor(BOB, "Sales")).toBe("edit");
  });
});
