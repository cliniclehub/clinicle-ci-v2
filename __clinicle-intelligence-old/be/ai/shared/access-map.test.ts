import { describe, expect, it } from "vitest";

import { applyMapChanges, diffMapViews, type AccessMapBot, type AccessMapView } from "./access-map.ts";

const bot = (id: string, access: AccessMapBot["access"] = { everyone: false, teams: [], people: [] }): AccessMapBot => ({
  id, name: id, description: "", botType: access ? "document" : null, state: access ? "active" : null, version: access ? 1 : null,
  access, knowledge: Boolean(access), delegation: null, hasDraft: false,
});

function view(): AccessMapView {
  return {
    revision: "r1",
    bots: [bot("dosage", { everyone: false, teams: ["team_doctors"], people: [] }), bot("hygiene"), bot("draft-only", null)],
    teams: [
      { id: "team_doctors", name: "Doctors", members: ["dana@clinic.test"], description: "", color: "teal" },
      { id: "team_pharmacy", name: "Pharmacy", members: [], description: "", color: null },
    ],
    people: [{ email: "dana@clinic.test", name: "Dana", role: "member" }],
    orchestratorOrder: ["clinical", "front-desk"],
    layout: {},
  };
}

describe("applyMapChanges", () => {
  it("grants and revokes a bot for everyone, a group and a person", () => {
    const next = applyMapChanges(view(), [
      { kind: "grant", botId: "hygiene", target: { kind: "team", id: "team_pharmacy" } },
      { kind: "grant", botId: "hygiene", target: { kind: "person", email: " Rami@Clinic.test " } },
      { kind: "grant", botId: "hygiene", target: { kind: "everyone" } },
      { kind: "revoke", botId: "dosage", target: { kind: "team", id: "team_doctors" } },
    ]);
    expect(next.bots.find(({ id }) => id === "hygiene")?.access).toEqual({ everyone: true, teams: ["team_pharmacy"], people: ["rami@clinic.test"] });
    expect(next.bots.find(({ id }) => id === "dosage")?.access?.teams).toEqual([]);
  });

  it("skips what cannot apply: unpublished bots, unknown groups, repeated grants", () => {
    const base = view();
    const next = applyMapChanges(base, [
      { kind: "grant", botId: "draft-only", target: { kind: "everyone" } },
      { kind: "grant", botId: "hygiene", target: { kind: "team", id: "team_missing" } },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "team_doctors" } },
    ]);
    expect(next.bots).toEqual(base.bots);
  });

  it("creates a group, fills it and grants it in one batch", () => {
    const next = applyMapChanges(view(), [
      { kind: "createTeam", teamId: "new:1", name: "Front desk", color: "coral", description: "Reception" },
      { kind: "addMember", teamId: "new:1", email: "Lena@clinic.test" },
      { kind: "grant", botId: "hygiene", target: { kind: "team", id: "new:1" } },
    ]);
    expect(next.teams.at(-1)).toEqual({ id: "new:1", name: "Front desk", members: ["lena@clinic.test"], description: "Reception", color: "coral" });
    expect(next.bots.find(({ id }) => id === "hygiene")?.access?.teams).toEqual(["new:1"]);
  });

  it("removes an archived group from every bot", () => {
    const next = applyMapChanges(view(), [{ kind: "archiveTeam", teamId: "team_doctors" }]);
    expect(next.teams.map(({ id }) => id)).toEqual(["team_pharmacy"]);
    expect(next.bots.find(({ id }) => id === "dosage")?.access?.teams).toEqual([]);
  });

  it("reorders orchestrators without duplicates", () => {
    expect(applyMapChanges(view(), [{ kind: "orderOrchestrators", botIds: ["front-desk", "clinical", "front-desk"] }]).orchestratorOrder)
      .toEqual(["front-desk", "clinical"]);
  });
});

describe("diffMapViews", () => {
  it("is empty for an unchanged view", () => {
    expect(diffMapViews(view(), view())).toEqual([]);
  });

  it("returns changes that rebuild the edited view, groups before the grants that name them", () => {
    const base = view();
    const staged = [
      { kind: "createTeam", teamId: "new:1", name: "Front desk", color: null, description: "" },
      { kind: "addMember", teamId: "new:1", email: "lena@clinic.test" },
      { kind: "grant", botId: "hygiene", target: { kind: "team", id: "new:1" } },
      { kind: "updateTeam", teamId: "team_pharmacy", color: "purple" },
      { kind: "removeMember", teamId: "team_doctors", email: "dana@clinic.test" },
      { kind: "revoke", botId: "dosage", target: { kind: "team", id: "team_doctors" } },
      { kind: "grant", botId: "dosage", target: { kind: "person", email: "dana@clinic.test" } },
      { kind: "orderOrchestrators", botIds: ["front-desk", "clinical"] },
    ] as const;
    const edited = applyMapChanges(base, staged);
    const changes = diffMapViews(base, edited);
    expect(applyMapChanges(base, changes)).toEqual(edited);
    expect(changes.findIndex(({ kind }) => kind === "createTeam"))
      .toBeLessThan(changes.findIndex((change) => change.kind === "grant" && change.target.kind === "team"));
    expect(changes).toHaveLength(8);
  });

  it("cancels a grant that was staged and then undone", () => {
    const base = view();
    const edited = applyMapChanges(base, [
      { kind: "grant", botId: "hygiene", target: { kind: "everyone" } },
      { kind: "revoke", botId: "hygiene", target: { kind: "everyone" } },
    ]);
    expect(diffMapViews(base, edited)).toEqual([]);
  });

  it("archives a removed group without a separate revoke for each bot", () => {
    const base = view();
    const changes = diffMapViews(base, applyMapChanges(base, [{ kind: "archiveTeam", teamId: "team_doctors" }]));
    expect(changes).toEqual([{ kind: "archiveTeam", teamId: "team_doctors" }]);
  });
});
