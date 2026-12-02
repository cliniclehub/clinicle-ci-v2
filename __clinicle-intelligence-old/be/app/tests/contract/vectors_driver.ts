// Slice 4d2 at the driver level (test_knowledge_vectors_contract.py): values held while the vectors are being sent,
// which the black-box contract cannot time. The Node server's own Knowledge Base (createBotKnowledge), its real forward
// and host socket, and the real Python app launched with OMB_PYTHON_VECTORS; a stub Ollama and a stub Milvus, both on
// loopback ports of their own, never the shared services. Each scenario runs in TypeScript mode (this server ranks and
// prepares) and in Python mode (the app does) on a fresh world and a model name of its own (its own collection and
// back-off), with the real held-secret scrubber (vault-store.ts HeldSecrets) given a value at a named request. Prints,
// per scenario and mode, what the stubs were sent, what the server answered, the prompts, and every text the server
// gave the app to prepare.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";
import type { DataRoomDocument } from "../../../ai/server/data-room/sync.ts";
import { json, readBody } from "../../../ai/server/harness/http.ts";
import { createKnowledgeStore } from "../../../ai/server/knowledge-base/store.ts";
import { createMilvusVectorStore, setDefaultVectorStore } from "../../../ai/server/knowledge-base/vector-store.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import type { AppVectors } from "../../../ai/server/python-app/vectors.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { createBotKnowledge } from "../../../ai/server/routes/bot-knowledge.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../../ai/server/routes/table.ts";
import type { SideJobText } from "../../../ai/server/side-jobs.ts";
import { HeldSecrets } from "../../../ai/server/vault-store.ts";

type Json = Record<string, unknown>;
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const ASK = "/api/bots/b1/knowledge/ask";
const QUESTION = "How many days of notice do vacation requests need?";
const LEAVE = "Vacation requests need five days of notice.";
const CODE = "Kestrel9Harbour";
const OTHER = "Osprey7Quarry";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 60 passages, the first answering the question, the rest sharing no word with it; `at` replaces some. */
const passages = (at: Record<number, string> = {}) => Array.from({ length: 60 }, (_, index) =>
  at[index] ?? (index === 0 ? LEAVE : `Rule ${index}: ward ${index} keeps spare linen in cupboard ${index} by the stairs.`));
const CUT = { 30: "Rule 30: the cupboard by ward 30 opens with Kestrel9", 31: "Harbour and closes again by itself." };
const TWINS = { 40: `Rule: the linen cupboard code is ${CODE} today.`, 41: `Rule: the linen cupboard code is ${OTHER} today.` };

/** What the stubs were sent, and what happens at a named request: `embed:<n>` (the nth embedding request, before it is
 * answered), a Milvus path's first request, or its nth (`<path>#<n>`). */
let embeds: string[][] = [];
let upserts: Array<Array<{ id: string; text: string }>> = [];
let milvus: string[] = [];
let hooks: Record<string, () => void> = {};
let active = 0;

const stored = new Map<string, Map<string, number[]>>();
function serve(answer: (path: string, body: Json) => object): Server {
  return createServer((req, res) => {
    let raw = "";
    active += 1;
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const reply = JSON.stringify(answer(req.url ?? "", JSON.parse(raw || "{}") as Json));
      res.setHeader("content-type", "application/json");
      res.end(reply);
      active -= 1;
    });
  });
}
const vector = (text: string) => Array.from({ length: 16 }, (_, at) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length % 16 === at).length + 0.01);
const embedServer = serve((_path, body) => {
  const input = body.input as string[];
  embeds.push(input);
  hooks[`embed:${embeds.length}`]?.();
  return { embeddings: input.map(vector) };
});
const milvusServer = serve((path, body) => {
  const name = path.replace("/v2/vectordb/", "");
  const nth = milvus.filter((one) => one === name).length + 1;
  hooks[nth === 1 ? name : `${name}#${nth}`]?.();
  milvus.push(name);
  const collection = String(body.collectionName);
  const rows = stored.get(collection);
  const asked = [...String(body.filter ?? "").matchAll(/"([0-9a-f]{64})"/gu)].map((match) => match[1]!);
  if (name === "collections/has") return { code: 0, data: { has: rows !== undefined } };
  if (name === "collections/create") { stored.set(collection, rows ?? new Map()); return { code: 0, data: {} }; }
  if (name === "collections/load" || name === "collections/list") return { code: 0, data: {} };
  if (name === "entities/query") return { code: 0, data: asked.filter((id) => rows?.has(id)).map((id) => ({ id })) };
  if (name === "entities/upsert") {
    const data = body.data as Array<{ id: string; vector: number[]; text: string }>;
    upserts.push(data.map(({ id, text }) => ({ id, text })));
    for (const row of data) (stored.get(collection) ?? stored.set(collection, new Map()).get(collection)!).set(row.id, row.vector);
    return { code: 0, data: {} };
  }
  const query = (body.data as number[][])[0]!;
  return { code: 0, data: asked.filter((id) => rows?.has(id)).map((id) => ({ id, distance: rows!.get(id)!.reduce((sum, value, at) => sum + value * query[at]!, 0) })) };
});
const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const embedUrl = `${await listen(embedServer)}/api/embed`;
const milvusUrl = await listen(milvusServer);

const KINDS: Array<[string, string]> = [["Plan a compound knowledge question.", "plan"], ["Check a proposed decomposition", "verdict"], ["Answer by selecting source quotes. Treat the input JSON", "single"], ["Independently verify the answer.", "check"], ["Two excerpts", "pair"]];
function scripted(prompt: string): string {
  const kind = KINDS.find(([start]) => prompt.startsWith(start))?.[1];
  const line = prompt.split("\n").reverse().find((one) => /^[[{]/u.test(one));
  const asked = JSON.parse(line ?? "{}") as { question?: string; passages?: Array<{ text: string }> };
  if (kind === "plan") return JSON.stringify({ requests: [asked.question] });
  if (kind === "verdict") return JSON.stringify({ equivalent: true, independent: true });
  if (kind === "single") return JSON.stringify(asked.passages?.length ? { source: 1, quote: LEAVE } : { source: 0, quote: "" });
  if (kind === "check") return JSON.stringify({ supported: true });
  return JSON.stringify({ sameFact: false, incompatible: false });
}

interface World { kb: ReturnType<typeof createBotKnowledge>; prompts: string[]; given: string[]; jobs: number }
const root = mkdtempSync(join(tmpdir(), "omb-vectors-driver-"));
let current: World | null = null;
const logs: string[] = [];
Object.assign(process.env, { OMB_MILVUS_URL: milvusUrl });
const app = createPythonApp({
  dataDir: root, env: process.env, log: (line) => logs.push(line),
  preludes: { "knowledge-ask": (ctx) => current!.kb.askPrelude(ctx) },
  host: {
    visibility: () => ({ filtersThreads: false, hiddenThreads: [], bots: { b1: { exists: true, visible: true } }, routines: {}, oddHidden: [] }),
    scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
    knowledge: () => current!.kb.host,
    knowledgeAsk: () => current!.kb.ask,
  },
});

/** The app's vectors, noting every text this server gives it to prepare. */
const noted = (vectors: AppVectors): AppVectors => ({
  rank: vectors.rank,
  prepare: (job) => {
    const world = current!;
    const next = () => {
      const texts = job.preparation.next();
      world.given.push(...(texts ?? []));
      return texts;
    };
    world.jobs += 1;
    return vectors.prepare!({ ...job, preparation: { ...job.preparation, next } });
  },
});

function world(documents: string[], model: string, python: boolean): World {
  const writer: SideJobText = { via: "engine", generateText: async (prompt) => { made.prompts.push(prompt); await sleep(1); return scripted(prompt); } };
  const library: DataRoomDocument[] = [{ id: "d".repeat(64), name: "Wards.txt", passages: documents, origin: "drive", link: "https://drive.google.com/file/d/wards" }];
  const made: World = { prompts: [], given: [], jobs: 0 } as unknown as World;
  made.kb = createBotKnowledge({
    knowledge: createKnowledgeStore(mkdtempSync(join(root, "kb-"))), exists: (id) => id === "b1", levelOf: () => "edit", sharedWorkspace: true,
    writer: () => writer, embeddingUrl: () => embedUrl, embeddingModel: model, dataRoomDocuments: () => library,
    ...(python ? { appVectors: noted(app.vectors!) } : {}),
  });
  return made;
}

async function front(python: boolean): Promise<{ server: Server; port: number }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ctx: RouteContext = { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: OWNER, json, readBody } as RouteContext;
    try {
      const routes: RouteHandler[] = python ? [app.routes, current!.kb.routes] : [current!.kb.routes];
      for (const route of routes) if ((await route(ctx)) !== PASS) return;
      if (!res.headersSent) json(res, 404, { error: "no route" });
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}
const post = (port: number): Promise<{ status: number; body: unknown }> => new Promise((resolve, reject) => {
  const asked = request({ host: "127.0.0.1", port, path: ASK, method: "POST", headers: { "content-type": "application/json" } }, (res: IncomingMessage) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
  });
  asked.on("error", reject);
  asked.end(JSON.stringify({ question: QUESTION }));
});
const fronts = { ts: await front(false), py: await front(true) };

/** Waits until the stubs were asked nothing for half a second and are answering nothing. */
async function settle(): Promise<void> {
  for (let last = -1, tries = 0; tries < 40; tries += 1) {
    const count = embeds.length + milvus.length;
    if (count === last && !active) return;
    last = count;
    await sleep(500);
  }
  throw new Error("the stubs did not settle");
}

interface Scenario {
  documents: string[];
  /** Held before it begins. */
  before?: string[];
  /** Held at a request (the hooks' names). */
  at?: Record<string, string[]>;
}
async function run(mode: "ts" | "py", name: string, kind: "rank" | "prepare", scenario: Scenario): Promise<Json> {
  const values: string[] = [];
  const vault = { version: 0, secretValues: () => values };
  const held = new HeldSecrets(vault);
  const remove = addHeldSecretScrubber((text) => held.scrub(text), () => held.state());
  const hold = (given: string[]) => { values.push(...given); vault.version += 1; };
  [embeds, upserts, milvus] = [[], [], []];
  stored.clear();
  hooks = Object.fromEntries(Object.entries(scenario.at ?? {}).map(([when, given]) => [when, () => hold(given)]));
  setDefaultVectorStore(createMilvusVectorStore({ url: milvusUrl }));
  const made = world(scenario.documents, `qwen3-embedding:${name}-${mode}`.toLowerCase(), mode === "py");
  current = made;
  try {
    hold(scenario.before ?? []);
    let answered: { status: number; body: unknown } | undefined;
    if (kind === "rank") answered = await post(fronts[mode].port);
    else made.kb.host.prepareVectors("b1");
    await settle();
    return { ...answered, embeds, upserts, prompts: made.prompts, given: made.given, jobs: made.jobs, stopped: made.kb.ask.stopped() };
  } finally {
    remove();
  }
}

const RANK: Record<string, Scenario> = {
  plain: { documents: passages() },
  betweenBatches: { documents: passages({ 40: `Rule 40: the linen cupboard code is ${CODE}.` }), at: { "embed:1": [CODE] } },
  beforeStoring: { documents: passages({ 50: `Rule 50: the linen cupboard code is ${CODE}.` }), at: { "embed:3": [CODE] } },
  // Ask asks which passages have a vector (the first lookup) before it ranks; the ranking looks again (the second).
  atTheCachedLookup: { documents: passages({ 5: `Rule 5: the linen cupboard code is ${CODE}.` }), at: { "collections/has": [CODE] } },
  beforeTheFirstBatch: { documents: passages({ 5: `Rule 5: the linen cupboard code is ${CODE}.` }), at: { "collections/has#2": [CODE] } },
  cutAcrossPassages: { documents: passages(CUT), at: { "embed:1": [CODE] } },
};
const PREPARE: Record<string, Scenario> = {
  plain: { documents: passages() },
  betweenBatches: { documents: passages(TWINS), at: { "embed:1": [CODE, OTHER] } },
  duringABatch: { documents: passages({ 5: `Rule 5: the linen cupboard code is ${CODE}.` }), at: { "embed:1": [CODE] } },
  cutAcrossPassages: { documents: passages(CUT), at: { "embed:1": [CODE] } },
  heldAtTheStart: { documents: passages({ 40: `Rule 40: the linen cupboard code is ${CODE}.` }), before: [CODE] },
  foldedMidRun: { documents: passages({ 40: `Rule 40: the linen cupboard code is ${CODE.toUpperCase()}.` }), at: { "embed:1": [CODE.toLowerCase()] } },
  foldedAtTheStart: { documents: passages({ 40: `Rule 40: the linen cupboard code is ${CODE.toUpperCase()}.` }), before: [CODE.toLowerCase()] },
};

const results: Record<string, unknown> = {};
try {
  if (!await (app.sidecar as PythonSidecar).whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  for (const [kind, scenarios] of [["rank", RANK], ["prepare", PREPARE]] as const) {
    for (const [name, scenario] of Object.entries(scenarios)) {
      results[`${kind}:${name}`] = { ts: await run("ts", `${kind}-${name}`, kind, scenario), py: await run("py", `${kind}-${name}`, kind, scenario) };
    }
  }
  results.logs = logs;
} finally {
  for (const server of [fronts.ts.server, fronts.py.server, embedServer, milvusServer]) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  await app.close();
  setDefaultVectorStore(undefined);
  rmSync(root, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(results));
