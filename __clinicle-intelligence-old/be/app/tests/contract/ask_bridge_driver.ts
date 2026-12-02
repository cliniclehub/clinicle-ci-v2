// Slice 4b2b at the driver level: what the black-box contract cannot reach (test_knowledge_ask_contract.py), with the
// Node server's own Knowledge Base (createBotKnowledge) and its real forward and host socket in front of the real
// Python app (createPythonApp with OMB_PYTHON_ROUTES=knowledge-ask). Each scenario runs twice on a fresh copy of the
// same world: TypeScript mode (the route answers) and Python mode (the group forwards, the app answers on the session).
// The real data-protection guard writes the audit rows (a policy that allows Knowledge Base text anywhere, so a hosted
// model is reached without any bypass of the server's own policy: this is a driver, not the server), and the agent's
// model is scripted here. Prints, per scenario, each mode's status and body, the prompts and options the model was
// sent, the audit rows (without `at`), and what each scenario measures besides.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../../ai/shared/redact.ts";
import { createDataProtection } from "../../../ai/server/data-protection/guard.ts";
import type { DataProtectionPolicy } from "../../../ai/server/data-protection/policy.ts";
import type { DataRoomDocument } from "../../../ai/server/data-room/sync.ts";
import { json, readBody } from "../../../ai/server/harness/http.ts";
import { createKnowledgeStore, type KnowledgeStore } from "../../../ai/server/knowledge-base/store.ts";
import { setDefaultVectorStore } from "../../../ai/server/knowledge-base/vector-store.ts";
import { createMemoryVectorStore } from "../../../ai/server/knowledge-base/vector-store.testing.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { createBotKnowledge } from "../../../ai/server/routes/bot-knowledge.ts";
import type { KnowledgeAskSources } from "../../../ai/server/routes/knowledge-ask-bridge.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../../ai/server/routes/table.ts";
import type { SideJobText } from "../../../ai/server/side-jobs.ts";

type Json = Record<string, unknown>;
const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const ASK = "/api/bots/b1/knowledge/ask";
const QUESTION = "How many days of notice do vacation requests need?";
const LEAVE = "Vacation requests need five days of notice. A manager approves vacation requests.";
const PATIENT = "Patient Ahmed Al-Harbi was admitted with chest pain on the ward. His nurse is Mona Saleh.";
const FEES = "A consultation costs 150 SAR. A follow-up visit costs 90 SAR.";
const ENGLISH = "The ward is open to visitors in the afternoon and in the evening, and the nurses are on duty at all hours.";
const ARABIC = String.fromCodePoint(0x645, 0x627, 0x20, 0x647, 0x64a, 0x20, 0x645, 0x62f, 0x629, 0x20, 0x627, 0x644, 0x625, 0x62c, 0x627, 0x632, 0x629, 0x61f);
const HELD = "hunter2pass";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const KINDS: Array<[string, string]> = [
  ["Plan a compound knowledge question.", "plan"],
  ["Check a proposed decomposition", "verdict"],
  ["Translate each search query into", "translate"],
  ["Answer by selecting source quotes. The JSON below", "answer"],
  ["Answer by selecting source quotes. Treat the input JSON", "single"],
  ["Independently verify proposed answers", "verify"],
  ["Independently verify the answer.", "check"],
  ["Two excerpts from an organisation's documents", "pair"],
];
const kindOf = (prompt: string) => KINDS.find(([start]) => prompt.startsWith(start))?.[1] ?? "unknown";
function payload(prompt: string): unknown {
  const lines = prompt.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) if (/^[[{]/u.test(lines[index]!)) return JSON.parse(lines[index]!);
  return null;
}
const firstSentence = (text: string) => text.split(/(?<=[.!?])\s+/u)[0]!.trim() || text;
type Passages = Array<{ source: number; text: string }>;

/** The model: each first passage's first sentence, every check passed; `translation` is what it translates into. */
function scripted(prompt: string, translation = "vacation notice"): string {
  const asked = payload(prompt) as Json & Json[];
  switch (kindOf(prompt)) {
    case "plan": return JSON.stringify({ requests: [String(asked.question)] });
    case "verdict": return JSON.stringify({ equivalent: true, independent: true });
    case "translate": return JSON.stringify({ translations: (asked.queries as string[]).map(() => translation) });
    case "answer": return JSON.stringify({ parts: (asked as unknown as Array<{ passages: Passages }>).map(({ passages }) => passages.length ? { source: 1, quote: firstSentence(passages[0]!.text) } : null) });
    case "verify": return JSON.stringify({ supported: (asked as unknown as Json[]).map((row) => row.quote !== null) });
    case "single": {
      const passages = asked.passages as Passages;
      return passages.length ? JSON.stringify({ source: 1, quote: firstSentence(passages[0]!.text) }) : JSON.stringify({ source: 0, quote: "" });
    }
    case "check": return JSON.stringify({ supported: true });
    case "pair": return JSON.stringify({ sameFact: false, incompatible: false });
    default: return "{}";
  }
}

interface WorldOptions {
  files?: Array<[string, string]>;
  hosted?: boolean;
  clinic?: boolean;
  ranked?: boolean;
  dataRoom?: DataRoomDocument[];
  noWriter?: boolean;
  translation?: string;
  askTimeoutMs?: number;
  drainLimitMs?: number;
  /** The model holds its first call until `release()`; with `ignoreAbort`, it answers even after its call is aborted. */
  hold?: boolean;
  ignoreAbort?: boolean;
  /** Runs inside the first model call. */
  during?: (world: World) => void;
}

interface World {
  knowledge: KnowledgeStore;
  kb: ReturnType<typeof createBotKnowledge>;
  prompts: Array<{ prompt: string; options: Json }>;
  audit: Json[];
  level: "edit" | "none";
  held: Promise<void>;
  release(): void;
  holding: Promise<void>;
  /** Host questions the app asked, by path (begin, generate, rank, finish). */
  questions: Record<string, number>;
  warnings: string[];
}

let embedUrl = "";
const root = mkdtempSync(join(tmpdir(), "omb-ask-driver-"));
const POLICY: DataProtectionPolicy = { knowledgeBase: "any", conversations: "local-only", approvedInstances: [] };
const HOSTED_ENTRY = { driver: "claudeAgent", displayName: "Hosted model" };
const LOCAL_ENTRY = { driver: "openai-compat", displayName: "Ward model", config: { url: "http://127.0.0.1:9/v1" } };

function world(options: WorldOptions = {}): World {
  const knowledge = createKnowledgeStore(mkdtempSync(join(root, "kb-")));
  for (const [name, text] of options.files ?? [["Leave.txt", LEAVE], ["Fees.txt", FEES]]) knowledge.add("b1", { name, text });
  let release = () => {};
  let holding = () => {};
  const made = {
    knowledge, prompts: [], audit: [], level: "edit", questions: {}, warnings: [],
    held: new Promise<void>((resolve) => { release = resolve; }),
    holding: new Promise<void>((resolve) => { holding = resolve; }),
  } as unknown as World;
  made.release = release;
  const entry = options.hosted ? HOSTED_ENTRY : LOCAL_ENTRY;
  const instanceId = options.hosted ? "hosted" : "ward";
  const protection = createDataProtection({ policy: () => POLICY, audit: (record) => { const { at: _at, ...rest } = record; made.audit.push(rest as Json); } });
  const writer: SideJobText = {
    via: "engine",
    generateText: async (prompt, given) => {
      const { signal, ...rest } = given ?? {};
      made.prompts.push({ prompt, options: rest as Json });
      const call = made.prompts.length;
      if (call === 1) options.during?.(made);
      if (call === 1 && options.hold) {
        holding();
        if (options.ignoreAbort) await made.held;
        else await new Promise<void>((resolve, reject) => {
          void made.held.then(resolve);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      // A model answers over the network: never in the same tick.
      await sleep(1);
      signal?.throwIfAborted?.();
      return scripted(prompt, options.translation);
    },
  };
  made.kb = createBotKnowledge({
    knowledge, exists: (id) => id === "b1", levelOf: () => made.level, sharedWorkspace: true,
    writer: () => (options.noWriter ? null : writer),
    ...(options.ranked ? { embeddingUrl: () => embedUrl } : {}),
    ...(options.clinic ? { alwaysDeidentify: () => true } : {}),
    ...(options.dataRoom ? { dataRoomDocuments: () => options.dataRoom! } : {}),
    ...(options.askTimeoutMs ? { askTimeoutMs: options.askTimeoutMs } : {}),
    ...(options.drainLimitMs ? { drainLimitMs: options.drainLimitMs } : {}),
    protection: {
      decide: () => protection.decide("knowledge-base", instanceId, entry),
      authorize: (botId) => protection.authorizeKnowledge(botId, instanceId, entry),
      enforced: () => false,
      guard: (botId, generate) => protection.guardKnowledgeText(botId, instanceId, entry, generate),
    },
  });
  return made;
}

/** The world the app's host questions are answered from now. */
let current: World | null = null;
/** How long this server spent answering the app's host questions, by path, the model's own time aside (it answers in
 * about a millisecond here): what of an answer's time in Python mode is this server's, not the app's. */
const hostMs: Record<string, number> = {};
const counted = (sources: () => KnowledgeAskSources): KnowledgeAskSources => {
  const count = (path: string) => { current!.questions[path] = (current!.questions[path] ?? 0) + 1; };
  const timed = <T>(path: string, run: () => T): T => {
    const started = performance.now();
    const settle = () => { hostMs[path] = (hostMs[path] ?? 0) + performance.now() - started; };
    const out = run();
    if (out instanceof Promise) void out.then(settle, settle);
    else settle();
    return out;
  };
  return {
    begin: (rid, asked, options) => { count("begin"); return timed("begin", () => sources().begin(rid, asked, options)); },
    generate: (rid, prompt) => { count("generate"); return timed("generate", () => sources().generate(rid, prompt)); },
    cached: (rid, ids) => { count("cached"); return timed("cached", () => sources().cached(rid, ids)); },
    rank: (rid, queries, passages) => { count("rank"); return timed("rank", () => sources().rank(rid, queries, passages)); },
    finish: (rid, result) => { count("finish"); return timed("finish", () => sources().finish(rid, result)); },
    malformed: (rid, respond) => sources().malformed(rid, respond),
    unanswered: (rid) => sources().unanswered(rid),
    answersItself: (rid) => sources().answersItself(rid),
    stopped: () => sources().stopped(),
  };
};

const logs: string[] = [];
const app = createPythonApp({
  dataDir: root, env: process.env, log: (line) => logs.push(line),
  preludes: { "knowledge-ask": (ctx) => current!.kb.askPrelude(ctx) },
  host: {
    visibility: (_auth, ask) => ({ filtersThreads: false, hiddenThreads: [], bots: Object.fromEntries(ask.bots.map((bot) => [bot, { exists: true, visible: true }])), routines: {}, oddHidden: [] }),
    scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
    knowledge: () => current!.kb.host,
    knowledgeAsk: () => counted(() => current!.kb.ask),
  },
});

/** A front server as index.ts runs the routes: the Python app's forward first (Python mode), then the route. */
async function front(python: boolean): Promise<{ server: Server; port: number }> {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ctx: RouteContext = { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: OWNER, json, readBody } as RouteContext;
    try {
      const routes: RouteHandler[] = python ? [app.routes, current!.kb.routes] : [current!.kb.routes];
      for (const route of routes) if ((await route(ctx)) !== PASS) return;
      if (!res.headersSent) json(res, 404, { error: "no route" });
    } catch (error) {
      if (!res.headersSent) json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

interface Answered { status: number; cache: string | undefined; body: unknown; ms: number }
function post(port: number, body: unknown, leave?: () => Promise<void>): Promise<Answered | null> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // One connection each: a scenario that holds this process's thread outlasts the server's keep-alive, which then
    // closes a reused connection as the next question is written on it (ECONNRESET).
    const asked = request({ host: "127.0.0.1", port, path: ASK, method: "POST", headers: { "content-type": "application/json" }, agent: false }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, cache: res.headers["cache-control"] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), ms: Date.now() - started }));
    });
    asked.on("error", (error) => (leave ? resolve(null) : reject(error)));
    asked.end(JSON.stringify(body));
    if (leave) void leave().then(() => asked.destroy());
  });
}

const fronts: Record<"ts" | "py", { server: Server; port: number }> = { ts: await front(false), py: await front(true) };

interface Side { status?: number; cache?: string; body?: unknown; ms?: number; prompts: World["prompts"]; audit: Json[]; questions: Json; stopped: Json; warnings: string[]; extra?: Json }
/** One scenario in a mode, on a fresh world: `act` asks, and may ask more. */
async function side(mode: "ts" | "py", options: WorldOptions, act?: (world: World, port: number) => Promise<Json | undefined>): Promise<Side> {
  const made = world(options);
  current = made;
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { made.warnings.push(args.map(String).join(" ")); };
  try {
    let answered: Answered | null = null;
    let extra: Json | undefined;
    if (act) extra = await act(made, fronts[mode].port);
    else answered = await post(fronts[mode].port, { question: QUESTION });
    await sleep(50);
    return {
      ...(answered ? { status: answered.status, cache: answered.cache, body: answered.body, ms: answered.ms } : {}),
      prompts: made.prompts, audit: made.audit, questions: made.questions, stopped: made.kb.ask.stopped(), warnings: made.warnings, ...(extra ? { extra } : {}),
    };
  } finally {
    console.warn = warn;
  }
}

async function both(options: WorldOptions, question: unknown = { question: QUESTION }) {
  const act = async (_made: World, port: number) => {
    const answered = await post(port, question);
    return { status: answered!.status, cache: answered!.cache, body: answered!.body, ms: answered!.ms };
  };
  return { ts: await side("ts", options, act), py: await side("py", options, act) };
}

// A local Ollama's /api/embed for the ranked scenarios: words shared point the same way.
const embedServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    const { input } = JSON.parse(raw || "{}") as { input?: string[] };
    const vector = (text: string) => Array.from({ length: 16 }, (_, at) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length % 16 === at).length + 0.01);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ embeddings: (input ?? []).map(vector) }));
  });
});
await new Promise<void>((resolve) => embedServer.listen(0, "127.0.0.1", resolve));
embedUrl = `http://127.0.0.1:${(embedServer.address() as AddressInfo).port}/api/embed`;
setDefaultVectorStore(createMemoryVectorStore());

const results: Record<string, unknown> = {};
try {
  if (!await (app.sidecar as PythonSidecar).whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  const patients: Array<[string, string]> = [["Leave.txt", LEAVE], ["Patients.txt", PATIENT], ["Fees.txt", FEES]];
  results.hosted = await both({ hosted: true, files: patients }, { question: "Was Patient Ahmed Al-Harbi admitted with chest pain?" });
  results.hostedRanked = await both({ hosted: true, ranked: true, files: patients }, { question: "Was Patient Ahmed Al-Harbi admitted with chest pain?" });
  results.clinic = await both({ clinic: true, files: patients }, { question: "Who is the nurse of Patient Ahmed Al-Harbi?" });
  results.local = await both({ files: patients }, { question: "Who is the nurse of Patient Ahmed Al-Harbi?" });
  // A translation holding a phone number: the next prompt would carry it. The guard refuses it for a hosted model; the
  // bridge refuses it first, for a clinic's own model too.
  const english: Array<[string, string]> = [["Leave.txt", LEAVE], ["Ward.txt", ENGLISH]];
  const phone = "vacation notice for 055-7654321";
  results.guardHosted = await both({ hosted: true, files: english, translation: phone }, { question: ARABIC });
  results.guardClinic = await both({ clinic: true, files: english, translation: phone }, { question: ARABIC });
  results.dataRoom = await both({ files: [["Fees.txt", FEES]], dataRoom: [{ id: "d".repeat(64), name: "Rota.pdf", passages: ["Vacation requests need seven days of notice on the ward."], origin: "drive", link: "https://drive.google.com/file/d/rota", pages: [3], revision: "a".repeat(32) }] });
  {
    const removeScrubber = addHeldSecretScrubber((text) => text.replaceAll(HELD, HELD_SECRET_MASK));
    try {
      results.held = await both({ files: [["Leave.txt", LEAVE], ["Wifi.txt", `The guest wifi password is ${HELD}.`]] });
    } finally {
      removeScrubber();
    }
  }
  results.accessTaken = await both({ during: (made) => { made.level = "none"; } });
  results.noWriter = await both({ noWriter: true });
  // The one lock: a bridged Ask held at the model refuses a conversation's answer, and the other way round.
  const lock = async (mode: "ts" | "py") => side(mode, { hold: true }, async (made, port) => {
    const asking = post(port, { question: QUESTION });
    await made.holding;
    const chat = await made.kb.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal });
    made.release();
    const first = await asking;
    const reverse = world({ hold: true });
    current = reverse;
    const chatting = reverse.kb.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal });
    await reverse.holding;
    const asked = await post(port, { question: QUESTION });
    reverse.release();
    const chatted = await chatting;
    current = made;
    return { chatWhileAsk: chat, ask: { status: first?.status, body: first?.body }, askWhileChat: { status: asked?.status, body: asked?.body }, chat: { ok: chatted?.ok } };
  });
  results.lock = { ts: await lock("ts"), py: await lock("py") };
  // A model that ignores its abort: the caller leaves, the agent drains (409) until the call settles or the drain limit.
  const drain = async (mode: "ts" | "py") => side(mode, { hold: true, ignoreAbort: true, drainLimitMs: 600 }, async (made, port) => {
    await post(port, { question: QUESTION }, () => made.holding);
    await sleep(100);
    const draining = await post(port, { question: QUESTION });
    await sleep(800);
    const after = await post(port, { question: QUESTION });
    made.release();
    await sleep(50);
    return { draining: { status: draining?.status, body: draining?.body }, after: { status: after?.status } };
  });
  results.drain = { ts: await drain("ts"), py: await drain("py") };
  // A large library (32 files, about 1.1 MB): each library is new to the app, so its first answer prepares every passage.
  const big = (seed: string): Array<[string, string]> => Array.from({ length: 32 }, (_, file) => [
    `Library ${file}.txt`,
    Array.from({ length: 400 }, (_, row) => `Rule ${seed}${file}-${row}: vacation requests in ward ${row} need ${row % 9 + 1} days of notice and a signed form ${"x".repeat(row % 7)}.`).join("\n"),
  ]);
  // The time limit while the app's thread is busy preparing it (de-identified, for a hosted model, so the preparation
  // outlasts the limit): this server's 504 is on time.
  const busy = async (mode: "ts" | "py") => side(mode, { files: big("a"), askTimeoutMs: 1_000, hosted: true }, async (_made, port) => {
    const answered = await post(port, { question: QUESTION });
    return { status: answered?.status, body: answered?.body, ms: answered?.ms };
  });
  results.busy = { ts: await busy("ts"), py: await busy("py") };
  // The same library's answers within Ask's own limit: the first (cold for the app) and three more (warm).
  const timed = async (mode: "ts" | "py") => side(mode, { files: big("b") }, async (_made, port) => {
    const answers: Answered[] = [];
    const server: number[] = [];
    for (let at = 0; at < 4; at += 1) {
      for (const key of Object.keys(hostMs)) delete hostMs[key];
      answers.push((await post(port, { question: QUESTION }))!);
      server.push(Math.round(Object.values(hostMs).reduce((sum, ms) => sum + ms, 0)));
    }
    return { statuses: answers.map(({ status }) => status), ms: answers.map(({ ms }) => ms), bodies: answers.map(({ body }) => body), hostMs: server };
  });
  results.timed = { ts: await timed("ts"), py: await timed("py") };
  results.logs = logs;
} finally {
  for (const { server } of Object.values(fronts)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  await new Promise<void>((resolve) => { embedServer.closeAllConnections(); embedServer.close(() => resolve()); });
  await app.close();
  setDefaultVectorStore(undefined);
  rmSync(root, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(results));
