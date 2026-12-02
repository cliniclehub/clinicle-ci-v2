import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appendDecision, flushDecisionLog } from "../decision-log.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createKnowledgeStore } from "../knowledge-base/store.ts";
import { createBotKnowledge } from "../routes/bot-knowledge.ts";
import { createPrivateRecords } from "../host/private-records.ts";
import type { UsageRow } from "../usage-ledger.ts";
import type { LiveTurnView } from "../usage-trace/recorder.ts";
import { decisionLogBytes, HOST_CONNECTIONS_MAX, HOST_HEADER, SCRUB_QUESTIONS_MAX, SCRUB_SLACK, signHostRequest, startPythonHost, threadsShown, traceLive, traceTitles, usageFacts, visibilityFacts, type HostHandlers, type InflightRequest, type PythonHost, type UsageFact, type VisibilityAsk } from "./host.ts";

const LIVE: LiveTurnView = { threadId: "t-1", turnId: "turn-9", provider: "claudeAgent", startedAt: 1_790_000_000_000, spans: [{ kind: "tool", id: "x", threadId: "t-1", turnId: "turn-9", name: "bash", startedAt: 1_790_000_000_100, status: "ok", timedBy: "engine", running: true }] };
const BOT = { botId: "b-1", botName: "Ada", model: "m-1", driverKind: "claudeAgent" };
const MESSAGES = [
  { id: "m-1", role: "user" as const, kind: "text" as const, text: "  Compare   the pricing\npages ", at: 1_790_000_000_000 },
  { id: "m-2", role: "bot" as const, kind: "text" as const, text: "Done", turnId: "turn-9", requestMessageId: "m-1", at: 1_790_000_000_500 },
];

const posix = process.platform !== "win32";
const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const open: PythonHost[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function post(socketPath: string, path: string, body: string, headers: Record<string, string> = {}, method = "POST"): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function subject(handlers: Partial<HostHandlers> = {}, scrubBudget: (() => number) | null = () => 1_000_000) {
  const dir = mkdtempSync("/tmp/omb-host-");
  dirs.push(dir);
  const key = randomBytes(32);
  // A request of each group that asks general questions: its own questions are asked about it.
  const inflight = new Map<string, InflightRequest>([
    ["rid-1", { auth: owner, path: "/api/decisions", group: "records" }],
    ["rid-usage", { auth: owner, path: "/api/usage", group: "usage" }],
    ["rid-traces", { auth: owner, path: "/api/usage/traces", group: "traces" }],
  ]);
  const asked: Array<{ auth: RequestAuth } & VisibilityAsk> = [];
  const facts: UsageFact[][] = [];
  const host = await startPythonHost({
    socketPath: join(dir, "host.sock"),
    key: () => key,
    inflight,
    handlers: {
      visibility: (auth, ask) => { asked.push({ auth, ...ask }); return { filtersThreads: true, hiddenThreads: ask.threads.filter((id) => id.startsWith("hidden")), bots: {}, routines: {}, oddHidden: [] }; },
      scrubHeld: (texts) => texts.map((text) => text.replaceAll("hunter2", "••••••")),
      usageFacts: (want) => { facts.push(want); return usageFacts({ prices: () => ({ default: { inputPerMillion: 1, outputPerMillion: 2 } }), budget: () => null, currency: () => "EUR" }, want); },
      threadsShown: (_auth, ask) => threadsShown((id) => typeof id === "string" && id.startsWith("t-"), ask),
      traceLive: () => traceLive({ recorder: { liveTurns: () => [LIVE] }, liveBot: (threadId) => (threadId === "t-1" ? BOT : null) }),
      traceTitles: (roots) => traceTitles((threadId) => (threadId === "t-1" ? MESSAGES : []), roots),
      knowledge: () => { throw new Error("no Knowledge Base here"); },
      ...handlers,
    },
    ...(scrubBudget ? { scrubBudget } : {}),
  });
  open.push(host);
  const ask = (path: string, question: unknown, options: { rid?: string; signedPath?: string; signedBody?: string; nonce?: string; iat?: number; withKey?: Buffer } = {}) => {
    const body = JSON.stringify(question);
    const header = signHostRequest(options.withKey ?? key, {
      rid: options.rid ?? "rid-1", nonce: options.nonce ?? randomBytes(12).toString("base64url"), iat: options.iat ?? Date.now(),
      path: options.signedPath ?? path, body: Buffer.from(options.signedBody ?? body),
    });
    return post(host.socketPath, path, body, { [HOST_HEADER]: header });
  };
  return { host, ask, asked, facts, inflight, key };
}

describe("the facts the host gives for a reader", () => {
  it("are what host/private-records.ts reads of the reader's view: hidden threads, and each bot's existence and sight", () => {
    const visible = { filtersThreads: true, hides: (id: string) => id.startsWith("hidden"), bot: (id: string) => id === "b-team" };
    const exists = (id: string) => id !== "b-gone";
    expect(visibilityFacts(visible, exists, { threads: ["t-1", "hidden-1"], bots: ["b-team", "b-own", "b-gone"] })).toEqual({
      filtersThreads: true,
      hiddenThreads: ["hidden-1"],
      bots: { "b-team": { exists: true, visible: true }, "b-own": { exists: true, visible: false }, "b-gone": { exists: false, visible: false } },
      routines: {},
      oddHidden: [],
    });
    // The same view through private-records.ts: the facts decide exactly what it decides.
    const records = createPrivateRecords({ visibleFor: () => visible as never, botExists: exists, routine: () => undefined });
    const row = { at: "2026-11-01T00:00:00.000Z", threadId: "hidden-1", botId: "b-own", summary: "words", decision: "user-approved" as const, source: "user" as const };
    expect(records.decisionRow({} as never)(row)).toEqual({ at: row.at, threadId: "", botId: "private", botName: "Private bot", decision: row.decision, source: row.source });
  });

  it("answer each routine as routineVisible does, and each odd thread id as hides does, so a usage row narrows alike", () => {
    // A routine in someone's private chat (routineShown false) is hidden; one in a room the reader sees is not.
    const routines: Record<string, { groupId: string; home: string | null }> = { "r-mine": { groupId: "g-1", home: null }, "r-theirs": { groupId: "g-1", home: "bob" } };
    const visible = {
      filtersThreads: true, everything: false,
      hides: (id: unknown) => typeof id === "string" ? id.startsWith("hidden") : id === undefined,
      bot: () => true, group: () => true,
      routineShown: (routine: { home?: unknown }) => routine.home === null,
    };
    const routine = (id: string) => (Object.hasOwn(routines, id) ? routines[id] : undefined);
    const facts = visibilityFacts(visible as never, () => true, { threads: [], bots: [], routines: ["r-mine", "r-theirs", "r-gone"], odd: [{}, { value: 5 }] }, routine);
    expect(facts.routines).toEqual({ "r-mine": { exists: true, visible: true }, "r-theirs": { exists: true, visible: false }, "r-gone": { exists: false, visible: false } });
    expect(facts.oddHidden).toEqual([true, false]);
    const records = createPrivateRecords({ visibleFor: () => visible as never, botExists: () => true, routine });
    const row = (routineId: string): UsageRow => ({ at: "2026-11-01T00:00:00.000Z", botId: "b", botName: "B", threadId: "t-1", instanceId: "i", driverKind: "d", model: "m", input: 1, output: 1, costUsd: null, trigger: { kind: "routine", routineId, label: "Nightly" } });
    for (const id of ["r-mine", "r-theirs", "r-gone"]) {
      const hiddenRoutine = facts.routines[id]!.exists && !facts.routines[id]!.visible;
      expect(records.usageRow({} as never)(row(id)).trigger).toEqual(hiddenRoutine ? { kind: "routine", routineId: "private", label: "Private routine" } : row(id).trigger);
    }
  });

  it("for traces: canSee of each thread, the live turns read once with each thread's bot, and titles as askedTitle gives them", () => {
    const seen: unknown[] = [];
    expect(threadsShown((id) => { seen.push(id); return id === "t-1"; }, { threads: ["t-1", "t-2"], odd: [{}, { value: 7 }] })).toEqual({ shown: ["t-1"], oddShown: [false, false] });
    expect(seen).toEqual(["t-1", "t-2", undefined, 7]);
    let reads = 0;
    const live = traceLive({ recorder: { liveTurns: () => { reads += 1; return [LIVE, { ...LIVE, turnId: "turn-10" }, { ...LIVE, threadId: "t-2" }]; } }, liveBot: (threadId) => (threadId === "t-1" ? BOT : null) });
    expect(reads).toBe(1);
    expect(live.bots).toEqual({ "t-1": BOT, "t-2": null });
    // The asked-for message, else the last person's text before the turn started.
    expect(traceTitles(() => MESSAGES, [{ threadId: "t-1", turnId: "turn-9", startedAt: 0 }, { threadId: "t-1", startedAt: 1_790_000_000_000 }, { startedAt: 0 }]))
      .toEqual({ titles: ["Compare the pricing pages", "Compare the pricing pages", ""] });
    // A conversation the store cannot read stops the titles there, with the error the route's 500 would carry.
    const unreadable = (threadId: string) => { if (typeof threadId !== "string") throw new Error("Provided value cannot be bound to SQLite parameter 1."); return MESSAGES; };
    expect(traceTitles(unreadable, [{ threadId: "t-1", turnId: "turn-9", startedAt: 0 }, { threadId: 42, startedAt: 0 }, { threadId: "t-1", startedAt: 0 }]))
      .toEqual({ titles: ["Compare the pricing pages"], error: "Provided value cannot be bound to SQLite parameter 1." });
  });

  it("are read in the usage handler's order: prices, then the budget, the currency only when asked", () => {
    const calls: string[] = [];
    const sources = { prices: () => { calls.push("prices"); return null; }, budget: () => { calls.push("budget"); return null; }, currency: () => { calls.push("currency"); return "USD"; } };
    expect(usageFacts(sources, ["prices"])).toEqual({ prices: null });
    expect(usageFacts(sources, ["budget", "currency"])).toEqual({ budget: null, currency: "USD" });
    expect(calls).toEqual(["prices", "budget", "currency"]);
  });
});

describe.runIf(posix)("the Python app's host socket", () => {
  it("answers a signed question about a request in flight, for that request's reader", async () => {
    const { host, ask, asked } = await subject();
    expect(statSync(host.socketPath).mode & 0o777).toBe(0o600);
    const answer = await ask("/v1/visibility", { threads: ["t-1", "hidden-2"], bots: ["b-1"] });
    expect(answer).toEqual({ status: 200, body: { filtersThreads: true, hiddenThreads: ["hidden-2"], bots: {}, routines: {}, oddHidden: [] } });
    expect(asked).toEqual([{ auth: owner, threads: ["t-1", "hidden-2"], bots: ["b-1"], routines: [], odd: [] }]);
    expect(await ask("/v1/scrub-held", { texts: ["pw hunter2", "plain"] })).toEqual({ status: 200, body: { texts: ["pw ••••••", "plain"] } });
  });

  it("passes routines and odd thread ids on, and answers the usage facts asked for, in the order asked", async () => {
    const { ask, asked, facts } = await subject();
    expect((await ask("/v1/visibility", { threads: [], bots: [], routines: ["r-1"], odd: [{}, { value: null }] })).status).toBe(200);
    expect(asked.at(-1)).toMatchObject({ routines: ["r-1"], odd: [{}, { value: null }] });
    const usage = { rid: "rid-usage" };
    expect(await ask("/v1/usage-facts", { want: ["prices"] }, usage)).toEqual({ status: 200, body: { prices: { default: { inputPerMillion: 1, outputPerMillion: 2 } } } });
    expect(await ask("/v1/usage-facts", { want: ["budget", "currency"] }, usage)).toEqual({ status: 200, body: { budget: null, currency: "EUR" } });
    expect(facts).toEqual([["prices"], ["budget", "currency"]]);
    for (const want of [["spend"], "prices", ["prices", "prices", "prices", "budget"]]) {
      expect((await ask("/v1/usage-facts", { want }, usage)).status).toBe(400);
    }
    expect((await ask("/v1/visibility", { threads: [], bots: [], routines: [5] })).status).toBe(400);
    expect((await ask("/v1/visibility", { threads: [], bots: [], odd: [null] })).status).toBe(400);
    expect((await ask("/v1/visibility", { threads: [], bots: [], odd: [[1]] })).status).toBe(400);
  });

  it("answers the trace questions, and refuses malformed ones", async () => {
    const { ask } = await subject();
    const traces = { rid: "rid-traces" };
    expect(await ask("/v1/threads-shown", { threads: ["t-1", "x-2"], odd: [{}] }, traces)).toEqual({ status: 200, body: { shown: ["t-1"], oddShown: [false] } });
    expect(await ask("/v1/trace-live", {}, traces)).toEqual({ status: 200, body: { turns: [LIVE], bots: { "t-1": BOT } } });
    expect(await ask("/v1/trace-titles", { roots: [{ threadId: "t-1", turnId: "turn-9", startedAt: 0 }, { threadId: "t-2", startedAt: 0 }] }, traces)).toEqual({ status: 200, body: { titles: ["Compare the pricing pages", ""] } });
    // A root whose thread id is not a string is titled from it as it is, for a reader who may read it.
    const everyone = await subject({ threadsShown: (_auth, ask) => threadsShown(() => true, ask) });
    expect(await everyone.ask("/v1/trace-titles", { roots: [{ threadId: "t-1", turnId: "turn-9", startedAt: 0 }, { threadId: 5, startedAt: 0 }] }, traces)).toEqual({ status: 200, body: { titles: ["Compare the pricing pages", ""] } });
    expect((await ask("/v1/threads-shown", { threads: ["t-1"] }, traces)).status).toBe(400);
    expect((await ask("/v1/trace-titles", { roots: [{ threadId: "t-1" }] }, traces)).status).toBe(400);
    expect((await ask("/v1/trace-titles", { roots: "t-1" }, traces)).status).toBe(400);
  });

  it("refuses a question it cannot tie to a request it forwarded, or that anyone could have sent", async () => {
    const { host, ask, inflight } = await subject();
    const question = { threads: [], bots: [] };
    expect((await post(host.socketPath, "/v1/visibility", JSON.stringify(question))).status).toBe(401);
    expect((await ask("/v1/visibility", question, { withKey: randomBytes(32) })).body).toEqual({ error: "host: bad signature" });
    expect((await ask("/v1/visibility", question, { rid: "not-in-flight" })).body).toEqual({ error: "host: no such request in flight" });
    expect((await ask("/v1/visibility", question, { iat: Date.now() - 60_000 })).body).toEqual({ error: "host: stale" });
    expect((await ask("/v1/visibility", question, { signedPath: "/v1/scrub-held" })).body).toEqual({ error: "host: signed for another path" });
    expect((await ask("/v1/visibility", question, { signedBody: "{}" })).body).toEqual({ error: "host: signed for another body" });
    expect((await ask("/v1/visibility", question, { nonce: "once-and-only-once" })).status).toBe(200);
    expect((await ask("/v1/visibility", question, { nonce: "once-and-only-once" })).body).toEqual({ error: "host: replayed" });
    inflight.delete("rid-1");
    expect((await ask("/v1/visibility", question)).body).toEqual({ error: "host: no such request in flight" });
  });

  it("refuses while no child is ready, and checks what it is asked", async () => {
    const { host, ask } = await subject();
    expect((await ask("/v1/visibility", { threads: "t-1", bots: [] })).status).toBe(400);
    expect((await ask("/v1/other", {})).status).toBe(404);
    expect((await post(host.socketPath, "/v1/visibility", "{}", {}, "PUT")).status).toBe(405);
    const failing = await subject({ visibility: () => { throw new Error("store unavailable"); } });
    expect(await failing.ask("/v1/visibility", { threads: [], bots: [] })).toEqual({ status: 500, body: { error: "host: store unavailable" } });
    const dir = mkdtempSync("/tmp/omb-host-");
    dirs.push(dir);
    const notReady = await startPythonHost({ socketPath: join(dir, "host.sock"), key: () => null, inflight: new Map(), handlers: { visibility: () => { throw new Error("unreachable"); }, scrubHeld: (texts) => texts, usageFacts: () => ({}), threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }), knowledge: () => { throw new Error("unreachable"); } } });
    open.push(notReady);
    expect((await post(notReady.socketPath, "/v1/visibility", "{}", { [HOST_HEADER]: "v1.x.y" })).body).toEqual({ error: "host: the app is not ready" });
  });
});

/** A real Knowledge Base (routes/bot-knowledge.ts over a store in a throwaway folder): "b-edit" can be edited by the
 * owner, "b-chat" only asked, "b-hidden" is left off the overview and hidden from the reader, "b.odd" has an id the store
 * refuses, and "b-gone" does not exist. */
function knowledgeSources(writer: "here" | "app" = "here") {
  const dataDir = mkdtempSync("/tmp/omb-host-kb-");
  dirs.push(dataDir);
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b-edit", { name: "Leave policy v1.txt", text: "Vacation requests need 3 days of notice." });
  knowledge.add("b-edit", { name: "Leave policy v2.txt", text: "Vacation requests need 5 days of notice." });
  knowledge.add("b-hidden", { name: "Secret.txt", text: "Only for the owner of this agent." });
  const prepared: Array<{ url: string; texts: string[] }> = [];
  const bots = [{ id: "b-edit", name: "Edit", section: " Ward " }, { id: "b-chat", name: "Chat" }, { id: "b-hidden", name: "Hidden", hidden: true }, { id: "b.odd", name: "Odd" }];
  const created = createBotKnowledge({
    knowledge: writer === "app" ? createKnowledgeStore(dataDir, { writer }) : knowledge, exists: (id) => bots.some((bot) => bot.id === id), levelOf: (_auth, id) => (id === "b-chat" ? "chat" : "edit"), sharedWorkspace: false,
    bots: () => bots, writer: () => null, embeddingUrl: (id) => (id === "b-chat" ? undefined : "http://127.0.0.1:11434/api/embed"),
    embeddingStatus: async () => "model-not-pulled",
    prepareVectors: async (url, texts) => { prepared.push({ url, texts }); return 0; },
    dataRoomView: (id) => (id === "b-edit" ? { documents: [], syncedAt: 7 } : null),
    protection: {
      decide: () => ({ allowed: false, destination: { kind: "hosted", engine: "Hosted" } }) as never, authorize: () => null,
      enforced: () => true, guard: (_id, generate) => generate,
    },
  });
  return { dataDir, knowledge, sources: created.host, routes: created.routes, prepared };
}

const FILE = "0123456789abcdef".repeat(4);
const OVERVIEW = "/api/knowledge-bases";
const view = (bot: string) => `/api/bots/${bot}/knowledge`;
/** A member of a clinic server: not an admin, so the overview lists nothing for them here. */
const member = { kind: "session", scopes: ["client"], session: { id: "s-1", email: "ada@clinic.test", scopes: ["client"] } } as unknown as RequestAuth;

/** The host socket over a real Knowledge Base. `askFor` asks about a request this server forwarded for `forwarded` (in
 * the knowledge-read group unless another is named), as the app asks while it answers that request. */
async function knowledgeSubject(kb: ReturnType<typeof knowledgeSources>) {
  const made = await subject({
    knowledge: () => kb.sources,
    // The visibility gate's view: b-hidden is hidden from every reader.
    visibility: (_auth, ask) => visibilityFacts({ filtersThreads: false, hides: () => false, bot: (id) => id !== "b-hidden" }, () => true, ask),
  });
  let next = 0;
  const askFor = (forwarded: string, path: string, question: unknown, options: { group?: string; auth?: RequestAuth } = {}) => {
    const rid = `rid-kb-${next++}`;
    made.inflight.set(rid, { auth: options.auth ?? owner, path: forwarded, group: options.group ?? "knowledge-read" });
    return made.ask(path, question, { rid });
  };
  return { ...made, askFor };
}

describe.runIf(posix)("the Knowledge Base questions", () => {
  it("answer the reader's rights, the overview's agents, the readiness and the store as the routes read them", async () => {
    const kb = knowledgeSources();
    const { askFor } = await knowledgeSubject(kb);
    expect(await askFor(view("b-gone"), "/v1/kb-facts", { bot: "b-gone", dataRoom: true })).toEqual({ status: 200, body: { exists: false } });
    expect(await askFor(view("b-edit"), "/v1/kb-facts", { bot: "b-edit", dataRoom: true })).toEqual({ status: 200, body: { exists: true, canEdit: true, canAsk: true, canSwitch: true, dataRoom: { documents: [], syncedAt: 7 } } });
    expect((await askFor(`${view("b-edit")}/${FILE}`, "/v1/kb-facts", { bot: "b-edit" })).body).toEqual({ exists: true, canEdit: true, canAsk: true, canSwitch: true });
    expect(await askFor(OVERVIEW, "/v1/kb-bots", {})).toEqual({ status: 200, body: { bots: [
      { botId: "b-edit", name: "Edit", section: "Ward", canEdit: true, canSwitch: true }, { botId: "b-chat", name: "Chat", section: "", canEdit: false, canSwitch: true },
      { botId: "b.odd", name: "Odd", section: "", canEdit: true, canSwitch: true },
    ] } });
    expect(await askFor(view("b-edit"), "/v1/kb-readiness", { bot: "b-edit" })).toEqual({ status: 200, body: {
      model: { destination: "hosted", engine: "Hosted", allowed: false, enforced: true },
      readiness: { answers: { ready: false, reason: "model-not-allowed" }, meaning: { ready: false, model: "qwen3-embedding:0.6b", reason: "model-not-pulled" } },
    } });
    const store = await askFor(view("b-edit"), "/v1/kb-store", { bot: "b-edit", want: ["list", "damaged", "enabled"] });
    expect(store).toEqual({ status: 200, body: { documents: kb.knowledge.list("b-edit"), damaged: null, enabled: true } });
    // The overview reads the store of each agent it lists.
    expect((await askFor(OVERVIEW, "/v1/kb-store", { bot: "b-chat", want: ["enabled"] })).body).toEqual({ enabled: true });
    expect(await askFor(view("b-edit"), "/v1/kb-prepare-vectors", { bot: "b-edit" })).toEqual({ status: 200, body: {} });
    expect(kb.prepared).toEqual([{ url: "http://127.0.0.1:11434/api/embed", texts: ["Vacation requests need 3 days of notice.", "Vacation requests need 5 days of notice."] }]);
  });

  it("answer only for a Knowledge Base read, and only about the agent it reads", async () => {
    const kb = knowledgeSources();
    const { askFor } = await knowledgeSubject(kb);
    const questions: Array<[string, Record<string, unknown>]> = [
      ["/v1/kb-bots", {}], ["/v1/kb-facts", { bot: "b-hidden", dataRoom: true }], ["/v1/kb-store", { bot: "b-hidden", want: ["list"] }],
      ["/v1/kb-readiness", { bot: "b-hidden" }], ["/v1/kb-prepare-vectors", { bot: "b-hidden" }],
    ];
    // Another group's request in flight (a records, usage or trace report) asks nothing of any Knowledge Base.
    for (const group of ["records", "usage", "traces"]) {
      for (const [path, question] of questions) {
        expect(await askFor(view("b-hidden"), path, question, { group })).toEqual({ status: 403, body: { error: "host: not a Knowledge Base read" } });
      }
    }
    // One agent's view asks nothing of another agent, and not for the overview's agents.
    for (const [path, question] of questions.slice(1)) {
      expect(await askFor(view("b-edit"), path, question)).toEqual({ status: 403, body: { error: path === "/v1/kb-store" ? "host: not an agent this request reads" : "host: not the agent this request reads" } });
    }
    expect(await askFor(view("b-edit"), "/v1/kb-bots", {})).toEqual({ status: 403, body: { error: "host: the overview is not this request's" } });
    // The overview reads only the agents it lists for its reader: never a hidden agent, and nothing for a member it lists
    // nothing for; and it asks no agent's rights, readiness or vectors.
    expect((await askFor(OVERVIEW, "/v1/kb-store", { bot: "b-hidden", want: ["list"] })).status).toBe(403);
    expect((await askFor(OVERVIEW, "/v1/kb-bots", {}, { auth: member })).body).toEqual({ bots: [] });
    expect((await askFor(OVERVIEW, "/v1/kb-store", { bot: "b-edit", want: ["list"] }, { auth: member })).status).toBe(403);
    for (const path of ["/v1/kb-facts", "/v1/kb-readiness", "/v1/kb-prepare-vectors"]) {
      expect((await askFor(OVERVIEW, path, { bot: "b-edit", dataRoom: true })).status).toBe(403);
    }
    // A file's text asks the rights and the store, never the readiness or the vectors.
    expect((await askFor(`${view("b-edit")}/${FILE}`, "/v1/kb-store", { bot: "b-edit", want: ["list"] })).status).toBe(200);
    for (const path of ["/v1/kb-readiness", "/v1/kb-prepare-vectors"]) {
      expect(await askFor(`${view("b-edit")}/${FILE}`, path, { bot: "b-edit" })).toEqual({ status: 403, body: { error: "host: only the view asks this" } });
    }
    // An agent the reader cannot see does not exist for them, as the visibility gate answers it, even on its own path.
    expect(await askFor(view("b-hidden"), "/v1/kb-facts", { bot: "b-hidden", dataRoom: true })).toEqual({ status: 200, body: { exists: false } });
    expect(kb.prepared).toEqual([]);
  });

  it("set a damaged file aside as the routes do, and answer a newer or unreadable store as they refuse it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kb = knowledgeSources();
    const { askFor } = await knowledgeSubject(kb);
    const ask = (path: string, question: unknown) => askFor(view("b-chat"), path, question);
    const folder = join(kb.dataDir, "knowledge-base");
    writeFileSync(join(folder, "b-chat.json"), "{ torn");
    const read = await ask("/v1/kb-store", { bot: "b-chat", want: ["list", "damaged", "enabled"] });
    expect(read.body).toMatchObject({ documents: [], damaged: { copies: 1 }, enabled: true });
    expect(readdirSync(folder).filter((name) => name.startsWith("b-chat.damaged-"))).toHaveLength(1);
    writeFileSync(join(folder, "b-chat.json"), JSON.stringify({ version: 3, documents: [] }));
    expect((await ask("/v1/kb-store", { bot: "b-chat", want: ["list"] })).body).toEqual({ refused: "newer" });
    rmSync(join(folder, "b-chat.json"));
    mkdirSync(join(folder, "b-chat.json"));
    expect((await ask("/v1/kb-store", { bot: "b-chat", want: ["list"] })).body).toEqual({ refused: "unavailable" });
    expect(warn).toHaveBeenCalledWith("knowledge: store unavailable", "EISDIR");
    expect((await ask("/v1/kb-store", { bot: "b-chat", want: ["list", "pdfs"] })).status).toBe(400);
    expect((await ask("/v1/kb-store", { bot: "b-chat" })).status).toBe(400);
    expect((await ask("/v1/kb-facts", { bot: 5 })).status).toBe(400);
    expect((await ask("/v1/kb-readiness", { bot: "" })).status).toBe(400);
  });

  it("answer what the route itself throws with its message, as the server's error handler answers the route", async () => {
    const kb = knowledgeSources();
    const { askFor } = await knowledgeSubject(kb);
    /** What the TypeScript route throws for the same request (index.ts answers it 500 with its message). */
    const routeThrows = async (path: string) => {
      const res = { setHeader: () => {} };
      try {
        await kb.routes({ req: {}, res, url: new URL(`http://x${path}`), path, method: "GET", auth: owner, json: () => {}, readBody: async () => ({}) } as never);
      } catch (error) {
        return (error as Error).message;
      }
      return null;
    };
    // An overview agent whose id the store refuses.
    const odd = await askFor(OVERVIEW, "/v1/kb-store", { bot: "b.odd", want: ["list", "enabled"] });
    expect(await routeThrows(OVERVIEW)).toBe("Invalid bot id");
    expect(odd).toEqual({ status: 500, body: { error: "host: Invalid bot id", thrown: { message: "Invalid bot id" } } });
    // A damaged copy that is a link to nowhere: the view's read of the damaged copies throws.
    symlinkSync(join(kb.dataDir, "nowhere"), join(kb.dataDir, "knowledge-base", "b-edit.damaged-000000000000001-00000000.json"));
    const message = await routeThrows(view("b-edit"));
    expect(message).toMatch(/^ENOENT: no such file or directory, stat '.*b-edit\.damaged-000000000000001-00000000\.json'$/);
    expect(await askFor(view("b-edit"), "/v1/kb-store", { bot: "b-edit", want: ["list", "damaged", "enabled"] })).toEqual({ status: 500, body: { error: `host: ${message}`, thrown: { message } } });
    // A step that threw with a status of its own keeps it, as the error handler would.
    const throwing = await subject({ knowledge: () => { throw Object.assign(new Error("too much"), { status: 413 }); } });
    throwing.inflight.set("rid-overview", { auth: owner, path: OVERVIEW, group: "knowledge-read" });
    expect(await throwing.ask("/v1/kb-bots", {}, { rid: "rid-overview" })).toEqual({ status: 500, body: { error: "host: too much", thrown: { message: "too much", status: 413 } } });
    // Any other question's failure says only that the host failed.
    const failing = await subject({ visibility: () => { throw new Error("store unavailable"); } });
    expect(await failing.ask("/v1/visibility", { threads: [], bots: [] })).toEqual({ status: 500, body: { error: "host: store unavailable" } });
  });

  it("ask the readiness and start the vectors only for someone who may ask a Knowledge Base that is on, as the view does", async () => {
    const kb = knowledgeSources();
    const { askFor } = await knowledgeSubject(kb);
    const refused = { status: 403, body: { error: "host: only for someone who may ask this Knowledge Base, while it is on" } };
    for (const path of ["/v1/kb-readiness", "/v1/kb-prepare-vectors"]) {
      // A member who may not ask it (the view shows them no readiness), and an agent hidden from the reader.
      expect(await askFor(view("b-edit"), path, { bot: "b-edit" }, { auth: member }), path).toEqual(refused);
      expect(await askFor(view("b-hidden"), path, { bot: "b-hidden" }), path).toEqual(refused);
    }
    kb.knowledge.setEnabled("b-edit", false);
    for (const path of ["/v1/kb-readiness", "/v1/kb-prepare-vectors"]) expect(await askFor(view("b-edit"), path, { bot: "b-edit" }), path).toEqual(refused);
    expect(kb.prepared).toEqual([]);
    kb.knowledge.setEnabled("b-edit", true);
    expect((await askFor(view("b-edit"), "/v1/kb-readiness", { bot: "b-edit" })).status).toBe(200);
  });

  it("answer them for a damaged index the held writer left in place, as the TypeScript view reads it: on", async () => {
    const torn = (dataDir: string) => writeFileSync(join(dataDir, "knowledge-base", "b-edit.json"), "{ torn");
    // TypeScript mode's view of it: set aside, an empty Knowledge Base that is on, with its model and readiness.
    const here = knowledgeSources();
    torn(here.dataDir);
    let shown: { status: number; body: Record<string, unknown> } | undefined;
    await here.routes({ req: {}, res: {}, url: new URL(`http://x${view("b-edit")}`), path: view("b-edit"), method: "GET", auth: owner, json: (_res: unknown, status: number, body: Record<string, unknown>) => { shown = { status, body }; }, readBody: async () => ({}) } as never);
    expect(shown).toMatchObject({ status: 200, body: { enabled: true, documents: [] } });

    const kb = knowledgeSources("app");
    torn(kb.dataDir);
    const { askFor } = await knowledgeSubject(kb);
    expect(await askFor(view("b-edit"), "/v1/kb-readiness", { bot: "b-edit" })).toEqual({ status: 200, body: { model: shown!.body.model, readiness: shown!.body.readiness } });
    expect((await askFor(view("b-edit"), "/v1/kb-prepare-vectors", { bot: "b-edit" })).status).toBe(200);
    // Still only for someone who may ask, and the file is left as it is.
    expect((await askFor(view("b-edit"), "/v1/kb-readiness", { bot: "b-edit" }, { auth: member })).status).toBe(403);
    expect(readFileSync(join(kb.dataDir, "knowledge-base", "b-edit.json"), "utf8")).toBe("{ torn");
  });
});

describe.runIf(posix)("the host socket, against an app that asks what its route never asks (security review)", () => {
  const general: Array<[string, unknown]> = [
    ["/v1/visibility", { threads: [], bots: [] }], ["/v1/scrub-held", { texts: ["plain"] }], ["/v1/usage-facts", { want: ["prices"] }],
    ["/v1/threads-shown", { threads: [], odd: [] }], ["/v1/trace-live", {}], ["/v1/trace-titles", { roots: [{ threadId: "t-1", startedAt: 0 }] }],
  ];

  it("answers a general question only for a request of a group whose Python routes ask it", async () => {
    const { ask, inflight } = await subject();
    const allowed: Record<string, string[]> = {
      records: ["/v1/visibility", "/v1/scrub-held"], usage: ["/v1/visibility", "/v1/usage-facts"],
      traces: ["/v1/threads-shown", "/v1/trace-live", "/v1/trace-titles"],
      announcements: [], "python-health": [], "knowledge-read": [], "knowledge-ask": [], "no-such-group": [],
    };
    for (const [group, questions] of Object.entries(allowed)) {
      const rid = `rid-${group}-x`;
      inflight.set(rid, { auth: owner, path: "/api/somewhere", group });
      for (const [path, question] of general) {
        const answer = await ask(path, question, { rid });
        if (questions.includes(path)) expect(answer.status, `${group} ${path}`).toBe(200);
        else expect(answer, `${group} ${path}`).toEqual({ status: 403, body: { error: "host: not a question this request's route asks" } });
      }
    }
  });

  it("gives no title of a conversation the reader may not read (a guest's request and the owner's thread)", async () => {
    const { ask, inflight } = await subject();
    // The guest's request of the trace group: threads-shown (canSee) shows them t-* threads only.
    inflight.set("rid-guest", { auth: member, path: "/api/usage/traces", group: "traces" });
    const refused = { status: 403, body: { error: "host: a title of a conversation the reader may not read" } };
    expect(await ask("/v1/trace-titles", { roots: [{ threadId: "owner-private-thread", startedAt: 1e300 }] }, { rid: "rid-guest" })).toEqual(refused);
    expect(await ask("/v1/trace-titles", { roots: [{ threadId: "t-1", startedAt: 0 }, { threadId: "owner-private-thread", startedAt: 0 }] }, { rid: "rid-guest" })).toEqual(refused);
    expect(await ask("/v1/trace-titles", { roots: [{ threadId: 5, startedAt: 0 }] }, { rid: "rid-guest" })).toEqual(refused);
    expect(await ask("/v1/trace-titles", { roots: [{ startedAt: 0 }] }, { rid: "rid-guest" })).toEqual(refused);
    // And the guest's announcements request asks no title at all.
    inflight.set("rid-guest-cards", { auth: member, path: "/api/announcements", group: "announcements" });
    expect((await ask("/v1/trace-titles", { roots: [{ threadId: "t-1", startedAt: 0 }] }, { rid: "rid-guest-cards" })).status).toBe(403);
  });

  it("scrubs no more than the decision log holds, twice per request at most, so the scrub tests no guesses", async () => {
    const dataDir = mkdtempSync("/tmp/omb-host-log-");
    dirs.push(dataDir);
    appendDecision(dataDir, { threadId: "t-1", botId: "b-1", botName: "Ada", tool: "Bash", summary: "Run the nightly export with hunter2", decision: "user-approved", source: "user" });
    await flushDecisionLog(dataDir);
    const logged = decisionLogBytes(dataDir);
    expect(logged).toBeGreaterThan(100);
    mkdirSync(join(dataDir, "decisions"), { recursive: true });
    writeFileSync(join(dataDir, "decisions.ndjson"), "x".repeat(1_000));
    writeFileSync(join(dataDir, "decisions.ndjson.1"), "x".repeat(500));
    writeFileSync(join(dataDir, "decisions", "notes.txt"), "x".repeat(9_999));
    // The month files and the two legacy files count; nothing else in the folder does.
    expect(decisionLogBytes(dataDir)).toBe(logged + 1_500);
    expect(decisionLogBytes(join(dataDir, "nowhere"))).toBe(0);

    const { ask, inflight } = await subject({}, () => decisionLogBytes(dataDir));
    // What a report asks: the rows' own texts, answered.
    expect(await ask("/v1/scrub-held", { texts: ["Run the nightly export with hunter2", "Bash"] })).toEqual({ status: 200, body: { texts: ["Run the nightly export with ••••••", "Bash"] } });
    // Every six-digit code in one question (the review's 7 MB oracle for a held one-time code) is far past it.
    const codes = Array.from({ length: 1_000_000 }, (_, n) => String(n).padStart(6, "0")).join(" ");
    inflight.set("rid-codes", { auth: owner, path: "/api/decisions.csv", group: "records" });
    expect(await ask("/v1/scrub-held", { texts: [codes] }, { rid: "rid-codes" })).toEqual({ status: 413, body: { error: "host: more text to scrub than this server's decision log holds" } });
    // So is a list of guesses as long as it, and the budget is the whole request's, however it is split.
    inflight.set("rid-split", { auth: owner, path: "/api/admin-activity", group: "records" });
    const half = "g".repeat((decisionLogBytes(dataDir) + SCRUB_SLACK) / 2 + 10);
    expect((await ask("/v1/scrub-held", { texts: [half] }, { rid: "rid-split" })).status).toBe(200);
    expect((await ask("/v1/scrub-held", { texts: [half] }, { rid: "rid-split" })).status).toBe(413);
    // At most SCRUB_QUESTIONS_MAX questions a request, however small.
    inflight.set("rid-many", { auth: owner, path: "/api/admin-activity", group: "records" });
    for (let n = 0; n < SCRUB_QUESTIONS_MAX; n++) expect((await ask("/v1/scrub-held", { texts: ["hunter2"] }, { rid: "rid-many" })).status).toBe(200);
    expect(await ask("/v1/scrub-held", { texts: ["hunter2"] }, { rid: "rid-many" })).toEqual({ status: 403, body: { error: "host: this request asked to scrub enough already" } });
    // A host given no budget scrubs nothing.
    const unbudgeted = await subject({}, null);
    expect((await unbudgeted.ask("/v1/scrub-held", { texts: ["hunter2"] })).status).toBe(413);
  });

  it("scrubs beyond the decision log no more than a report's own few words: a thousand guessed codes are refused with no log", async () => {
    const empty = mkdtempSync("/tmp/omb-host-log-");
    dirs.push(empty);
    const { ask, inflight } = await subject({}, () => decisionLogBytes(empty));
    expect(decisionLogBytes(empty)).toBe(0);
    // What a report puts in a row it narrows (records/views.py PRIVATE_BOT), which the log need not hold.
    expect((await ask("/v1/scrub-held", { texts: ["private", "Private bot"] })).status).toBe(200);
    inflight.set("rid-guesses", { auth: owner, path: "/api/decisions.csv", group: "records" });
    const codes = Array.from({ length: 1_000 }, (_, n) => String(n).padStart(6, "0"));
    expect(await ask("/v1/scrub-held", { texts: codes }, { rid: "rid-guesses" })).toEqual({ status: 413, body: { error: "host: more text to scrub than this server's decision log holds" } });
  });

  it("refuses a question whose request ended while its body was read", async () => {
    const { host, key, inflight } = await subject();
    const body = Buffer.from(JSON.stringify({ threads: ["t-1"], bots: [] }));
    const header = signHostRequest(key, { rid: "rid-1", nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path: "/v1/visibility", body });
    const answered = await new Promise<string>((resolve, reject) => {
      let text = "";
      const socket = createConnection(host.socketPath, () => {
        socket.write(`POST /v1/visibility HTTP/1.1\r\nhost: host\r\n${HOST_HEADER}: ${header}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n`);
        socket.write(body.subarray(0, 5));
      });
      // The header verified (the request is marked asked), and then the request ends before the rest of the body comes.
      const waiting = setInterval(() => {
        if (!inflight.get("rid-1")?.asked) return;
        clearInterval(waiting);
        inflight.delete("rid-1");
        socket.write(body.subarray(5));
      }, 5);
      socket.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); if (text.includes("}")) { socket.destroy(); resolve(text); } });
      socket.on("error", reject);
      setTimeout(() => { clearInterval(waiting); socket.destroy(); reject(new Error("no answer")); }, 3_000).unref();
    });
    expect(answered.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
    expect(answered).toContain('{"error":"host: no such request in flight"}');
  });

  it("refuses a question whose header does not verify without reading its body", async () => {
    const { host } = await subject();
    // Says 40 MB are coming, sends 64 KiB, and waits: the answer must not wait for the rest.
    const answered = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(host.socketPath, () => {
        socket.write(`POST /v1/scrub-held HTTP/1.1\r\nhost: host\r\n${HOST_HEADER}: v1.e30.AAAA\r\ncontent-type: application/json\r\ncontent-length: ${40 * 1024 * 1024}\r\n\r\n`);
        socket.write(Buffer.alloc(64 * 1024, 0x20));
      });
      let text = "";
      socket.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); if (text.includes("}")) { socket.destroy(); resolve(text); } });
      socket.on("error", () => { /* the server may close before all of it is written */ });
      setTimeout(() => { socket.destroy(); reject(new Error("no answer before the body was sent")); }, 3_000).unref();
    });
    expect(answered.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
    expect(answered).toContain('{"error":"host: bad signature"}');
  });

  it("takes at most HOST_CONNECTIONS_MAX connections at once", async () => {
    const { host, ask } = await subject();
    const held: Socket[] = [];
    for (let n = 0; n < HOST_CONNECTIONS_MAX; n++) {
      held.push(await new Promise<Socket>((resolve, reject) => { const socket = createConnection(host.socketPath, () => resolve(socket)); socket.on("error", reject); }));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(ask("/v1/visibility", { threads: [], bots: [] })).rejects.toThrow();
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await ask("/v1/visibility", { threads: [], bots: [] })).status).toBe(200);
  });
});
