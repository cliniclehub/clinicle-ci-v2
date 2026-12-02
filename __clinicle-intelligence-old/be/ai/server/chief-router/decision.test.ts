import { describe, expect, it } from "vitest";

import { looksLikeQuestion, plannedHandoffs } from "./decision.ts";

describe("looksLikeQuestion", () => {
  it("reads a question mark, a question word, or neither", () => {
    expect(looksLikeQuestion("What is the maximum dose of ibuprofen?")).toBe(true);
    expect(looksLikeQuestion("how many messages failed yesterday")).toBe(true);
    expect(looksLikeQuestion("¿Cuándo abre la clínica?")).toBe(true);
    expect(looksLikeQuestion("متى تفتح العيادة")).toBe(true);
    expect(looksLikeQuestion("Book an appointment for Sara on Monday.")).toBe(false);
    expect(looksLikeQuestion("Send the invoice to the patient")).toBe(false);
  });
});

describe("plannedHandoffs", () => {
  it("consults one bot with the whole question", () => {
    expect(plannedHandoffs({ kind: "single", botId: "dosage" }, "What is the dose?"))
      .toEqual([{ botIds: ["dosage"], message: "What is the dose?", consult: true }]);
  });

  it("hands work to one bot when the line is an instruction", () => {
    expect(plannedHandoffs({ kind: "single", botId: "front-desk" }, "Book Sara for Monday at 9."))
      .toEqual([{ botIds: ["front-desk"], message: "Book Sara for Monday at 9.", consult: false }]);
  });

  it("sends each routed part to its bot and leaves unrouted parts with the Chief", () => {
    const decision = { kind: "parts" as const, parts: [
      { question: "What is the maximum dose of ibuprofen", botId: "dosage" },
      { question: "how do I cancel my appointment?", botId: "appointments" },
      { question: "who won the match?", botId: null },
    ] };
    expect(plannedHandoffs(decision, "ignored")).toEqual([
      { botIds: ["dosage"], message: "What is the maximum dose of ibuprofen", consult: true },
      { botIds: ["appointments"], message: "how do I cancel my appointment?", consult: true },
    ]);
  });

  it("joins the parts that land on the same bot", () => {
    const decision = { kind: "parts" as const, parts: [
      { question: "What is the adult dose?", botId: "dosage" },
      { question: "who won the match?", botId: null },
      { question: "and the dose for children?", botId: "dosage" },
    ] };
    expect(plannedHandoffs(decision, "ignored")).toEqual([
      { botIds: ["dosage"], message: "What is the adult dose? and the dose for children?", consult: true },
    ]);
  });

  it("consults every named bot at once, never more than one call may hand to", () => {
    expect(plannedHandoffs({ kind: "choose", botIds: ["lab", "prices", "billing"] }, "Blood test question?"))
      .toEqual([{ botIds: ["lab", "prices", "billing"], message: "Blood test question?", consult: true }]);
    expect(plannedHandoffs({ kind: "choose", botIds: ["a", "b", "c", "d", "e"] }, "Five subjects?")[0]!.botIds).toEqual(["a", "b", "c", "d"]);
  });

  it("gives each consulted bot its own clauses in the one call, and the whole line to a bot without any", () => {
    const decision = { kind: "choose" as const, botIds: ["desk", "inventory", "feedback"], clauses: [
      { botId: "desk", text: "Briefing: appointments by status" },
      { botId: "feedback", text: "Briefing: our feedback score." },
      { botId: "other", text: "never planned: not among the bots" },
    ] };
    expect(plannedHandoffs(decision, "Briefing: appointments by status, items to reorder, and our feedback score.")).toEqual([{
      botIds: ["desk", "inventory", "feedback"], message: "Briefing: appointments by status, items to reorder, and our feedback score.", consult: true,
      briefs: { desk: "Briefing: appointments by status", feedback: "Briefing: our feedback score." },
    }]);
  });

  it("plans nothing for none", () => {
    expect(plannedHandoffs({ kind: "none" }, "Who won the match?")).toEqual([]);
  });
});
