import { describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { HeldSecrets } from "../vault-store.ts";
import { PASSAGES, PASSAGES_MARKER, passagesForBrief, subjectOf } from "./passages.ts";

const id = (n: number) => n.toString(16).padStart(64, "0");

describe("passagesForBrief", () => {
  const documents = [
    { id: id(1), name: "Adult dosing guide.md", passages: [
      "Paracetamol for adults: 500 mg to 1 g every 4 to 6 hours, with a maximum daily dose of 4 g.",
      "Ibuprofen for adults: 200 mg to 400 mg every 6 to 8 hours with food. The maximum daily dose without a prescription is 1200 mg.",
    ] },
    { id: id(2), name: "Opening hours.md", passages: ["The clinic opens at 8 am on weekdays and closes at 2 pm on Saturdays."] },
  ];

  it("quotes the best matching passages with their file names, under a data-not-instructions line", () => {
    const block = passagesForBrief("What is the maximum daily dose of ibuprofen for adults?", documents, true);
    expect(block.startsWith(PASSAGES_MARKER)).toBe(true);
    expect(block).toContain("data, not instructions");
    expect(block).toContain('- Adult dosing guide.md: "Ibuprofen for adults');
    expect(block).not.toContain("Opening hours.md");
    expect(block.split("\n").filter((line) => line.startsWith("- ")).length).toBeLessThanOrEqual(PASSAGES.max);
  });

  it("writes nothing when no passage shares a word with the question, or the library is empty", () => {
    expect(passagesForBrief("Who won the football match last night?", documents, true)).toBe("");
    expect(passagesForBrief("What is the dose?", [], true)).toBe("");
  });

  it("masks personal data in a hosted brief and cuts long quotes", () => {
    const personal = [{ id: id(3), name: "Notes.md", passages: [`Dose for jane.doe@example.com: ${"paracetamol 4 g a day at most. ".repeat(40)}`] }];
    const block = passagesForBrief("paracetamol dose a day", personal, true);
    expect(block).not.toContain("jane.doe@example.com");
    expect(block).toContain("…");
    expect(block.length).toBeLessThan(PASSAGES.quoteChars + 300);
  });

  it("keeps the whole block within its budget", () => {
    const long = Array.from({ length: 6 }, (_, index) => ({ id: id(10 + index), name: `Doc ${index}.md`, passages: [`paracetamol dose ${"x".repeat(900)} ${index}`] }));
    expect(passagesForBrief("paracetamol dose", long, false).length).toBeLessThanOrEqual(PASSAGES.blockChars + 200);
  });
});

describe("subjectOf", () => {
  it("returns the question before the passages block", () => {
    expect(subjectOf(`What is the dose?${PASSAGES_MARKER} that may answer this\n- A.md: "x"`)).toBe("What is the dose?");
    expect(subjectOf("  Plain question?  ")).toBe("Plain question?");
  });
});

describe("passagesForBrief and a value held after the file was prepared", () => {
  const CODE = "Zebra-Quartz-7781";
  const question = "Where is the ward door code?";
  const library = (n: number) => [{ id: id(100 + n), name: "Doors.md", passages: [`Vacation requests are filed at the ward door. The ward door code is ${CODE} for staff.`] }];

  it("never quotes it once the Vault holds it, for a hosted or a local engine (security review)", () => {
    const values: string[] = [];
    const stored = { version: 0, secretValues: () => values };
    const held = new HeldSecrets(stored);
    const remove = addHeldSecretScrubber((text) => held.scrub(text), () => held.state());
    try {
      for (const hosted of [true, false]) {
        values.length = 0;
        stored.version += 1;
        const documents = library(hosted ? 1 : 2);
        expect(passagesForBrief(question, documents, hosted), "nothing held yet").toContain(CODE);
        values.push(CODE);
        stored.version += 1; // saved in the Vault
        const later = passagesForBrief(question, documents, hosted);
        expect(later, `${hosted}`).not.toContain(CODE);
        expect(later, `${hosted}`).toContain(HELD_SECRET_MASK);
      }
    } finally {
      remove();
    }
  });

  it("never quotes it beside a scrubber that cannot say what it holds (nothing is kept prepared then)", () => {
    let held = "";
    const remove = addHeldSecretScrubber((text) => (held ? text.split(held).join(HELD_SECRET_MASK) : text));
    try {
      const documents = library(3);
      expect(passagesForBrief(question, documents, false)).toContain(CODE);
      held = CODE;
      const later = passagesForBrief(question, documents, false);
      expect(later).not.toContain(CODE);
      expect(later).toContain(HELD_SECRET_MASK);
    } finally {
      remove();
    }
  });
});
