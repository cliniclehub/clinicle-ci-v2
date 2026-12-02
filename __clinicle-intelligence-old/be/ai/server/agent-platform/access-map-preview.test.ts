import { describe, expect, it } from "vitest";

import type { AccessMapChange, PersonRoster } from "../../shared/access-map.ts";
import { platformFixture } from "./platform.testkit.ts";

const byName = (roster: PersonRoster) => ({ ...roster, groups: roster.groups.map(({ name }) => name).sort() });

function clinic() {
  const fixture = platformFixture();
  const { ops, hrTeam, opsSpace, hrSpace } = fixture.knowledgeSetup();
  fixture.publish("doc-bot", (config) => { config.capabilities.rag.knowledgeSpaceIds = [opsSpace.id]; config.access.teams = [ops.id]; }, "document");
  fixture.publish("hr-bot", (config) => { config.capabilities.rag.knowledgeSpaceIds = [hrSpace.id]; config.access.teams = [hrTeam.id]; }, "document");
  fixture.publish("clinical", (config) => { config.access.everyone = true; }, "orchestrator");
  const map = fixture.platform.accessMap({ bots: () => [...fixture.bots.values()], people: () => [] });
  return { fixture, map, ops, hrTeam };
}

describe("the Access Map preview", () => {
  it("shows each person exactly what they get once the same changes are applied", () => {
    const { fixture, map, ops, hrTeam } = clinic();
    const changes: AccessMapChange[] = [
      { kind: "createTeam", teamId: "new:night", name: "Night shift", color: "purple", description: "" },
      { kind: "addMember", teamId: "new:night", email: "bob@clinic.test" },
      { kind: "grant", botId: "doc-bot", target: { kind: "team", id: "new:night" } },
      { kind: "revoke", botId: "hr-bot", target: { kind: "team", id: hrTeam.id } },
      { kind: "grant", botId: "hr-bot", target: { kind: "person", email: "carol@clinic.test" } },
      { kind: "removeMember", teamId: ops.id, email: "carol@clinic.test" },
    ];
    const people = ["alice@clinic.test", "bob@clinic.test", "carol@clinic.test"];
    const roster = fixture.platform.roster;
    const before = people.map((email) => byName(roster.personRoster(email)));
    const preview = people.map((email) => byName(roster.personRoster(email, roster.staged(changes))));
    expect(preview).not.toEqual(before);
    expect(people.map((email) => byName(roster.personRoster(email)))).toEqual(before);

    map.apply({ revision: map.view().revision, changes }, fixture.people.admin);

    expect(people.map((email) => byName(roster.personRoster(email)))).toEqual(preview);
  });
});
