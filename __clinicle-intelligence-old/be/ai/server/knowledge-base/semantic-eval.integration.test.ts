import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";

import { lexicalScores, retrieve, searchablePassages } from "./answer.ts";
import { DEFAULT_EMBEDDING_MODEL, ollamaKnowledgeRanking } from "./embeddings.ts";
import { collectionFor, createMilvusVectorStore, DEFAULT_MILVUS_URL, type VectorStore } from "./vector-store.ts";

const url = process.env.KNOWLEDGE_EMBED_URL;
const model = process.env.KNOWLEDGE_EMBED_MODEL ?? DEFAULT_EMBEDDING_MODEL;

// The server's Milvus (OMB_MILVUS_URL, as defaultVectorStore reads it), never its collections: the model's collection is
// replaced by one named for this run, which must not exist before it starts and is the only one dropped afterwards, so
// the eval embeds every passage afresh and writes nothing where the server keeps its vectors.
const milvusUrl = process.env.OMB_MILVUS_URL || DEFAULT_MILVUS_URL;
const milvusToken = process.env.OMB_MILVUS_TOKEN || undefined;
const runCollection = `knowledge_it_${randomBytes(4).toString("hex")}_${collectionFor(model).replace(/^knowledge_/u, "")}`;
const named = (collection: string) => {
  if (collection !== collectionFor(model)) throw new Error(`refused collection ${collection}`);
  return runCollection;
};
const runStore = (store: VectorStore): VectorStore => ({
  has: (collection, ids) => store.has(named(collection), ids),
  put: (collection, rows) => store.put(named(collection), rows),
  similarities: (collection, queries, ids) => store.similarities(named(collection), queries, ids),
  ping: () => store.ping(),
});
const milvus = async (path: string, body: unknown) => (await (await fetch(new URL(`/v2/vectordb/${path}`, milvusUrl), {
  method: "POST",
  headers: { "content-type": "application/json", ...(milvusToken ? { authorization: `Bearer ${milvusToken}` } : {}) },
  body: JSON.stringify(body),
})).json()) as { code?: number; data?: { has?: boolean } };
let isNew = false;
beforeAll(async () => {
  if (!url) return;
  const before = await milvus("collections/has", { collectionName: runCollection });
  expect(before.code).toBe(0);
  expect(before.data?.has).toBe(false);
  isNew = true;
});
afterAll(async () => {
  if (!isNew) return;
  expect((await milvus("collections/drop", { collectionName: runCollection })).code).toBe(0);
  expect((await milvus("collections/has", { collectionName: runCollection })).data?.has).toBe(false);
});

const id = (seed: string) => seed.padEnd(64, "0");
const documents = [
  { id: id("hr"), name: "HR policy.md", passages: [
    "Vacation requests need at least 5 working days of notice.",
    "Sick leave longer than 3 days requires a medical certificate.",
    "New staff collect their ID badge from reception on the first day.",
    "Mandatory fire safety training must be completed within 30 days of starting.",
  ] },
  { id: id("finance"), name: "Finance.md", passages: [
    "Expense claims are submitted to Finance within 60 days of purchase.",
    "Domestic hotel stays are reimbursed up to 150 USD per night.",
    "Mileage is reimbursed at 0.45 USD per kilometre for approved trips.",
    "Parking fines are never reimbursed.",
  ] },
  { id: id("clinical"), name: "Clinical.md", passages: [
    "Defibrillators are calibrated by Biomedical Engineering every 6 months.",
    "The crash cart is checked daily by the ward nurse in charge.",
    "Hand hygiene audits are run monthly by Infection Control.",
  ] },
  { id: id("arabic"), name: "سياسة العيادة.md", passages: [
    "تفتح العيادة الخارجية من الساعة الثامنة صباحاً حتى الرابعة عصراً.",
    "يجب على المرضى إحضار بطاقة الهوية عند كل زيارة.",
  ] },
];

const cases: { category: string; question: string; answer: string }[] = [
  { category: "exact", question: "How much notice do vacation requests need?", answer: "Vacation requests" },
  { category: "exact", question: "Who calibrates the defibrillators?", answer: "Defibrillators are calibrated" },
  { category: "exact", question: "How often is the hand hygiene audit run?", answer: "Hand hygiene audits" },
  { category: "synonym", question: "How far ahead must I ask for annual leave?", answer: "Vacation requests" },
  { category: "synonym", question: "When do I need a doctor's note for being ill?", answer: "medical certificate" },
  { category: "synonym", question: "Where do newcomers pick up their access card?", answer: "ID badge" },
  { category: "synonym", question: "What is the maximum I can claim for accommodation?", answer: "hotel stays" },
  { category: "synonym", question: "How much do I get back for driving my own car?", answer: "Mileage" },
  { category: "synonym", question: "Who inspects the resuscitation trolley?", answer: "crash cart" },
  { category: "arabic-to-english", question: "كم يوماً من الإشعار تحتاج طلبات الإجازة؟", answer: "Vacation requests" },
  { category: "arabic-to-english", question: "ما الحد الأقصى لتعويض الفندق في الليلة؟", answer: "hotel stays" },
  { category: "arabic-to-english", question: "من يقوم بمعايرة أجهزة إزالة الرجفان؟", answer: "Defibrillators are calibrated" },
  { category: "arabic", question: "متى تفتح العيادة الخارجية؟", answer: "تفتح العيادة" },
  { category: "arabic", question: "ماذا يجب أن يحضر المريض في الزيارة؟", answer: "بطاقة الهوية" },
];

const unanswerable = [
  "What is the cafeteria menu on Fridays?",
  "Who won the football match last night?",
  "How do I reset the printer on floor 3?",
  "ما هو سعر تذكرة الطيران إلى دبي؟",
];

type Metrics = { n: number; recallAt3: number; mrr: number };

function score(rows: { rank: number }[]): Metrics {
  return {
    n: rows.length,
    recallAt3: rows.filter(({ rank }) => rank > 0 && rank <= 3).length / rows.length,
    mrr: rows.reduce((sum, { rank }) => sum + (rank ? 1 / rank : 0), 0) / rows.length,
  };
}

it.skipIf(!url)(`ranks paraphrased, synonym and Arabic questions with the real embedding model (${model})`, { timeout: 300_000 }, async () => {
  const candidates = searchablePassages(documents);
  const store = runStore(createMilvusVectorStore({ url: milvusUrl, token: milvusToken }));
  const rank = ollamaKnowledgeRanking(url!, new AbortController().signal, fetch, 120_000, model, undefined, store);
  const semantic = await rank([...cases.map(({ question }) => question), ...unanswerable], candidates.map(({ quote }) => quote));
  expect(semantic, "the embedding endpoint did not answer").not.toBeNull();
  const results = cases.map((test, index) => {
    const position = (found: { quote: string }[]) => found.findIndex(({ quote }) => quote.includes(test.answer)) + 1;
    const lexical = lexicalScores(test.question, candidates);
    return {
      ...test,
      lexical: position(retrieve(lexical, candidates)),
      hybrid: position(retrieve(lexical, candidates, semantic![index])),
      correct: Math.max(0, ...semantic![index]!.filter((_, at) => candidates[at]!.quote.includes(test.answer))),
      bestWrong: Math.max(0, ...semantic![index]!.filter((_, at) => !candidates[at]!.quote.includes(test.answer))),
    };
  });
  const offTopic = unanswerable.map((question, index) => ({
    question,
    sentToModel: retrieve(lexicalScores(question, candidates), candidates, semantic![cases.length + index]).length,
    best: Math.max(0, ...semantic![cases.length + index]!),
  }));
  const categories = [...new Set(cases.map(({ category }) => category)), "all"];
  const report = Object.fromEntries(categories.map((category) => {
    const rows = results.filter((row) => category === "all" || row.category === category);
    return [category, { lexical: score(rows.map(({ lexical }) => ({ rank: lexical }))), hybrid: score(rows.map(({ hybrid }) => ({ rank: hybrid }))) }];
  }));
  if (process.env.KNOWLEDGE_EVAL_LOG) appendFileSync(process.env.KNOWLEDGE_EVAL_LOG, `${JSON.stringify({ model, report, results, offTopic })}\n`);
  expect(report.all!.hybrid.recallAt3).toBeGreaterThanOrEqual(report.all!.lexical.recallAt3);
  expect(report.exact!.hybrid.recallAt3).toBe(1);
  expect(offTopic.filter(({ sentToModel }) => sentToModel > 0)).toEqual([]);
});
