// Knowledge Base ranking shadowed end to end: the Node server's own python-app module starts the real Python app with
// OMB_PYTHON_SHADOW=rank; the server's own code writes each teammate brief test_rank_shadow_contract.py asks for
// (chief-router/passages.ts) and runs each Data Room search over a Data Room synced from a fake Drive
// (data-room/sync.ts), and answers each question with the Knowledge Base's own answerFromKnowledge
// (knowledge-base/answer.ts) over a scripted model and, for some, a scripted embedding ranker. After each one this
// waits for the server's shadow to have finished with it. Prints the briefs, the hits, how each answer ended, the app's
// counts, the server's own counts and the module's log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import { passagesForBrief } from "../../../ai/server/chief-router/passages.ts";
import type { DriveClient } from "../../../ai/server/data-room/drive.ts";
import { extractText } from "../../../ai/server/data-room/extract.ts";
import { createDataRoomIndex } from "../../../ai/server/data-room/index-store.ts";
import { createDataRoomSync } from "../../../ai/server/data-room/sync.ts";
import { InvalidKnowledgeReply, LOCAL_MASKING, answerFromKnowledge } from "../../../ai/server/knowledge-base/answer.ts";
import type { KnowledgeRanking } from "../../../ai/server/knowledge-base/embeddings.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";
import type { ShadowCounts } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";

interface Document { id: string; name: string; passages: string[] }
interface Request {
  dataDir: string;
  held: string;
  briefs: { question: string; documents: Document[]; hosted: boolean }[];
  files: { id: string; name: string; text: string }[];
  searches: { query: string; hosted: boolean; limit: number | null }[];
  answers: { question: string; documents: Document[]; hosted: boolean; rank: "none" | "flat" | "cached" }[];
}

/** The model: every reply unreadable except the answer step's, which selects nothing, so retrieval always runs and
 * the parts that found passages get their second look. */
async function scripted(prompt: string): Promise<string> {
  if (!prompt.startsWith("Answer by selecting source quotes")) return "not json";
  // The rows are the prompt's one JSON array line (a retry may add lines after it).
  const rows = prompt.split("\n").map((line) => { try { return JSON.parse(line) as unknown; } catch { return null; } }).find(Array.isArray);
  return JSON.stringify({ parts: (rows ?? []).map(() => null) });
}

/** The embeddings: the same similarity for every passage, some at the 0.49 gate; with `cached`, every passage known. */
function ranker(kind: "flat" | "cached"): KnowledgeRanking {
  const rank = (async (queries: string[], quotes: string[]) =>
    queries.map((_, row) => quotes.map((_, at) => (row + at) % 3 === 0 ? 0.49 : 0.3))) as KnowledgeRanking;
  if (kind === "cached") rank.cached = async (quotes: string[]) => quotes.map((_, at) => at % 2 === 0);
  return rank;
}
type Counts = Record<string, { compared: number; differed: number }>;

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<Counts> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: Counts }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

/** Waits until the server's shadow has finished with `count` rankings, whatever became of each. */
async function finished(count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  const done = () => {
    const { compared, dropped, failed, skipped } = app.shadowCounts()!.rank!;
    return compared + dropped + failed + skipped;
  };
  while (done() < count) {
    if (Date.now() > deadline) throw new Error(`the shadow finished with fewer than ${count} rankings`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const drive: DriveClient = {
  listTree: async () => ({
    folders: ["root"],
    files: request.files.map(({ id, name }) => ({ id, name, mimeType: "text/plain", modifiedTime: "t1", parents: ["root"], link: `https://drive.example/${id}` })),
  }),
  startPageToken: async () => "tok1",
  changes: async () => ({ changes: [], newStartPageToken: "tok2" }),
  download: async (id) => new TextEncoder().encode(request.files.find((file) => file.id === id)!.text),
  export: async () => new Uint8Array(),
} as DriveClient;

const drive2: DriveClient = {
  ...drive,
  listTree: async () => ({
    folders: ["root"],
    files: [{ id: "vault", name: "Vault.txt", mimeType: "text/plain", modifiedTime: "t1", parents: ["root"], link: "https://drive.example/vault" }],
  }),
  download: async () => new TextEncoder().encode(`The portal code is ${request.held}. Nurses start at eight.`),
} as DriveClient;

interface Run { briefs: string[]; hits: unknown[]; answers: string[] }

/** Every brief, search and answer once; with `wait`, each one's comparison is finished with before the next. */
async function runAll(wait: boolean, label: string): Promise<Run> {
  const run: Run = { briefs: [], hits: [], answers: [] };
  let ranked = 0;
  const next = async () => { if (wait) await finished(++ranked); };
  const rooms = [drive, drive2].map((client, index) => createDataRoomSync({
    config: { folderId: "root", intervalMinutes: 15, serviceAccount: () => null }, drive: client,
    index: createDataRoomIndex(`${request.dataDir}/${label}-room-${index}`), extract: extractText, now: () => 5000,
    log: { info: () => {}, warn: () => {} },
  }));
  for (const room of rooms) await room.run();
  for (const { question, documents, hosted } of request.briefs) {
    run.briefs.push(passagesForBrief(question, documents, hosted));
    await next();
  }
  for (const { query, hosted, limit } of request.searches) {
    run.hits.push(rooms[0]!.search(query, { ...(limit === null ? {} : { limit }), ...(hosted ? {} : { masking: LOCAL_MASKING }) }));
    await next();
  }
  // A Data Room whose file holds a held secret: its search is skipped, never sent.
  run.hits.push(rooms[1]!.search("When do nurses start?"));
  await next();
  for (const { question, documents, hosted, rank } of request.answers) {
    try {
      run.answers.push(JSON.stringify(await answerFromKnowledge(question, documents, scripted, rank === "none" ? undefined : ranker(rank), false, { deidentify: hosted })));
    } catch (error) {
      if (!(error instanceof InvalidKnowledgeReply)) throw error;
      run.answers.push("InvalidKnowledgeReply");
    }
    await next(); // an answer shows its retrieval once, when the stage has run
  }
  return run;
}

const out: { alone: Run | null; shadowed: Run | null; counts: Counts | null; serverCounts: Record<string, ShadowCounts> | null; logs: string[] } = {
  alone: null, shadowed: null, counts: null, serverCounts: null, logs,
};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  // Saying what it masks, as the server's scrubbers do (a Knowledge Base file's passages are searched for it across cuts).
  addHeldSecretScrubber((text) => text.replaceAll(request.held, "•".repeat(6)), () => ({ generation: 1, holds: true, forms: [request.held] }));
  out.shadowed = await runAll(true, "shadowed");
  out.counts = await health();
  out.serverCounts = app.shadowCounts();
  // The same again with no shadow: every answer must be the same.
  setShadowHook(null);
  out.alone = await runAll(false, "alone");
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(out));
