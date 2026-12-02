import { describe, expect, it } from "vitest";

import { createAudit } from "./audit.ts";
import { openPlatformDb } from "./db.ts";
import { platformFixture, unscoped } from "./platform.testkit.ts";
import { PlatformError, type Principal } from "./principal.ts";
import { createTeams } from "./teams.ts";

function refusal(run: () => unknown): { status: number; message: string; issues: unknown } {
  try {
    run();
  } catch (error) {
    if (error instanceof PlatformError) return { status: error.status, message: error.message, issues: error.issues };
    throw error;
  }
  throw new Error("expected a refusal");
}

const memberRows = (fixture: ReturnType<typeof platformFixture>, teamId: string) =>
  fixture.platform.audit.list({ targetKind: "team", targetId: teamId })
    .filter(({ action }) => action.startsWith("team.member."))
    .map(({ action, actor, detail }) => ({ action, actor, detail }))
    .reverse();

describe("team colour and description", () => {
  it("stores them, keeps them when an edit leaves them out and clears the colour on null", () => {
    const { platform, people } = platformFixture();
    const created = platform.teams.save({ name: "Pharmacy", members: [], description: "Dispensing and stock", color: "teal" }, people.admin);
    expect(created).toMatchObject({ name: "Pharmacy", description: "Dispensing and stock", color: "teal" });

    const renamed = platform.teams.save({ name: "Pharmacy team", members: ["dana@clinic.test"] }, people.admin, created.id);
    expect(renamed).toMatchObject({ name: "Pharmacy team", description: "Dispensing and stock", color: "teal", members: ["dana@clinic.test"] });

    const cleared = platform.teams.save({ name: "Pharmacy team", members: [], description: "", color: null }, people.admin, created.id);
    expect(cleared).toMatchObject({ description: "", color: null });
    expect(platform.teams.get(created.id)).toEqual(cleared);
  });

  it("defaults a new team to no description and no colour", () => {
    const { platform, people } = platformFixture();
    expect(platform.teams.save({ name: "Front desk", members: [] }, people.admin)).toMatchObject({ description: "", color: null });
  });

  it("refuses a colour outside the palette and a description over 500 characters", () => {
    const { platform, people } = platformFixture();
    const colour = refusal(() => platform.teams.save({ name: "Lab", members: [], color: "#ff0000" }, people.admin));
    expect(colour.status).toBe(400);
    expect(colour.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "color" })]));
    const long = refusal(() => platform.teams.save({ name: "Lab", members: [], description: "x".repeat(501) }, people.admin));
    expect(long.status).toBe(400);
    expect(long.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: "description" })]));
    expect(platform.teams.save({ name: "Lab", members: [], description: "x".repeat(500) }, people.admin).description).toHaveLength(500);
    expect(platform.teams.list().map(({ name }) => name)).toEqual(["Lab"]);
  });

  it("records the colour in the audit row", () => {
    const { platform, people } = platformFixture();
    const team = platform.teams.save({ name: "Pharmacy", members: ["dana@clinic.test"], color: "green" }, people.admin);
    expect(platform.audit.list({ targetKind: "team", targetId: team.id })).toEqual([
      expect.objectContaining({ action: "team.save", actor: "admin@clinic.test", outcome: "allowed", detail: { members: 1, color: "green" } }),
    ]);
  });
});

describe("team names", () => {
  it("are unique among live teams whatever their case", () => {
    const { platform, people } = platformFixture();
    const pharmacy = platform.teams.save({ name: "Pharmacy", members: [] }, people.admin);
    const lab = platform.teams.save({ name: "Lab", members: [] }, people.admin);

    expect(refusal(() => platform.teams.save({ name: "pharmacy", members: [] }, people.admin))).toMatchObject({ status: 409, message: "There is already a team called Pharmacy." });
    expect(refusal(() => platform.teams.save({ name: "  PHARMACY ", members: [] }, people.admin, lab.id)).status).toBe(409);
    expect(platform.teams.get(lab.id)?.name).toBe("Lab");

    expect(platform.teams.save({ name: "PHARMACY", members: [] }, people.admin, pharmacy.id).name).toBe("PHARMACY");
  });

  it("do not block edits to teams that already shared a name before names were unique", () => {
    const { platform, people } = platformFixture();
    const first = platform.teams.save({ name: "Lab", members: [] }, people.admin);
    const second = platform.teams.save({ name: "Lab archive", members: [] }, people.admin);
    unscoped(platform.db).run("UPDATE access_teams SET name = 'lab' WHERE id = ?", second.id);

    expect(platform.teams.save({ name: "Lab", members: ["dana@clinic.test"], color: "blue" }, people.admin, first.id)).toMatchObject({ members: ["dana@clinic.test"], color: "blue" });
    expect(platform.teams.save({ name: "lab", members: [], description: "Samples" }, people.admin, second.id)).toMatchObject({ name: "lab", description: "Samples" });
    expect(platform.teams.save({ name: "LAB", members: [] }, people.admin, second.id).name).toBe("LAB");
    expect(refusal(() => platform.teams.save({ name: "lab", members: [] }, people.admin))).toMatchObject({ status: 409 });
  });

  it("can be reused once the team holding them is archived", () => {
    const { platform, people } = platformFixture();
    const old = platform.teams.save({ name: "Night shift", members: [] }, people.admin);
    platform.teams.archive(old.id, people.admin);
    const reused = platform.teams.save({ name: "night shift", members: [] }, people.admin);
    expect(reused.id).not.toBe(old.id);
    expect(platform.teams.list().map(({ id }) => id)).toEqual([reused.id]);
  });
});

describe("people who left the team", () => {
  function leaverTeams() {
    const platform = openPlatformDb(":memory:", { workspaceId: "ws_test" });
    const gone = new Set(["dana@clinic.test"]);
    const teams = createTeams({ platform, audit: createAudit(platform), leftTeam: (email) => gone.has(email) });
    const admin: Principal = { workspaceId: "ws_test", kind: "person", id: "p_admin", email: "admin@clinic.test", admin: true };
    return { platform, teams, admin, audit: createAudit(platform) };
  }

  it("are left out when a stale team edit sends them back, and the audit row counts them", () => {
    const { teams, admin, audit } = leaverTeams();
    const team = teams.save({ name: "Pharmacy", members: ["alice@clinic.test"] }, admin);
    const saved = teams.save({ name: "Pharmacy", members: ["alice@clinic.test", "Dana@clinic.test"], color: "teal" }, admin, team.id);
    expect(saved).toMatchObject({ members: ["alice@clinic.test"], color: "teal" });
    expect(audit.list({ targetId: team.id, action: "team.save" })[0]?.detail).toEqual({ members: 1, color: "teal", leavers: 1 });
  });

  it("cannot be added one at a time", () => {
    const { teams, admin } = leaverTeams();
    const team = teams.save({ name: "Pharmacy", members: [] }, admin);
    expect(refusal(() => teams.addMember(team.id, "DANA@clinic.test", admin))).toMatchObject({ status: 409, message: "dana@clinic.test has left the team, so they cannot be added." });
    expect(teams.get(team.id)?.members).toEqual([]);
    expect(teams.addMember(team.id, "alice@clinic.test", admin).members).toEqual(["alice@clinic.test"]);
  });
});

describe("team members", () => {
  it("adds and removes a person by address, in lower case, once", () => {
    const fixture = platformFixture();
    const { platform, people } = fixture;
    const team = platform.teams.save({ name: "Pharmacy", members: ["alice@clinic.test"] }, people.admin);

    expect(platform.teams.addMember(team.id, "  Dana@Clinic.TEST ", people.admin).members).toEqual(["alice@clinic.test", "dana@clinic.test"]);
    expect(platform.teams.addMember(team.id, "dana@clinic.test", people.admin).members).toEqual(["alice@clinic.test", "dana@clinic.test"]);
    expect(platform.teams.removeMember(team.id, "DANA@clinic.test", people.admin).members).toEqual(["alice@clinic.test"]);
    expect(platform.teams.removeMember(team.id, "dana@clinic.test", people.admin).members).toEqual(["alice@clinic.test"]);
    expect(platform.teams.get(team.id)?.members).toEqual(["alice@clinic.test"]);

    expect(memberRows(fixture, team.id)).toEqual([
      { action: "team.member.add", actor: "admin@clinic.test", detail: { member: "dana@clinic.test", members: 2 } },
      { action: "team.member.remove", actor: "admin@clinic.test", detail: { member: "dana@clinic.test", members: 1 } },
    ]);
  });

  it("refuses an address that is not one, a team that does not exist and an archived team", () => {
    const { platform, people } = platformFixture();
    const team = platform.teams.save({ name: "Pharmacy", members: [] }, people.admin);
    expect(refusal(() => platform.teams.addMember(team.id, "@clinic.test", people.admin)).status).toBe(400);
    expect(refusal(() => platform.teams.removeMember(team.id, "dana", people.admin)).status).toBe(400);
    expect(refusal(() => platform.teams.addMember("team_missing", "dana@clinic.test", people.admin)).status).toBe(404);
    platform.teams.archive(team.id, people.admin);
    expect(refusal(() => platform.teams.addMember(team.id, "dana@clinic.test", people.admin)).status).toBe(404);
    expect(refusal(() => platform.teams.removeMember(team.id, "dana@clinic.test", people.admin)).status).toBe(404);
  });

  it("holds at most 500 members", () => {
    const { platform, people } = platformFixture();
    const full = Array.from({ length: 500 }, (_, index) => `person${index}@clinic.test`);
    const team = platform.teams.save({ name: "Everyone on call", members: full }, people.admin);
    expect(refusal(() => platform.teams.addMember(team.id, "one-more@clinic.test", people.admin))).toMatchObject({ status: 400, message: "A team has at most 500 members." });
    expect(platform.teams.addMember(team.id, "person7@clinic.test", people.admin).members).toHaveLength(500);
    expect(refusal(() => platform.teams.save({ name: "Too many", members: [...full, "one-more@clinic.test"] }, people.admin)).status).toBe(400);
  });

  it("changes what a member may read at once", () => {
    const { platform, people, knowledgeSetup } = platformFixture();
    const { ops, opsSpace } = knowledgeSetup();
    expect(platform.spaces.readable(opsSpace.id, people.bob)).toBe(false);
    platform.teams.addMember(ops.id, "bob@clinic.test", people.admin);
    expect(platform.spaces.readable(opsSpace.id, people.bob)).toBe(true);
    platform.teams.removeMember(ops.id, "bob@clinic.test", people.admin);
    expect(platform.spaces.readable(opsSpace.id, people.bob)).toBe(false);
  });

  it("removes a person from every live team and records each removal", () => {
    const fixture = platformFixture();
    const { platform, people } = fixture;
    const leaver = { ...people.routine, id: "system:member-left" };
    const pharmacy = platform.teams.save({ name: "Pharmacy", members: ["dana@clinic.test", "alice@clinic.test"] }, people.admin);
    const lab = platform.teams.save({ name: "Lab", members: ["dana@clinic.test"] }, people.admin);
    const desk = platform.teams.save({ name: "Front desk", members: ["alice@clinic.test"] }, people.admin);
    const archived = platform.teams.save({ name: "Old", members: ["dana@clinic.test"] }, people.admin);
    platform.teams.archive(archived.id, people.admin);

    expect(platform.teams.removeEverywhere("Dana@clinic.test", leaver).sort()).toEqual([lab.id, pharmacy.id].sort());
    expect(platform.teams.get(pharmacy.id)?.members).toEqual(["alice@clinic.test"]);
    expect(platform.teams.get(lab.id)?.members).toEqual([]);
    expect(platform.teams.get(desk.id)?.members).toEqual(["alice@clinic.test"]);
    expect(memberRows(fixture, pharmacy.id)).toEqual([{ action: "team.member.remove", actor: "system:member-left", detail: { member: "dana@clinic.test", members: 1 } }]);
    expect(memberRows(fixture, lab.id)).toEqual([{ action: "team.member.remove", actor: "system:member-left", detail: { member: "dana@clinic.test", members: 0 } }]);
    expect(memberRows(fixture, desk.id)).toEqual([]);

    expect(platform.teams.removeEverywhere("dana@clinic.test", leaver)).toEqual([]);
    expect(platform.teams.removeEverywhere("not an address", leaver)).toEqual([]);
  });
});

describe("team ids on knowledge space and mapping set audiences", () => {
  it("refuses a knowledge space granted to a team that does not exist", () => {
    const { platform, people, knowledgeSetup } = platformFixture();
    const { ops, hrTeam, opsSpace, policy } = knowledgeSetup();
    const space = (teams: string[]) => ({ name: "Policies", classification: "internal", sources: [{ libraryBotId: "library", documentIds: [policy.id] }],
      audience: { everyone: false, teams, people: [] } });

    expect(refusal(() => platform.spaces.save(space([ops.id, "team_missing"]), people.admin))).toMatchObject({
      status: 400, message: "Team team_missing does not exist.", issues: [{ path: "audience.teams", message: "Team team_missing does not exist." }],
    });
    platform.teams.archive(hrTeam.id, people.admin);
    expect(refusal(() => platform.spaces.save(space([ops.id, hrTeam.id]), people.admin, opsSpace.id)).status).toBe(400);
    expect(platform.spaces.get(opsSpace.id)?.audience.teams).toEqual([ops.id]);
    expect(platform.spaces.save(space([ops.id]), people.admin).audience.teams).toEqual([ops.id]);
  });

  it("keeps a space editable after one of its teams is archived, and drops that team on the next save", () => {
    const { platform, people, knowledgeSetup } = platformFixture();
    const { ops, hrTeam, policy } = knowledgeSetup();
    const space = (teams: string[]) => ({ name: "Shared policies", classification: "internal", sources: [{ libraryBotId: "library", documentIds: [policy.id] }],
      audience: { everyone: false, teams, people: [] } });
    const saved = platform.spaces.save(space([ops.id, hrTeam.id]), people.admin);
    platform.teams.archive(hrTeam.id, people.admin);

    const edited = platform.spaces.save({ ...space([ops.id, hrTeam.id]), name: "Shared policies 2026" }, people.admin, saved.id);
    expect(edited).toMatchObject({ name: "Shared policies 2026", audience: { teams: [ops.id] } });
    expect(platform.spaces.get(saved.id)?.audience.teams).toEqual([ops.id]);
    expect(refusal(() => platform.spaces.save(space([ops.id, hrTeam.id]), people.admin, saved.id)).status).toBe(400);
  });

  it("refuses a mapping set granted to a team that does not exist", () => {
    const { platform, people, knowledgeSetup, sqlSetup } = platformFixture();
    const { ops } = knowledgeSetup();
    const { connector, mapping } = sqlSetup();
    const input = (teams: string[]) => ({
      connectorId: connector.id, name: "Delivery", audience: { everyone: false, teams, people: [] },
      definition: { domain: "Messaging", objects: [{ name: "dbo.vw_DeliveryDaily", description: "", columns: [{ name: "Day", description: "" }] }], definitions: [], templates: [] },
    });

    expect(refusal(() => platform.sql.saveMappingSet(input(["team_missing"]), people.admin))).toMatchObject({ status: 400, message: "Team team_missing does not exist." });
    expect(refusal(() => platform.sql.saveMappingSet(input([ops.id, "team_gone"]), people.admin, mapping.id)).status).toBe(400);
    expect(platform.sql.mappingSet(mapping.id)?.version).toBe(mapping.version);
    expect(platform.sql.saveMappingSet(input([ops.id]), people.admin).audience.teams).toEqual([ops.id]);
  });

  it("keeps a mapping set editable after one of its teams is archived, and drops that team on the next save", () => {
    const { platform, people, knowledgeSetup, sqlSetup } = platformFixture();
    const { ops, hrTeam } = knowledgeSetup();
    const { connector } = sqlSetup();
    const input = (name: string) => ({
      connectorId: connector.id, name, audience: { everyone: false, teams: [ops.id, hrTeam.id], people: [] },
      definition: { domain: "Messaging", objects: [{ name: "dbo.vw_DeliveryDaily", description: "", columns: [{ name: "Day", description: "" }] }], definitions: [], templates: [] },
    });
    const draft = platform.sql.saveMappingSet(input("Delivery"), people.admin);
    platform.teams.archive(hrTeam.id, people.admin);

    const redrafted = platform.sql.saveMappingSet(input("Delivery by day"), people.admin, draft.id);
    expect(redrafted).toMatchObject({ version: draft.version, name: "Delivery by day", audience: { teams: [ops.id] } });
    platform.sql.approveMappingSet(draft.id, people.admin, "Reviewed");
    const next = platform.sql.saveMappingSet({ ...input("Delivery by week"), audience: { everyone: false, teams: [ops.id], people: [] } }, people.admin, draft.id);
    expect(next).toMatchObject({ version: draft.version + 1, audience: { teams: [ops.id] } });
  });
});
