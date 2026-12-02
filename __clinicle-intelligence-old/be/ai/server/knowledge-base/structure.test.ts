import { expect, it, vi } from "vitest";

import { answerFromKnowledge, retrieve, searchablePassages } from "./answer.ts";
import { chunk } from "./store.ts";

type PromptRow = { question: string; passages: { source: number; text: string }[] };
const promptRows = (prompt: string): PromptRow[] => JSON.parse(prompt.split("\n").at(-1)!) as PromptRow[];
const id = (seed: string) => seed.padEnd(64, "0");

const doseCsv = ["Drug,Dose,Route,Max per day", ...Array.from({ length: 60 }, (_, index) => `Drug${index},${100 + index} mg,oral,${400 + index} mg`)].join("\n");

it("sends CSV rows to the model and the citation as column: value pairs", async () => {
  const documents = [{ id: id("dose"), name: "Doses.csv", passages: chunk("Doses.csv", doseCsv) }];
  const row = "Drug: Drug55; Dose: 155 mg; Route: oral; Max per day: 455 mg";
  const generate = vi.fn<(prompt: string) => Promise<string>>()
    .mockResolvedValueOnce(JSON.stringify({ parts: [{ source: 1, quote: row }] }))
    .mockResolvedValueOnce(JSON.stringify({ supported: [true] }));
  const answer = await answerFromKnowledge("What is the maximum daily dose of Drug55?", documents, generate);
  const [sent] = promptRows(generate.mock.calls[0]![0]);
  expect(sent!.passages[0]!.text.split("\n")).toContain(row);
  expect(answer.parts[0]?.source?.quote).toBe(row);
});

it("repeats a wide CSV header in every passage and labels every row with it", () => {
  const columns = Array.from({ length: 70 }, (_, index) => `Laboratory panel component ${index}`);
  const rows = Array.from({ length: 40 }, (_, row) => columns.map((_, column) => `${row}.${column}`).join(","));
  const passages = chunk("Labs.csv", [columns.join(","), ...rows].join("\n"));
  expect(columns.join(",").length).toBeGreaterThan(550);
  expect(passages.length).toBeGreaterThan(1);
  for (const passage of passages) expect(passage.split("\n")[0]).toBe(columns.join(","));
  const prepared = searchablePassages([{ id: id("labs"), name: "Labs.csv", passages }]);
  expect(prepared.at(-1)!.quote.split("\n")[0]).toMatch(/^Laboratory panel component 0: \d+\.0; Laboratory panel component 1: /u);
});

it("cuts a long Markdown table between rows, repeats its header, and labels rows for the model", () => {
  const table = ["| Step | Owner | Notes |", "|---|---|---|", ...Array.from({ length: 50 }, (_, index) => `| Step ${index}. Check the pump. | Nurse ${index} | Before infusion ${index}. |`)];
  const passages = chunk("Checklist.md", ["# Pre-op checklist", "", ...table, "", "Report issues to the charge nurse."].join("\n"));
  const tablePassages = passages.filter((passage) => passage.startsWith("| Step | Owner | Notes |"));
  expect(tablePassages.length).toBeGreaterThan(1);
  for (const passage of tablePassages) {
    expect(passage.split("\n").slice(0, 2)).toEqual(["| Step | Owner | Notes |", "|---|---|---|"]);
    for (const line of passage.split("\n").slice(2)) expect(line).toMatch(/^\| Step \d+\. Check the pump\. \| Nurse \d+ \| Before infusion \d+\. \|$/u);
  }
  const [first] = searchablePassages([{ id: id("table"), name: "Checklist.md", passages: tablePassages }]);
  expect(first!.quote.split("\n")[0]).toBe("Step: Step 0. Check the pump.; Owner: Nurse 0; Notes: Before infusion 0.");
});

it("keeps list items on separate lines in what the model reads", () => {
  const [prepared] = searchablePassages([{ id: id("list"), name: "Fasting.md", passages: chunk("Fasting.md", "# Pre-op\n- Fast for 8 hours\n- Remove jewellery") }]);
  expect(prepared!.quote).toBe("# Pre-op\n- Fast for 8 hours\n- Remove jewellery");
});

const leave = [
  { id: id("l2024"), name: "Leave policy 2024.md", passages: ["Vacation requests need 5 days of notice."] },
  { id: id("l2026"), name: "Leave policy 2026.md", passages: ["Vacation requests need 10 days of notice."] },
  { id: id("parking"), name: "Parking.md", passages: ["Parking permits are issued by Facilities."] },
];

it("sends nothing to the model when the only overlap is one word of a longer question", async () => {
  const generate = vi.fn();
  const answer = await answerFromKnowledge("What time does the parking garage open on Sundays?", leave, generate);
  expect(answer.parts[0]?.source).toBeNull();
  expect(generate).not.toHaveBeenCalled();
});

it("leaves out an older edition of a document when a newer one is in scope, unless the question names it", async () => {
  const sent = async (question: string, documents = leave) => {
    const generate = vi.fn<(prompt: string) => Promise<string>>().mockResolvedValue(JSON.stringify({ parts: [null] }));
    await answerFromKnowledge(question, documents, generate);
    return promptRows(generate.mock.calls[0]![0])[0]!.passages.map(({ text }) => text);
  };
  expect(await sent("How many days of notice do vacation requests need?")).toEqual(["Vacation requests need 10 days of notice."]);
  expect(await sent("How many days of notice did vacation requests need under the 2024 policy?")).toEqual(expect.arrayContaining([
    "Vacation requests need 5 days of notice.", "Vacation requests need 10 days of notice.",
  ]));
  expect(await sent("How many days of notice do vacation requests need?", [leave[0]!, leave[2]!])).toEqual(["Vacation requests need 5 days of notice."]);
});

it("matches word forms, so a relevant passage passes the relevance floor", async () => {
  const generate = vi.fn<(prompt: string) => Promise<string>>().mockResolvedValue(JSON.stringify({ parts: [null] }));
  await answerFromKnowledge("What is the nightly hotel reimbursement limit?", [
    { id: id("travel"), name: "Travel.md", passages: ["Domestic hotel stays are reimbursed up to 150 USD per night."] },
  ], generate);
  expect(promptRows(generate.mock.calls[0]![0])[0]!.passages).toHaveLength(1);
});

it("lets at most one passage in on semantic similarity alone", () => {
  const passages = searchablePassages([{ id: id("sem"), name: "Notes.md", passages: ["Alpha note.", "Beta note.", "Gamma note."] }]);
  const chosen = retrieve([0, 0, 0], passages, [0.8, 0.79, 0.78]);
  expect(chosen.map(({ quote }) => quote)).toEqual(["Alpha note."]);
  expect(retrieve([1.2, 0, 0], passages, [0, 0.8, 0.79]).map(({ quote }) => quote)).toEqual(["Beta note.", "Alpha note."]);
});

it("keeps the original passage and citation for a local engine, and removes identifiers only for a hosted one", async () => {
  const note = [{ id: id("note"), name: "Note.md", passages: ["Seen by Nurse Rania Holloway. The patient must fast for eight hours before surgery."] }];
  const quote = (text: string) => JSON.stringify({ parts: [{ source: 1, quote: text }] });
  const local = vi.fn<(prompt: string) => Promise<string>>()
    .mockResolvedValueOnce(quote("The patient must fast for eight hours before surgery."))
    .mockResolvedValueOnce(JSON.stringify({ supported: [true] }));
  const answer = await answerFromKnowledge("How long must the patient fast before surgery?", note, local, undefined, false, { deidentify: false });
  expect(local.mock.calls[0]![0]).toContain("Seen by Nurse Rania Holloway. The patient must fast");
  expect(answer.parts[0]?.source?.quote).toBe("The patient must fast for eight hours before surgery.");
  const hosted = vi.fn<(prompt: string) => Promise<string>>().mockResolvedValue(JSON.stringify({ parts: [null] }));
  await answerFromKnowledge("How long must the patient fast before surgery?", note, hosted);
  expect(hosted.mock.calls[0]![0]).toContain("Seen by Nurse [NAME]. The patient must fast");
  expect(hosted.mock.calls[0]![0]).not.toContain("Holloway");
});

