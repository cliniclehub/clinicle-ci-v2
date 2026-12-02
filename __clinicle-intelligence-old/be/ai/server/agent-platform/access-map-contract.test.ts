import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { defaultCapabilityConfig } from "../../shared/agent-platform.ts";
import { openPlatformDb } from "./db.ts";
import { capabilityConfigSchema } from "./schemas.ts";
import { platformFixture } from "./platform.testkit.ts";

describe("groups", () => {
  it("start with no colour and an empty description", () => {
    const fixture = platformFixture();
    const team = fixture.platform.teams.save({ name: "Doctors", members: ["dana@clinic.test"] }, fixture.people.admin);
    expect(team).toEqual({ id: team.id, name: "Doctors", members: ["dana@clinic.test"], description: "", color: null });
  });

  it("keep the groups of a database written before they had a colour", () => {
    const file = join(mkdtempSync(join(tmpdir(), "agent-platform-")), "agent-platform.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE access_teams (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, members_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
      INSERT INTO access_teams VALUES ('team_old', 'ws_test', 'Night shift', '["nora@clinic.test"]', 1, 1, NULL);`);
    old.close();
    openPlatformDb(file, { workspaceId: "ws_test" }).close();
    const fixture = platformFixture({ database: file, workspaceId: "ws_test" });
    expect(fixture.platform.teams.list()).toEqual([{ id: "team_old", name: "Night shift", members: ["nora@clinic.test"], description: "", color: null }]);
  });

  it("read an unknown stored colour as none", () => {
    const file = join(mkdtempSync(join(tmpdir(), "agent-platform-")), "agent-platform.db");
    const fixture = platformFixture({ database: file, workspaceId: "ws_test" });
    const team = fixture.platform.teams.save({ name: "Doctors", members: [] }, fixture.people.admin);
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE access_teams SET color = 'magenta' WHERE id = ?").run(team.id);
    raw.close();
    expect(fixture.platform.teams.get(team.id)?.color).toBeNull();
  });
});

describe("orchestrator delegation scope", () => {
  it("defaults a new orchestrator to every bot the person may use, and leaves other types listed", () => {
    expect(defaultCapabilityConfig("orchestrator").capabilities.delegation.scope).toBe("accessible");
    expect(defaultCapabilityConfig("hybrid").capabilities.delegation.scope).toBeUndefined();
  });

  it("parses configurations stored before the scope existed", () => {
    const config = defaultCapabilityConfig("hybrid");
    delete config.capabilities.delegation.scope;
    expect(capabilityConfigSchema.parse(config).capabilities.delegation).toEqual({ enabled: true, agentIds: [] });
  });

  it("publishes an orchestrator that routes to every accessible bot without a list", () => {
    const fixture = platformFixture();
    const published = fixture.publish("clinical", (config) => { config.access.everyone = true; }, "orchestrator");
    expect(published.config.capabilities.delegation).toEqual({ enabled: true, agentIds: [], scope: "accessible" });
  });

  it("refuses the accessible scope on anything but an orchestrator, and a listed scope with no agents", () => {
    const fixture = platformFixture();
    fixture.addBot("hybrid");
    fixture.platform.registry.saveDraft("hybrid", { ...defaultCapabilityConfig("hybrid"), capabilities: {
      ...defaultCapabilityConfig("hybrid").capabilities, delegation: { enabled: true, agentIds: [], scope: "accessible" },
    } }, fixture.people.admin);
    const paths = (fixture.platform.registry.validate("hybrid", fixture.people.admin).issues ?? []).filter(({ level }) => level === "error").map(({ path }) => path);
    expect(paths).toContain("capabilities.delegation.scope");

    fixture.addBot("listed");
    const listed = defaultCapabilityConfig("orchestrator");
    listed.capabilities.delegation.scope = "listed";
    fixture.platform.registry.saveDraft("listed", listed, fixture.people.admin);
    expect((fixture.platform.registry.validate("listed", fixture.people.admin).issues ?? []).map(({ path }) => path)).toContain("capabilities.delegation.agentIds");
  });

  it("does not ask a managed bot to be listed by an accessible orchestrator", () => {
    const fixture = platformFixture();
    fixture.publish("clinical", (config) => { config.access.everyone = true; }, "orchestrator");
    fixture.addBot("dosage");
    const config = defaultCapabilityConfig("custom");
    config.orchestratorId = "clinical";
    config.access.everyone = true;
    fixture.platform.registry.saveDraft("dosage", config, fixture.people.admin);
    expect((fixture.platform.registry.validate("dosage", fixture.people.admin).issues ?? []).filter(({ path }) => path === "orchestratorId")).toEqual([]);
  });
});
