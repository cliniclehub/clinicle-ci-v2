// SPEC-P34.md P5 §4 tests 7 to 12: the full-cover split of glued role strings.
import { describe, expect, it } from "vitest";

import { splitRoles } from "./split.ts";

describe("splitRoles", () => {
  it("7: splits glued names in order", () => {
    expect(splitRoles("Reception SupervisorReception", ["Reception", "Reception Supervisor", "Nurse"]))
      .toEqual({ kind: "ok", names: ["Reception Supervisor", "Reception"], repeated: false });
  });

  it("8: a full cover beats greedy longest match", () => {
    expect(splitRoles("ABCD", ["AB", "ABC", "CD"])).toEqual({ kind: "ok", names: ["AB", "CD"], repeated: false });
  });

  it("9: an unknown part leaves the string unsplit, never split in part", () => {
    expect(splitRoles("Store ManagerSecretary", ["Manager", "Secretary"])).toEqual({ kind: "unsplit" });
    expect(splitRoles("Store ManagerSecretary", ["Store Manager", "Manager", "Secretary"])).toEqual({ kind: "ok", names: ["Store Manager", "Secretary"], repeated: false });
  });

  it("10: two covers are ambiguous", () => {
    expect(splitRoles("AB", ["A", "B", "AB"])).toEqual({ kind: "ambiguous" });
  });

  it("11: matches case-insensitively, gives the vocabulary's spelling, and folds a repeated role into one", () => {
    expect(splitRoles("SYSADMINmanager", [" SysAdmin ", "Manager"])).toEqual({ kind: "ok", names: ["SysAdmin", "Manager"], repeated: false });
    expect(splitRoles("CoordinatorCoordinator", ["Coordinator", "COORDINATOR"])).toEqual({ kind: "ok", names: ["Coordinator"], repeated: true });
  });

  it("12: empty text is no role, and 400 characters against 520 names takes under 50 ms", () => {
    expect(splitRoles("", ["Nurse"])).toEqual({ kind: "ok", names: [], repeated: false });
    const vocabulary = Array.from({ length: 520 }, (_, index) => `Role ${String(index).padStart(3, "0")}`);
    const text = "Role 007".repeat(50);
    const started = performance.now();
    expect(splitRoles(text, vocabulary)).toEqual({ kind: "ok", names: ["Role 007"], repeated: true });
    expect(performance.now() - started).toBeLessThan(50);
  });
});
