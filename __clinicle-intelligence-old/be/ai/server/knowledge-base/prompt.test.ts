import { describe, expect, it } from "vitest";

import { KNOWLEDGE_BASE_PROMPT_CHARS_MAX, knowledgeBasePrompt } from "./prompt.ts";

describe("the Knowledge Base turn note", () => {
  it("is empty without files, and otherwise tells the agent to call knowledge_base first and cite file and page", () => {
    expect(knowledgeBasePrompt([], false)).toBe("");
    const note = knowledgeBasePrompt([{ name: "cdc-outpatient-infection-prevention-guide.pdf" }, { name: "Aftercare.md" }], false);
    expect(note).toContain("2 files were uploaded to you");
    expect(note).toContain("call knowledge_base first");
    expect(note).toContain("\n- cdc-outpatient-infection-prevention-guide.pdf\n- Aftercare.md");
  });

  it("masks names for a hosted model and stays within its size", () => {
    expect(knowledgeBasePrompt([{ name: "Patient: Layla Ahmed.txt" }], true)).not.toContain("Layla");
    const many = Array.from({ length: 200 }, (_, index) => ({ name: `Policy number ${index} with a fairly long descriptive file name.pdf` }));
    const note = knowledgeBasePrompt(many, false);
    expect(note.length).toBeLessThanOrEqual(KNOWLEDGE_BASE_PROMPT_CHARS_MAX + 40);
    expect(note).toMatch(/…and \d+ more\.$/u);
  });
});
