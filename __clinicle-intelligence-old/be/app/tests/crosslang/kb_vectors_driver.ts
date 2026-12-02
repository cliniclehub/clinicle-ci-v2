// Runs the Node server's own Knowledge Base vector client (knowledge-base/embeddings.ts and vector-store.ts) over the
// cases test_kb_vectors_parity.py sends, one JSON line per case on stdin, against the recording stub each line names,
// and prints one JSON line per case: every operation's result (a value, or what it threw) and how long it took. Its
// requests are what the stub recorded. The Python client (knowledgebase/vectors.py) is then run over the same case on
// a fresh stub and must make the same requests and give the same results.
//
// Date.now is the case's own clock, moved only by `advance`, so the back-off and the status reuse are compared at
// exact instants; the time limits (AbortSignal.timeout) run on real time, shortened through each function's own
// parameters. With `"live": "<prefix>"` the store is a real Milvus renamed into collections under that prefix (the
// live tests), and nothing else is touched.
import { createInterface } from "node:readline";

import { knowledgePassageTexts } from "../../../ai/server/knowledge-base/answer.ts";
import { embeddingModelStatus, ollamaKnowledgeRanking, prepareKnowledgeVectors } from "../../../ai/server/knowledge-base/embeddings.ts";
import { createMilvusVectorStore, type VectorRow, type VectorStore } from "../../../ai/server/knowledge-base/vector-store.ts";

interface Op {
  op: string;
  [key: string]: unknown;
}

interface Job {
  id: number;
  clock: number;
  urls: Record<string, string>;
  store: { url: string; timeoutMs?: number };
  live?: string;
  ops: Op[];
}

let now = 0;
Date.now = () => now;

/** What a thrown error was, as test_kb_vectors_parity.py names the Python client's. */
function category(error: unknown): string {
  const named = error as { name?: unknown; message?: unknown } | undefined;
  if (named?.name === "TimeoutError") return "timeout";
  if (named?.name === "AbortError") return "abort";
  if (error instanceof TypeError) return error.message === "fetch failed" || error.message === "terminated" ? error.message : "TypeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return `Error: ${error.message}`;
  return `thrown: ${String(error)}`;
}

/** JSON with -0 told apart. */
const shown = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => (typeof item === "number" && Object.is(item, -0) ? "-0" : item)) ?? "undefined";

/** A store whose every collection is renamed under the live tests' prefix, refusing any name that would leave it. */
function renamed(store: VectorStore, prefix: string): VectorStore {
  const name = (collection: string) => {
    const target = `${prefix}${collection.replace(/^knowledge_/u, "")}`;
    if (!/^knowledge_it_[0-9a-f]{8}_/u.test(target)) throw new Error(`refused collection ${target}`);
    return target;
  };
  return {
    has: (collection, ids) => store.has(name(collection), ids),
    put: (collection, rows) => store.put(name(collection), rows),
    similarities: (collection, queries, ids) => store.similarities(name(collection), queries, ids),
    ping: () => store.ping(),
  };
}

async function run(op: Op, job: Job, store: VectorStore | Error): Promise<unknown> {
  const started = performance.now();
  const done = (result: Record<string, unknown>) => ({ ...result, ms: Math.round(performance.now() - started) });
  const url = job.urls[String(op.url ?? "embed")]!;
  const model = op.model as string | undefined;
  const keepAlive = op.keepAlive as number | string | undefined;
  const passages = () => (op.library ? knowledgePassageTexts(op.library as Parameters<typeof knowledgePassageTexts>[0], Boolean(op.deidentify)) : op.passages as string[]);
  try {
    switch (op.op) {
      case "advance":
        now += op.ms as number;
        return { value: "null" };
      case "together":
        return { values: await Promise.all((op.ops as Op[]).map((one) => run(one, job, store))) };
      case "status":
        return done({ value: shown(await embeddingModelStatus(url, model, fetch, op.now === undefined ? undefined : job.clock + (op.now as number))) });
      default:
        break;
    }
    if (store instanceof Error) throw store;
    switch (op.op) {
      case "rank":
      case "cached": {
        const controller = new AbortController();
        if (op.abort === "before") controller.abort();
        const timer = typeof op.abort === "number" ? setTimeout(() => controller.abort(), op.abort) : undefined;
        try {
          const ranking = ollamaKnowledgeRanking(url, controller.signal, fetch, (op.timeoutMs as number | undefined) ?? 8_000, model, keepAlive, store);
          if (op.op === "cached") return done({ value: shown(await ranking.cached(passages())) });
          return done({ value: shown(await ranking(op.queries as string[], passages())) });
        } finally {
          clearTimeout(timer);
        }
      }
      case "prepare":
        return done({ value: shown(await prepareKnowledgeVectors(url, passages(), { model, keepAlive, store, batchTimeoutMs: op.batchTimeoutMs as number | undefined })) });
      case "has":
        return done({ value: shown(await store.has(op.collection as string, op.ids as string[])) });
      case "put": {
        const rows = (op.rows as Array<{ id: string; vector: number[]; text: string }>).map((row): VectorRow => ({ id: row.id, vector: new Float32Array(row.vector), text: row.text }));
        await store.put(op.collection as string, rows);
        return done({ value: "null" });
      }
      case "similarities": {
        const queries = (op.queries as number[][]).map((query) => new Float32Array(query));
        return done({ value: shown(await store.similarities(op.collection as string, queries, op.ids as string[])) });
      }
      case "ping":
        return done({ value: shown(await store.ping()) });
      default:
        throw new Error(`unknown op ${op.op}`);
    }
  } catch (error) {
    return done({ threw: category(error) });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  const job = JSON.parse(line) as Job;
  now = job.clock;
  let store: VectorStore | Error;
  try {
    const milvus = createMilvusVectorStore({ url: job.store.url, timeoutMs: job.store.timeoutMs });
    store = job.live ? renamed(milvus, job.live) : milvus;
  } catch (error) {
    store = new Error(`store: ${category(error)}`);
  }
  const results: unknown[] = [];
  for (const op of job.ops) results.push(await run(op, job, store));
  process.stdout.write(`${JSON.stringify({ id: job.id, results })}\n`);
}
