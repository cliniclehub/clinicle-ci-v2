import { describe, expect, it } from "vitest";

import { clausesFor, listItems } from "./clauses.ts";
import { routingTerms } from "./tokens.ts";

const owner = (botId: string, ...words: string[]) => ({ botId, terms: new Set(words.flatMap((word) => routingTerms(word))) });
const desk = owner("desk", "appointments", "status");
const inventory = owner("inventory", "items", "reorder");
const feedback = owner("feedback", "feedback", "score");

describe("listItems", () => {
  it("cuts a list at commas and before 'and', keeping the lead-in before the colon", () => {
    expect(listItems("Give me a morning briefing: appointments by status, items to reorder, and our average feedback score."))
      .toEqual({ lead: "Give me a morning briefing:", items: ["appointments by status", "items to reorder", "our average feedback score."] });
    expect(listItems("Resumen de hoy: citas por estado, artículos a reponer y la puntuación media de satisfacción"))
      .toEqual({ lead: "Resumen de hoy:", items: ["citas por estado", "artículos a reponer", "la puntuación media de satisfacción"] });
  });

  it("keeps a line whole when a later clause refers back to an earlier one", () => {
    expect(listItems("Do I need an appointment for a blood test, and will I get an invoice for it?"))
      .toEqual({ lead: "", items: ["Do I need an appointment for a blood test, and will I get an invoice for it?"] });
  });

  it("joins a fragment that names no subject to the one before it", () => {
    expect(listItems("appointments by status, and so on, items to reorder").items).toEqual(["appointments by status so on", "items to reorder"]);
  });
});

describe("clausesFor", () => {
  it("gives each bot the lead-in and only the clauses that name its own subject", () => {
    expect(clausesFor("Give me a morning briefing: appointments by status, items to reorder, and our average feedback score.", [desk, inventory, feedback]))
      .toEqual([
        { botId: "desk", text: "Give me a morning briefing: appointments by status" },
        { botId: "inventory", text: "Give me a morning briefing: items to reorder" },
        { botId: "feedback", text: "Give me a morning briefing: our average feedback score." },
      ]);
  });

  it("gives a clause to every bot it names, and leaves a clause nobody owns with the Chief", () => {
    expect(clausesFor("Today: appointments by status and reorder items, items that expire, who won the match", [desk, inventory]))
      .toBeUndefined(); // "items that expire" refers back, so the line stays whole
    expect(clausesFor("Today: appointments by status and reorder items, expiring items, who won the match", [desk, inventory]))
      .toEqual([
        { botId: "desk", text: "Today: appointments by status" },
        { botId: "inventory", text: "Today: reorder items, expiring items" },
      ]);
  });

  it("splits nothing when the line is one clause, names one bot, or every bot owns all of it", () => {
    expect(clausesFor("Do I need an appointment for a blood test?", [desk, owner("lab", "blood", "test")])).toBeUndefined();
    expect(clausesFor("appointments by status, and the appointment status of Sara", [desk, inventory])).toBeUndefined();
    expect(clausesFor("appointments by status, items to reorder", [desk])).toBeUndefined();
  });
});
