import { expect, it, vi } from "vitest";

import { answerFromKnowledge } from "./answer.ts";
import { chunk } from "./store.ts";

const roster = [
  "Patient Name,MRN,DOB,National ID,Phone,Address,Diagnosis,Medication",
  "Layla Haddad,00482913,1980-03-12,2345678901,050-1234567,14 Olaya Street Riyadh,Asthma,Salbutamol 100 mcg",
  "Omar Saleh,00519274,1972-11-02,1098765432,055-7654321,9 Tahlia Road Jeddah,Type 2 diabetes,Metformin 500 mg",
].join("\n");
const note = [
  "Discharge note.",
  "Patient: Layla Haddad. MRN: 00482913. DOB: 12/03/1980.",
  "Next of kin: Karim Haddad, karim.haddad@example.test, IBAN SA03 8000 0000 6080 1016 7519.",
  "The asthma action plan allows salbutamol up to 4 times a day.",
].join("\n");
const IDENTIFIERS = ["Layla", "Haddad", "Omar Saleh", "Karim", "00482913", "00519274", "1980-03-12", "12/03/1980", "1972-11-02", "2345678901",
  "1098765432", "050-1234567", "055-7654321", "Olaya", "Tahlia", "karim.haddad@example.test", "SA03 8000"];

it("sends no synthetic patient identifier to the model while keeping the clinical facts", async () => {
  const documents = [
    { id: "r".repeat(64), name: "Ward roster.csv", passages: chunk("Ward roster.csv", roster) },
    { id: "n".repeat(64), name: "Discharge note.md", passages: chunk("Discharge note.md", note) },
  ];
  const prompts: string[] = [];
  const generate = vi.fn(async (prompt: string) => {
    prompts.push(prompt);
    return JSON.stringify({ parts: [null, null] });
  });
  await answerFromKnowledge("What medication does the asthma patient take? How often may salbutamol be used per day?", documents, generate);
  const sent = prompts.join("\n");
  expect(sent).toContain("Salbutamol 100 mcg");
  expect(sent).toContain("up to 4 times a day");
  for (const identifier of IDENTIFIERS) expect(sent, identifier).not.toContain(identifier);
});
