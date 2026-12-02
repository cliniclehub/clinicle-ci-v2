import { describe, expect, it } from "vitest";
import { applyMapChanges, type AccessMapBot, type AccessMapView } from "../../../../../be/ai/shared/access-map";
import { buildModel, moveChanges, paletteDrop, parseMapDrag, reorderChange, targetKey, targetOf } from "./model";

const bot = (id: string, access: AccessMapBot["access"], botType: AccessMapBot["botType"] = "document"): AccessMapBot => ({
  id, name: id, description: "", botType, state: access ? "active" : null, version: 1, access, knowledge: true, delegation: null, hasDraft: false,
});

const base: AccessMapView = {
  revision: "r",
  teams: [{ id: "a", name: "A", members: ["x@test"], description: "", color: "blue" }, { id: "b", name: "B", members: [], description: "", color: null }],
  people: [{ email: "x@test", name: "X", role: "member" }],
  bots: [
    bot("one", { everyone: false, teams: ["a"], people: [] }),
    bot("two", { everyone: true, teams: ["b"], people: ["x@test"] }),
    bot("orc", { everyone: false, teams: ["a"], people: [] }, "orchestrator"),
    bot("orc2", { everyone: false, teams: [], people: [] }, "orchestrator"),
    bot("draft", null),
  ],
  orchestratorOrder: ["orc"],
  layout: {},
};

describe("access map model", () => {
  it("round-trips drop keys and targets", () => {
    for (const target of [{ kind: "everyone" } as const, { kind: "team", id: "a" } as const, { kind: "person", email: "x@test" } as const]) {
      expect(targetOf(targetKey(target))).toEqual(target);
    }
    expect(targetOf("people")).toBeNull();
    expect(targetOf("team:")).toBeNull();
  });

  it("reads only well-formed palette items", () => {
    expect(parseMapDrag('{"kind":"bot","botId":"one"}')).toEqual({ kind: "bot", botId: "one" });
    expect(parseMapDrag('{"kind":"person","email":" X@Test "}')).toEqual({ kind: "person", email: "x@test" });
    for (const raw of ["", "null", "[]", '{"kind":"bot"}', '{"kind":"person","email":""}', '{"kind":"team","id":"a"}', "{"]) expect(parseMapDrag(raw)).toBeNull();
  });

  it("moves without granting where the bot already is", () => {
    const two = base.bots[1]!;
    expect(moveChanges(two, { kind: "team", id: "b" }, { kind: "everyone" })).toEqual([{ kind: "revoke", botId: "two", target: { kind: "team", id: "b" } }]);
    expect(moveChanges(two, { kind: "everyone" }, { kind: "everyone" })).toEqual([]);
  });

  it("stages nothing for a band order that does not change", () => {
    expect(reorderChange(["orc", "orc2"], "orc", 0)).toBeNull();
    expect(reorderChange(["orc", "orc2"], "orc", 5)).toEqual({ kind: "orderOrchestrators", botIds: ["orc2", "orc"] });
  });

  it("refuses palette drops the server would refuse", () => {
    expect(paletteDrop(base, { kind: "bot", botId: "draft" }, "team:a").kind).toBe("refused");
    expect(paletteDrop(base, { kind: "bot", botId: "one" }, "team:gone").kind).toBe("refused");
    expect(paletteDrop(base, { kind: "bot", botId: "one" }, "people").kind).toBe("refused");
    expect(paletteDrop(base, { kind: "bot", botId: "one" }, "team:a").kind).toBe("already");
    expect(paletteDrop(base, { kind: "person", email: "x@test" }, "team:a").kind).toBe("already");
    expect(paletteDrop(base, { kind: "person", email: "x@test" }, "everyone").kind).toBe("refused");
    expect(paletteDrop(base, { kind: "person", email: "x@test" }, "people")).toEqual({ kind: "pin", email: "x@test" });
  });

  it("draws an archived group struck out with what it had, and lists published orchestrators missing from the order", () => {
    const view = applyMapChanges(base, [{ kind: "archiveTeam", teamId: "b" }]);
    const model = buildModel(base, view);
    const archived = model.groups.find((zone) => zone.key === "team:b")!;
    expect(archived.staged).toBe("removed");
    expect(archived.chips.map((chip) => [chip.bot.id, chip.staged])).toEqual([["two", "removed"]]);
    expect(model.groups.find((zone) => zone.key === "team:a")!.pills.map((chip) => chip.bot.id)).toEqual(["orc"]);
    expect(model.bandOrder).toEqual(["orc", "orc2"]);
    expect(model.band.map((item) => [item.bot.id, item.precedence, item.published])).toEqual([["orc", 1, 1], ["orc2", 2, 2]]);
    expect(model.people.map((person) => person.email)).toEqual(["x@test"]);
  });
});
