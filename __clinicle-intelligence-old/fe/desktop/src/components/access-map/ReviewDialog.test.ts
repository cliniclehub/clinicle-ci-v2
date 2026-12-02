import { beforeEach, describe, expect, it } from "vitest";

import { applyMapChanges, diffMapViews, type AccessMapBot, type AccessMapChange, type AccessMapView } from "../../../../../be/ai/shared/access-map";
import { setLocale } from "@/lib/i18n";
import { mapWarnings, reviewGroups, reviewLine } from "./ReviewDialog";

const bot = (id: string, name: string, extra: Partial<AccessMapBot> = {}): AccessMapBot => ({
  id, name, description: "", botType: "document", state: "active", version: 1, access: { everyone: false, teams: [], people: [] },
  knowledge: true, delegation: null, hasDraft: false, ...extra,
});

const BASE: AccessMapView = {
  revision: "r1",
  bots: [
    bot("dosage", "Dosage guide", { access: { everyone: false, teams: ["pharmacy"], people: [] } }),
    bot("front", "Front desk", { botType: "orchestrator", access: { everyone: false, teams: ["pharmacy"], people: [] } }),
    bot("clinical", "Clinical", { botType: "orchestrator", access: { everyone: false, teams: [], people: [] } }),
  ],
  teams: [{ id: "pharmacy", name: "Pharmacy", members: ["dana@clinic.test"], description: "", color: "green" }],
  people: [{ email: "dana@clinic.test", name: "Dana Ali", role: "member" }],
  orchestratorOrder: ["front", "clinical"],
  layout: {},
};

const review = (staged: AccessMapChange[]) => {
  const edited = applyMapChanges(BASE, staged);
  const changes = diffMapViews(BASE, edited);
  return { groups: reviewGroups(BASE, edited, changes).map(reviewLine), warnings: mapWarnings(BASE, edited, changes) };
};

beforeEach(() => setLocale("en"));

describe("the review of staged map changes", () => {
  it("names a new group, its colour, its members and its bots in plain words", () => {
    const { groups } = review([
      { kind: "createTeam", teamId: "new:1", name: "Doctors", color: "teal", description: "" },
      { kind: "addMember", teamId: "new:1", email: "dana@clinic.test" },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "new:1" } },
      { kind: "grant", botId: "front", target: { kind: "team", id: "new:1" } },
      { kind: "updateTeam", teamId: "pharmacy", name: "Dispensary", color: "pink" },
      { kind: "orderOrchestrators", botIds: ["clinical", "front"] },
    ]);
    expect(groups).toEqual([
      "Dispensary: renamed from Pharmacy, colour Pink",
      "Doctors: new access group, + Dana Ali, + Dosage guide, + Front desk",
      "Orchestrator order: highest first: Clinical, Front desk",
    ]);
  });

  it("names an archived group by its published name", () => {
    expect(review([{ kind: "archiveTeam", teamId: "pharmacy" }]).groups).toEqual(["Pharmacy: archived"]);
  });

  it("warns when a group with members loses its orchestrator", () => {
    const { warnings } = review([{ kind: "revoke", botId: "front", target: { kind: "team", id: "pharmacy" } }]);
    expect(warnings).toEqual(["Pharmacy has no orchestrator, so its members cannot ask their bots."]);
  });

  it("warns when nobody can reach a bot any more, and stays quiet about gaps the changes did not touch", () => {
    expect(review([{ kind: "removeMember", teamId: "pharmacy", email: "dana@clinic.test" }]).warnings).toEqual(["Nobody can reach Dosage guide."]);
    expect(review([{ kind: "grant", botId: "clinical", target: { kind: "everyone" } }]).warnings).toEqual([]);
  });
});
