import { describe, expect, it } from "vitest";

import type { AccessMapChange, AccessMapPerson } from "../../shared/access-map.ts";
import { AccessMapRefusal, MAX_LAYOUT_NODES } from "./access-map.ts";
import { platformFixture } from "./platform.testkit.ts";
import { PlatformError } from "./principal.ts";
import { ACCESS_CHANGE_NOTE } from "./registry.ts";

const PEOPLE: AccessMapPerson[] = [
  { email: "alice@clinic.test", name: "Alice", role: "member" },
  { email: "bob@clinic.test", name: "Bob", role: "member" },
];

function setup() {
  const fixture = platformFixture();
  const hidden = new Set<string>();
  const map = fixture.platform.accessMap({
    bots: () => [...fixture.bots.values()].filter(({ id }) => !hidden.has(id)),
    people: () => PEOPLE,
  });
  const { admin } = fixture.people;
  const apply = (changes: AccessMapChange[], revision = map.view().revision) => map.apply({ revision, changes }, admin);
  const refusal = (changes: AccessMapChange[], revision?: string) => {
    try {
      apply(changes, revision);
    } catch (error) {
      if (error instanceof AccessMapRefusal) return error;
      throw error;
    }
    throw new Error("The map accepted the changes.");
  };
  const accessOf = (botId: string) => fixture.platform.registry.published(botId)?.config.access;
  const versionCount = (botId: string) => fixture.platform.registry.versions(botId).length;
  return { fixture, map, hidden, admin, apply, refusal, accessOf, versionCount };
}

describe("publishing access only", () => {
  it("publishes a new version that changes nothing but access, marked as an Access Map change", () => {
    const { fixture, admin } = setup();
    const first = fixture.publish("notes", (config) => { config.capabilities.conversationMemory.recentMessageLimit = 12; });
    const next = fixture.platform.registry.publishAccess("notes", { everyone: false, teams: [], people: ["alice@clinic.test"] }, admin);
    expect(next).toMatchObject({ version: first.version + 1, status: "published", note: ACCESS_CHANGE_NOTE });
    expect(next.config).toEqual({ ...first.config, access: { everyone: false, teams: [], people: ["alice@clinic.test"] } });
    expect(fixture.platform.registry.version("notes", first.version)?.status).toBe("superseded");
    expect(fixture.platform.registry.publication("notes")).toEqual({ version: next.version, state: "active" });
  });

  it("rebases an existing draft onto the new access, keeps it the newest version, and publishing it keeps the map's access", () => {
    const { fixture, admin } = setup();
    fixture.publish("notes", () => undefined);
    const draft = fixture.platform.registry.saveDraft("notes", { ...fixture.platform.registry.published("notes")!.config, botType: "orchestrator" }, admin, "work in progress");
    const access = { everyone: false, teams: [], people: ["bob@clinic.test"] };
    const published = fixture.platform.registry.publishAccess("notes", access, admin);
    expect(published.version).toBe(draft.version);
    expect(published.config.botType).toBe("custom");
    const rebased = fixture.platform.registry.draft("notes")!;
    expect(rebased).toMatchObject({ version: draft.version + 1, note: "work in progress", issues: null });
    expect(rebased.config).toMatchObject({ botType: "orchestrator", access });
    expect(fixture.platform.registry.publish("notes", admin).config.access).toEqual(access);
  });

  it("is not blocked by an unrelated invalid draft, and leaves that draft's own errors in place", () => {
    const { fixture, admin } = setup();
    fixture.publish("notes", () => undefined);
    const broken = fixture.platform.registry.published("notes")!.config;
    broken.capabilities.rag.enabled = true;
    fixture.platform.registry.saveDraft("notes", broken, admin);
    expect(() => fixture.platform.registry.publish("notes", admin)).toThrow(expect.objectContaining({ status: 422 }));
    const published = fixture.platform.registry.publishAccess("notes", { everyone: true, teams: [], people: [] }, admin);
    expect(published.config.access.everyone).toBe(true);
    expect(fixture.platform.registry.draft("notes")?.config.access.everyone).toBe(true);
    expect(() => fixture.platform.registry.publish("notes", admin)).toThrow(expect.objectContaining({ status: 422 }));
  });

  it("refuses a bot without an active published configuration, a missing team, a bad address and a stale version", () => {
    const { fixture, admin } = setup();
    fixture.addBot("draft-only");
    fixture.platform.registry.saveDraft("draft-only", fixture.platform.registry.parseConfig({ ...fixture.publish("notes", () => undefined).config }), admin);
    const everyone = { everyone: true, teams: [], people: [] };
    expect(() => fixture.platform.registry.publishAccess("draft-only", everyone, admin)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => fixture.platform.registry.publishAccess("notes", { everyone: false, teams: ["team_gone"], people: [] }, admin)).toThrow(expect.objectContaining({ status: 422 }));
    expect(() => fixture.platform.registry.publishAccess("notes", { everyone: false, teams: [], people: ["not an address"] }, admin)).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => fixture.platform.registry.publishAccess("notes", everyone, admin, 99)).toThrow(expect.objectContaining({ status: 409 }));
    fixture.platform.registry.setState("notes", "disabled", admin);
    expect(() => fixture.platform.registry.publishAccess("notes", everyone, admin)).toThrow(expect.objectContaining({ status: 404 }));
    expect(fixture.platform.registry.versions("notes")).toHaveLength(1);
  });

  it("writes nothing when the access is already the same", () => {
    const { fixture, admin, versionCount } = setup();
    fixture.publish("notes", (config) => { config.access.people = ["alice@clinic.test"]; });
    fixture.platform.registry.publishAccess("notes", { everyone: false, teams: [], people: ["alice@clinic.test"] }, admin);
    expect(versionCount("notes")).toBe(1);
    expect(fixture.platform.audit.list({ action: "bot.access.publish" })).toEqual([]);
  });
});

describe("the Access Map", () => {
  it("shows every bot, published or not, with groups, people, the orchestrator order and a stable revision", () => {
    const { fixture, map } = setup();
    fixture.addBot("plain", "Plain");
    fixture.publish("dosage", (config) => { config.access.people = ["alice@clinic.test"]; });
    const view = map.view();
    expect(view.bots.map(({ id, botType, access }) => ({ id, botType, access }))).toEqual([
      { id: "dosage", botType: "custom", access: { everyone: false, teams: [], people: ["alice@clinic.test"] } },
      { id: "plain", botType: null, access: null },
    ]);
    expect(view).toMatchObject({ teams: [], people: PEOPLE, orchestratorOrder: [], layout: {} });
    expect(map.view().revision).toBe(view.revision);
  });

  it("applies grants and revokes as one published version per bot", () => {
    const { fixture, apply, accessOf, versionCount } = setup();
    fixture.publish("dosage", () => undefined);
    const result = apply([
      { kind: "grant", botId: "dosage", target: { kind: "person", email: "Alice@Clinic.test" } },
      { kind: "grant", botId: "dosage", target: { kind: "person", email: "bob@clinic.test" } },
      { kind: "revoke", botId: "dosage", target: { kind: "person", email: "bob@clinic.test" } },
      { kind: "grant", botId: "dosage", target: { kind: "everyone" } },
    ]);
    expect(result.published).toEqual([{ botId: "dosage", version: 2 }]);
    expect(versionCount("dosage")).toBe(2);
    expect(accessOf("dosage")).toEqual({ everyone: true, teams: [], people: ["alice@clinic.test"] });
    expect(result.view.bots[0]?.access).toEqual(accessOf("dosage"));
  });

  it("creates groups named new: and maps later changes in the same batch to their server ids", () => {
    const { fixture, apply, accessOf } = setup();
    fixture.publish("dosage", () => undefined);
    const result = apply([
      { kind: "createTeam", teamId: "new:pharmacy", name: "Pharmacy", color: "teal", description: "Dispensing staff" },
      { kind: "addMember", teamId: "new:pharmacy", email: "dana@clinic.test" },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "new:pharmacy" } },
    ]);
    const id = result.createdTeams["new:pharmacy"]!;
    expect(id).toMatch(/^team_/u);
    expect(fixture.platform.teams.get(id)).toEqual({ id, name: "Pharmacy", members: ["dana@clinic.test"], description: "Dispensing staff", color: "teal" });
    expect(accessOf("dosage")?.teams).toEqual([id]);
    expect(result.view.teams.map(({ id: teamId }) => teamId)).toEqual([id]);
  });

  it("edits a group's name, colour, description and members", () => {
    const { fixture, apply, admin } = setup();
    const team = fixture.platform.teams.save({ name: "Front desk", members: ["alice@clinic.test"] }, admin);
    apply([
      { kind: "updateTeam", teamId: team.id, name: "Reception", color: "coral" },
      { kind: "addMember", teamId: team.id, email: "bob@clinic.test" },
      { kind: "removeMember", teamId: team.id, email: "alice@clinic.test" },
      { kind: "updateTeam", teamId: team.id, description: "Mornings" },
    ]);
    expect(fixture.platform.teams.get(team.id)).toEqual({ id: team.id, name: "Reception", members: ["bob@clinic.test"], description: "Mornings", color: "coral" });
  });

  it("removes an archived group from every bot's published access, including bots the map does not show", () => {
    const { fixture, apply, accessOf, hidden, admin } = setup();
    const team = fixture.platform.teams.save({ name: "Night shift", members: ["alice@clinic.test"] }, admin);
    const other = fixture.platform.teams.save({ name: "Day shift", members: [] }, admin);
    for (const botId of ["triage", "dosage", "hidden-helper"]) fixture.publish(botId, (config) => { config.access.teams = [team.id, other.id]; });
    fixture.publish("untouched", (config) => { config.access.teams = [other.id]; });
    hidden.add("hidden-helper");
    const result = apply([{ kind: "archiveTeam", teamId: team.id }]);
    expect(result.published.map(({ botId }) => botId).sort()).toEqual(["dosage", "hidden-helper", "triage"]);
    for (const botId of ["triage", "dosage", "hidden-helper", "untouched"]) expect(accessOf(botId)?.teams).toEqual([other.id]);
    expect(fixture.platform.registry.versions("untouched")).toHaveLength(1);
    expect(fixture.platform.teams.get(team.id)).toBeNull();
  });

  it("removes an archived group from drafts and from disabled bots, whose state stays as it was", () => {
    const { fixture, apply, admin } = setup();
    const team = fixture.platform.teams.save({ name: "Night shift", members: [] }, admin);
    const keep = fixture.platform.teams.save({ name: "Day shift", members: [] }, admin);
    const both = { everyone: false, teams: [team.id, keep.id], people: [] };
    const config = () => ({ ...fixture.platform.registry.parseConfig(fixture.publish("seed", () => undefined).config), access: both });
    fixture.addBot("draft-only");
    fixture.platform.registry.saveDraft("draft-only", config(), admin);
    fixture.publish("draft-names-it", () => undefined);
    fixture.platform.registry.saveDraft("draft-names-it", config(), admin);
    fixture.publish("paused", (published) => { published.access = both; });
    fixture.platform.registry.saveDraft("paused", config(), admin);
    fixture.platform.registry.setState("paused", "disabled", admin);

    const result = apply([{ kind: "archiveTeam", teamId: team.id }]);
    expect(result.published).toEqual([{ botId: "paused", version: 2 }]);
    for (const botId of ["draft-only", "draft-names-it", "paused"]) expect(fixture.platform.registry.draft(botId)?.config.access.teams, botId).toEqual([keep.id]);
    expect(fixture.platform.registry.versions("draft-names-it").map(({ status }) => status)).toEqual(["draft", "published"]);
    expect(fixture.platform.registry.publication("paused")).toEqual({ version: 2, state: "disabled" });
    expect(fixture.platform.registry.version("paused", 2)?.config.access.teams).toEqual([keep.id]);
    expect(fixture.platform.registry.draft("paused")?.version).toBe(3);
  });

  it("refuses a change that names a group archived earlier in the same batch", () => {
    const { fixture, refusal, admin } = setup();
    const team = fixture.platform.teams.save({ name: "Night shift", members: [] }, admin);
    expect(refusal([{ kind: "archiveTeam", teamId: team.id }, { kind: "addMember", teamId: team.id, email: "dana@clinic.test" }])).toMatchObject({ status: 400, index: 1 });
    expect(fixture.platform.teams.get(team.id)).toEqual(team);
  });

  it("leaves everything as it was when one change fails, and names the failing change", () => {
    const { fixture, map, refusal, admin, versionCount } = setup();
    const team = fixture.platform.teams.save({ name: "Doctors", members: [] }, admin);
    fixture.publish("dosage", () => undefined);
    fixture.publish("triage", (config) => { config.access.teams = [team.id]; });
    fixture.addBot("unpublished");
    const before = map.view();
    const auditBefore = fixture.platform.audit.list({ limit: 500 }).length;
    const refused = refusal([
      { kind: "createTeam", teamId: "new:pharmacy", name: "Pharmacy", color: null, description: "" },
      { kind: "addMember", teamId: team.id, email: "carol@clinic.test" },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "new:pharmacy" } },
      { kind: "archiveTeam", teamId: team.id },
      { kind: "orderOrchestrators", botIds: [] },
      { kind: "grant", botId: "unpublished", target: { kind: "everyone" } },
    ]);
    expect(refused).toMatchObject({ status: 400, index: 5 });
    expect(map.view()).toEqual(before);
    expect(versionCount("dosage")).toBe(1);
    expect(versionCount("triage")).toBe(1);
    expect(fixture.platform.teams.list()).toEqual([team]);
    const written = fixture.platform.audit.list({ limit: 500 }).slice(0, -auditBefore || undefined);
    expect(written.map(({ action, outcome, detail }) => ({ action, outcome, detail }))).toEqual([
      { action: "access_map.apply", outcome: "denied", detail: { changes: 6, status: 400, index: 5 } },
    ]);
  });

  it("refuses a stale revision with 409 and the current map", () => {
    const { fixture, map, refusal, admin, versionCount } = setup();
    fixture.publish("dosage", () => undefined);
    const loaded = map.view();
    fixture.platform.teams.save({ name: "Created elsewhere", members: [] }, admin);
    const refused = refusal([{ kind: "grant", botId: "dosage", target: { kind: "everyone" } }], loaded.revision);
    expect(refused.status).toBe(409);
    expect(refused.view).toEqual(map.view());
    expect(refused.view?.revision).not.toBe(loaded.revision);
    expect(versionCount("dosage")).toBe(1);
  });

  it("refuses changes it cannot apply, each with its index", () => {
    const { fixture, refusal } = setup();
    fixture.publish("dosage", () => undefined);
    const grant = { kind: "grant", botId: "dosage", target: { kind: "everyone" } } as const;
    expect(refusal([grant, { kind: "grant", botId: "dosage", target: { kind: "team", id: "team_missing" } }])).toMatchObject({ status: 400, index: 1 });
    expect(refusal([grant, grant, { kind: "grant", botId: "dosage", target: { kind: "person", email: "nobody" } }])).toMatchObject({ status: 400, index: 2 });
    expect(refusal([{ kind: "grant", botId: "not-a-bot", target: { kind: "everyone" } }])).toMatchObject({ status: 400, index: 0 });
    expect(refusal([grant, { kind: "addMember", teamId: "new:later", email: "dana@clinic.test" }])).toMatchObject({ status: 400, index: 1 });
    expect(refusal([grant, { kind: "createTeam", teamId: "pharmacy", name: "Pharmacy", color: null, description: "" }])).toMatchObject({ status: 400, index: 1 });
    expect(refusal([grant, { kind: "shuffle" } as unknown as AccessMapChange])).toMatchObject({ status: 400, index: 1 });
    expect(refusal([{ kind: "orderOrchestrators", botIds: ["dosage"] }])).toMatchObject({ status: 400, index: 0 });
    expect(refusal(Array.from({ length: 201 }, () => grant))).toMatchObject({ status: 400 });
    expect(fixture.platform.registry.versions("dosage")).toHaveLength(1);
  });

  it("orders orchestrators: stored order first, the rest by name", () => {
    const { fixture, map, apply, admin } = setup();
    for (const [id, name] of [["clinical", "Clinical"], ["front-desk", "Front desk"], ["after-hours", "After hours"]] as const) {
      fixture.addBot(id, name);
      fixture.publish(id, () => undefined, "orchestrator");
    }
    fixture.publish("dosage", () => undefined);
    expect(map.view().orchestratorOrder).toEqual(["after-hours", "clinical", "front-desk"]);
    const result = apply([{ kind: "orderOrchestrators", botIds: ["front-desk", "clinical", "front-desk"] }]);
    expect(result.view.orchestratorOrder).toEqual(["front-desk", "clinical", "after-hours"]);
    fixture.platform.registry.setState("front-desk", "disabled", admin);
    expect(map.view().orchestratorOrder).toEqual(["clinical", "after-hours"]);
    fixture.platform.registry.setState("front-desk", "active", admin);
    expect(map.view().orchestratorOrder).toEqual(["front-desk", "clinical", "after-hours"]);
  });

  it("keeps a disabled orchestrator's rank when the others are reordered", () => {
    const { fixture, map, apply, admin } = setup();
    for (const [id, name] of [["a", "Alpha"], ["b", "Bravo"], ["c", "Charlie"]] as const) {
      fixture.addBot(id, name);
      fixture.publish(id, () => undefined, "orchestrator");
    }
    apply([{ kind: "orderOrchestrators", botIds: ["a", "b", "c"] }]);
    fixture.platform.registry.setState("b", "disabled", admin);
    expect(apply([{ kind: "orderOrchestrators", botIds: ["c", "a"] }]).view.orchestratorOrder).toEqual(["c", "a"]);
    fixture.platform.registry.setState("b", "active", admin);
    expect(map.view().orchestratorOrder).toEqual(["c", "b", "a"]);
  });

  it("records who changed what in the audit trail", () => {
    const { fixture, apply } = setup();
    fixture.publish("dosage", () => undefined);
    const result = apply([
      { kind: "createTeam", teamId: "new:pharmacy", name: "Pharmacy", color: "teal", description: "" },
      { kind: "grant", botId: "dosage", target: { kind: "team", id: "new:pharmacy" } },
    ]);
    const team = result.createdTeams["new:pharmacy"]!;
    const rows = fixture.platform.audit.list({ limit: 10 }).map(({ actor, action, targetId, outcome, detail }) => ({ actor, action, targetId, outcome, detail }));
    expect(rows.slice(0, 4)).toEqual([
      { actor: "admin@clinic.test", action: "access_map.apply", targetId: fixture.workspaceId, outcome: "allowed",
        detail: { changes: 2, published: ["dosage@2"], createdTeams: [team], ordered: false } },
      { actor: "admin@clinic.test", action: "bot.access.publish", targetId: "dosage", outcome: "allowed",
        detail: expect.objectContaining({ version: 2, from: 1, everyone: false, teams: 1, people: 0, draft: null }) },
      { actor: "admin@clinic.test", action: "team.describe", targetId: team, outcome: "allowed", detail: { color: "teal" } },
      { actor: "admin@clinic.test", action: "team.save", targetId: team, outcome: "allowed", detail: { members: 0, color: null } },
    ]);
  });
});

describe("the map layout", () => {
  it("replaces the saved positions, which every admin sees, without changing the revision", () => {
    const { fixture, map, admin } = setup();
    const before = map.view();
    map.saveLayout({ nodes: { everyone: { x: 0, y: 0 }, "team:team_a": { x: 10.5, y: -20 } } }, admin);
    const saved = map.saveLayout({ nodes: { everyone: { x: 5, y: 6 }, "person:alice@clinic.test": { x: 1, y: 2 } } }, admin);
    expect(saved.layout).toEqual({ everyone: { x: 5, y: 6 }, "person:alice@clinic.test": { x: 1, y: 2 } });
    expect(saved.revision).toBe(before.revision);
    expect(fixture.platform.audit.list({ action: "access_map.layout" }).map(({ detail }) => detail)).toEqual([{ nodes: 2 }, { nodes: 2 }]);
  });

  it("refuses too many nodes, coordinates out of range and unknown node keys, and keeps the saved layout", () => {
    const { map, admin } = setup();
    map.saveLayout({ nodes: { everyone: { x: 1, y: 1 } } }, admin);
    const many = Object.fromEntries(Array.from({ length: MAX_LAYOUT_NODES + 1 }, (_, index) => [`team:t${index}`, { x: 0, y: 0 }]));
    for (const nodes of [many, { everyone: { x: Number.POSITIVE_INFINITY, y: 0 } }, { everyone: { x: Number.NaN, y: 0 } }, { everyone: { x: 2e6, y: 0 } }, { "bot:x": { x: 0, y: 0 } }]) {
      expect(() => map.saveLayout({ nodes }, admin)).toThrow(PlatformError);
    }
    expect(map.view().layout).toEqual({ everyone: { x: 1, y: 1 } });
  });
});
