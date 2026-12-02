// Runs the Node server's own Knowledge Base store and read routes for test_kb_store_parity.py, one JSON line in and one
// out on stdin and stdout, while the test runs the Python port beside it:
//
// - `raw`: createKnowledgeStore's own reads of one agent, in a folder of their own: damaged() before, list() (and
//   whether it set the file aside), enabled() and damaged() after.
// - `route`: routes/bot-knowledge.ts answering one GET (the TypeScript mode), its status, cache-control and body bytes.
// - `context`: which folder, reader level and agents the host socket's next answers are about, and the path of the
//   Knowledge Base read it holds in flight. The host socket is python-app/host.ts itself (startPythonHost), with
//   createBotKnowledge().host behind it, so the Python port asks it exactly as it asks the server, over a Unix socket
//   with a signed question bound to that read.
// - `prepared`, `listing`: the vectors each folder's routes asked to prepare, and what each folder holds at the end.
//
// Every folder gets the same deps: by agent a model or none, a local Ollama address or none (the view prepares vectors and
// asks for readiness only with one), an Ollama status, whether Milvus answers, and a data-protection decision that
// allows a model on this computer or refuses a hosted one, so every readiness reason shows. Runs in a throwaway HOME;
// touches only the test's folders.
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

import type { BotAccessLevel } from "../../../ai/shared/bot-access.ts";
import type { Decision } from "../../../ai/server/data-protection/guard.ts";
import { createKnowledgeStore } from "../../../ai/server/knowledge-base/store.ts";
import { KNOWLEDGE_READ_GROUP } from "../../../ai/server/python-app/groups.ts";
import { startPythonHost, type InflightRequests } from "../../../ai/server/python-app/host.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { createBotKnowledge, type KnowledgeReadSources } from "../../../ai/server/routes/bot-knowledge.ts";
import type { RouteContext } from "../../../ai/server/routes/table.ts";

const [socketPath, keyHex, rid] = process.argv.slice(2) as [string, string, string];
const owner = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] } as unknown as RequestAuth;
const refused = { allowed: false, destination: { kind: "hosted", engine: "Hosted engine" } } as Decision;
const allowed = { allowed: true, destination: { kind: "local", engine: "Ward model" } } as Decision;
const STATUSES = ["ready", "ready", "ollama-not-running", "model-not-pulled", "unreachable"] as const;
/** A fixed choice for each agent, from its id. */
const pick = (botId: string, salt: number, choices: number) => (botId.split("").reduce((sum, char) => sum + char.charCodeAt(0), salt) % choices);
// What the test is asking about: the host socket's answers follow it.
let context = { dir: "", level: "edit" as BotAccessLevel, bots: [] as string[] };

interface Folder { sources: KnowledgeReadSources; routes: ReturnType<typeof createBotKnowledge>["routes"]; prepared: Array<[string, string[]]> }
const folders = new Map<string, Folder>();
function folder(dir: string): Folder {
  let found = folders.get(dir);
  if (found) return found;
  const prepared: Array<[string, string[]]> = [];
  const created = createBotKnowledge({
    knowledge: createKnowledgeStore(dir),
    exists: (botId) => botId !== "b-missing",
    levelOf: () => context.level,
    sharedWorkspace: false,
    // Who may switch it, and who looks after it whatever their level (a team's manager), vary by agent: neither can
    // be worked out from the reader alone.
    canSwitch: (_auth, botId) => pick(botId, 5, 3) !== 0,
    managesKnowledge: (_auth, botId) => pick(botId, 6, 11) === 0,
    bots: () => context.bots.map((id) => ({ id, name: `Agent ${id}`, section: " Ward " })),
    writer: (botId) => (pick(botId, 4, 3) ? null : { via: "engine", generateText: async () => "{}" }),
    embeddingUrl: (botId) => (pick(botId, 0, 7) ? `http://127.0.0.1:9/api/embed#${pick(botId, 1, 5)}` : undefined),
    embeddingStatus: async (url) => STATUSES[Number(url.split("#")[1])]!,
    vectorStoreReady: async () => pick(context.bots[0] ?? "", 2, 4) !== 0,
    prepareVectors: async (_url, texts) => { prepared.push([context.bots[0] ?? "", texts]); return 0; },
    protection: { decide: (botId) => (pick(botId, 3, 2) ? allowed : refused), authorize: () => refused, enforced: () => false, guard: (_botId, generate) => generate },
  });
  found = { sources: created.host, routes: created.routes, prepared };
  folders.set(dir, found);
  return found;
}

async function route(dir: string, path: string) {
  const headers: Record<string, string> = {};
  const res = Object.assign(Object.create(null) as object, {
    setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value; },
    once: () => res, off: () => res, on: () => res,
  });
  let reply: { status: number; body: string } | null = null;
  const url = new URL(`http://x${path}`);
  try {
    await folder(dir).routes({
      req: {} as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method: "GET", auth: owner,
      json: ((_res: unknown, status: number, body: unknown) => { reply = { status, body: JSON.stringify(body) }; }) as RouteContext["json"],
      readBody: (async () => ({})) as unknown as RouteContext["readBody"],
    });
  } catch (error) {
    return { thrown: error instanceof Error ? error.message : String(error), cacheControl: headers["cache-control"] ?? null };
  }
  return { ...(reply ?? { status: 0, body: "" }), cacheControl: headers["cache-control"] ?? null };
}

function attempt<T>(read: () => T): T | { error: string } {
  try {
    return read();
  } catch (error) {
    return { error: error instanceof Error ? error.constructor.name : "unknown" };
  }
}

function raw(dir: string, botId: string) {
  const store = createKnowledgeStore(dir);
  const kb = join(dir, "knowledge-base");
  const before = attempt(() => store.damaged(botId));
  const names = () => { try { return readdirSync(kb).sort(); } catch { return []; } };
  const listed = names();
  const documents = attempt(() => store.list(botId));
  const after = names();
  return {
    damagedBefore: before && "copies" in before ? { copies: before.copies, latestAt: new Date(before.latestAt).toISOString() } : before,
    documents,
    setAside: after.length !== listed.length || after.some((name, index) => name !== listed[index]),
    enabled: attempt(() => store.enabled(botId)),
  };
}

function listing(dir: string): Array<[string, string, number]> {
  const kb = join(dir, "knowledge-base");
  return readdirSync(kb).sort().map((name) => {
    const path = join(kb, name);
    const stat = statSync(path);
    // A copy set aside is named for the time and 4 random bytes: its name is masked, its content and time kept.
    return [name.replace(/\.damaged-(\d{15})-[\da-f]{8}\.json$/u, (all, at: string) => (Number(at) > 1_750_000_000_000 ? ".damaged-<now>.json" : all)),
      stat.isDirectory() ? "<dir>" : readFileSync(path).toString("base64"), stat.mtimeMs];
  });
}

// The one request the Python port answers at a time, a Knowledge Base read of the path `context` names.
const inflight: InflightRequests = new Map();
const host = await startPythonHost({
  socketPath, key: () => Buffer.from(keyHex, "hex"), inflight,
  handlers: {
    // The visibility gate let every agent here through, as it does for the owner.
    visibility: (_auth, ask) => ({ filtersThreads: false, hiddenThreads: [], bots: Object.fromEntries(ask.bots.map((id) => [id, { exists: true, visible: true }])), routines: {}, oddHidden: [] }),
    scrubHeld: (texts) => texts, usageFacts: () => ({}),
    threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
    knowledge: () => folder(context.dir).sources,
  },
});

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
out({ ready: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line) continue;
  const ask = JSON.parse(line) as { op: string; dir: string; bot?: string; path?: string; level?: BotAccessLevel; bots?: string[] };
  if (ask.op === "raw") out(raw(ask.dir, ask.bot!));
  else if (ask.op === "context") {
    context = { dir: ask.dir, level: ask.level ?? "edit", bots: ask.bots ?? [] };
    inflight.set(rid, { auth: owner, path: ask.path ?? "", group: KNOWLEDGE_READ_GROUP });
    out({ ok: true });
  } else if (ask.op === "route") {
    context = { dir: ask.dir, level: ask.level ?? "edit", bots: ask.bots ?? [] };
    out(await route(ask.dir, ask.path!));
  } else if (ask.op === "prepared") out(folder(ask.dir).prepared);
  else if (ask.op === "listing") out(listing(ask.dir));
  else if (ask.op === "end") break;
}
await host.close();
