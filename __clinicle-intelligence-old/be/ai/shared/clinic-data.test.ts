import { describe, expect, it } from "vitest";

import { dataTierOf, lockedPlacementAllowed, LOCKED_TIERS } from "./clinic-data.ts";

describe("clinic data tiers", () => {
  it("reads a stored tier loosely: anything unknown is general", () => {
    expect(["general", "finance", "restricted"].map(dataTierOf)).toEqual(["general", "finance", "restricted"]);
    for (const bad of [undefined, null, "", "Finance", "confidential", 1]) expect(dataTierOf(bad), String(bad)).toBe("general");
    expect([...LOCKED_TIERS]).toEqual(["finance", "restricted"]);
  });

  it("places a locked bot only in a department, never a Chief or a person's own bot", () => {
    expect(lockedPlacementAllowed({ section: "Doctors" })).toBe(true);
    expect(lockedPlacementAllowed({ section: "  " })).toBe(false);
    expect(lockedPlacementAllowed({})).toBe(false);
    expect(lockedPlacementAllowed({ section: "Doctors", chiefOfStaff: true })).toBe(false);
    expect(lockedPlacementAllowed({ section: "Doctors", defaultBot: { person: "ada@clinic.example" } })).toBe(false);
  });
});
