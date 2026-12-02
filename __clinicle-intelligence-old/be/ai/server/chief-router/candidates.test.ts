import { describe, expect, it } from "vitest";

import { routeCandidates } from "./candidates.ts";

describe("routeCandidates", () => {
  it("lists reachable teammates with their title, description and library, never the Chief or a hidden bot", () => {
    const peers = [
      { id: "chief", name: "Clive" },
      { id: "dosage", name: "Dosage assistant", title: "Pharmacist", description: "Medication doses for adults and children." },
      { id: "hidden", name: "Archived", hidden: true },
      { id: "front", name: "Front desk", description: "  Booking and cancelling appointments.  " },
    ];
    const library = (botId: string) => botId === "dosage"
      ? [{ id: "a".repeat(64), name: "Adult dosing.md", passages: ["Paracetamol 4 g a day at most."], text: "ignored" }] : [];
    expect(routeCandidates({ id: "chief" }, peers, library)).toEqual([
      { botId: "dosage", name: "Dosage assistant", description: "Pharmacist. Medication doses for adults and children.",
        documents: [{ id: "a".repeat(64), name: "Adult dosing.md", passages: ["Paracetamol 4 g a day at most."] }] },
      { botId: "front", name: "Front desk", description: "Booking and cancelling appointments.", documents: [] },
    ]);
  });
});
