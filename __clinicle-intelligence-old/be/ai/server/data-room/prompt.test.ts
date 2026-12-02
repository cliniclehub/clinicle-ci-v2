import { describe, expect, it } from "vitest";

import { DATA_ROOM_PROMPT_FILES_MAX, dataRoomPrompt } from "./prompt.ts";

const file = (name: string, modifiedTime: string, status = "indexed") => ({ name, modifiedTime, status });

describe("the Data Room turn note", () => {
  it("tells the agent to search first and lists the indexed files newest first, leaving out skipped ones", () => {
    const text = dataRoomPrompt([
      file("Old policy.pdf", "2026-01-01T00:00:00Z"),
      file("Q3 campaign report.pdf", "2026-10-05T00:00:00Z"),
      file("Scan.pdf", "2026-11-01T00:00:00Z", "skipped"),
    ], false);
    expect(text).toContain("call knowledge_search first");
    expect(text).toContain("2 documents");
    expect(text.indexOf("Q3 campaign report.pdf (modified 2026-10-05)")).toBeLessThan(text.indexOf("Old policy.pdf"));
    expect(text).not.toContain("Scan.pdf");
  });

  it("is empty with nothing indexed, caps the list, and masks names for a hosted engine", () => {
    expect(dataRoomPrompt([], false)).toBe("");
    const many = Array.from({ length: DATA_ROOM_PROMPT_FILES_MAX + 5 }, (_, index) => file(`Doc ${index}.pdf`, "2026-01-01T00:00:00Z"));
    expect(dataRoomPrompt(many, false)).toContain("…and 5 more");
    expect(dataRoomPrompt([file("Recall 555-123-4567.csv", "2026-01-01T00:00:00Z")], true)).not.toContain("555-123-4567");
  });
});
