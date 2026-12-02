import { expect, it } from "vitest";

import { lexicalScores, retrieve, searchablePassages } from "./answer.ts";
import { appendFileSync } from "node:fs";

const id = (seed: string) => seed.padEnd(64, "0");
const files: Record<string, [string, string[]]> = {
  hr: ["HR Policy.md", [
    "Vacation requests need at least 5 working days of notice.",
    "Vacation days that are not used expire at the end of March.",
    "Sick leave longer than 3 days requires a medical certificate.",
    "Sick leave is reported to the line manager before 9am.",
    "New staff collect their ID badge from reception on the first day.",
    "Lost ID badges are replaced by Security for a 10 USD fee.",
    "Mandatory fire safety training must be completed within 30 days of starting.",
    "Fire wardens are listed on every floor notice board.",
  ]],
  finance: ["Finance.md", [
    "Expense claims are submitted to Finance within 60 days of purchase.",
    "Expense claims without receipts are rejected.",
    "Domestic hotel stays are reimbursed up to 150 USD per night.",
    "International hotel bookings go through the travel desk.",
    "Mileage is reimbursed at 0.45 USD per kilometre for approved trips.",
    "Parking fines are never reimbursed.",
  ]],
  clinical: ["Clinical.csv", [
    "procedure,owner,frequency\nDefibrillator calibration,Biomedical Engineering,Every 6 months",
    "procedure,owner,frequency\nDefibrillator pad replacement,Ward nurse in charge,After each use",
    "procedure,owner,frequency\nHand hygiene audit,Infection Control,Monthly",
    "procedure,owner,frequency\nCrash cart check,Ward nurse in charge,Daily",
    "procedure,owner,frequency\nCrash cart restock,Pharmacy,Weekly",
  ]],
};

const documents = Object.entries(files).map(([key, [name, passages]]) => ({ id: id(key), name, passages }));
const candidates = searchablePassages(documents);
const sentence = (needle: string) => candidates.findIndex(({ quote }) => quote.includes(needle));

const cases: { question: string; relevant: string[] }[] = [
  { question: "How much notice do vacation requests need?", relevant: ["Vacation requests"] },
  { question: "When do I need a medical certificate for sick leave?", relevant: ["medical certificate"] },
  { question: "Where do new staff get their ID badge?", relevant: ["ID badge"] },
  { question: "How long do I have to finish fire safety training?", relevant: ["fire safety"] },
  { question: "What is the deadline for submitting expense claims?", relevant: ["Expense claims"] },
  { question: "What is the nightly hotel reimbursement limit?", relevant: ["hotel stays"] },
  { question: "What is the mileage rate per kilometre?", relevant: ["Mileage"] },
  { question: "Who calibrates the defibrillator and how often?", relevant: ["Defibrillator calibration"] },
  { question: "How often is the hand hygiene audit done?", relevant: ["Hand hygiene"] },
  { question: "Who checks the crash cart every day?", relevant: ["Crash cart check"] },
  { question: "What happens to expense claims without receipts?", relevant: ["without receipts"] },
  { question: "How do I replace a lost ID badge?", relevant: ["Lost ID badges"] },
];

function metrics(k: number) {
  let recall = 0;
  let precision = 0;
  let reciprocal = 0;
  let ndcg = 0;
  for (const { question, relevant } of cases) {
    const wanted = new Set(relevant.map((needle) => candidates[sentence(needle)]!.quote));
    const found = retrieve(lexicalScores(question, candidates), candidates, undefined, k).map(({ quote }) => quote);
    const hits = found.map((quote) => wanted.has(quote));
    recall += hits.filter(Boolean).length / wanted.size;
    precision += found.length ? hits.filter(Boolean).length / found.length : 0;
    const first = hits.indexOf(true);
    reciprocal += first === -1 ? 0 : 1 / (first + 1);
    const dcg = hits.reduce((sum, hit, rank) => sum + (hit ? 1 / Math.log2(rank + 2) : 0), 0);
    const ideal = [...wanted].slice(0, k).reduce((sum, _, rank) => sum + 1 / Math.log2(rank + 2), 0);
    ndcg += dcg / ideal;
  }
  const n = cases.length;
  return { recall: recall / n, precision: precision / n, mrr: reciprocal / n, ndcg: ndcg / n };
}

it("retrieves the passage that answers each question across three source files", () => {
  for (const { relevant } of cases) for (const needle of relevant) expect(sentence(needle), needle).toBeGreaterThanOrEqual(0);
  const atThree = metrics(3);
  const atOne = metrics(1);
  if (process.env.KNOWLEDGE_EVAL_LOG) appendFileSync(process.env.KNOWLEDGE_EVAL_LOG, `${JSON.stringify({ passages: candidates.length, questions: cases.length, atOne, atThree })}\n`);
  expect(atThree.recall).toBe(1);
  expect(atThree.mrr).toBeGreaterThanOrEqual(0.9);
  expect(atThree.ndcg).toBeGreaterThanOrEqual(0.9);
  expect(atOne.recall).toBeGreaterThanOrEqual(0.9);
  expect(atThree.precision).toBeGreaterThan(0);
});

it("returns no evidence for a question none of the sources cover", () => {
  expect(retrieve(lexicalScores("What is on the cafeteria menu on Fridays?", candidates), candidates)).toEqual([]);
});

it("finds evidence in different files for the parts of one compound question", () => {
  const hotel = retrieve(lexicalScores("What is the hotel limit per night", candidates), candidates);
  const crash = retrieve(lexicalScores("who checks the crash cart?", candidates), candidates);
  expect(hotel[0]?.id).toBe(id("finance"));
  expect(crash[0]?.id).toBe(id("clinical"));
});
