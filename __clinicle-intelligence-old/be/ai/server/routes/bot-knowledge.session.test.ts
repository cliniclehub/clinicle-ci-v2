// Ask's session (Slice 4b2a of the Python migration): TypeScript mode's route and an agent's conversations answer on
// the one beginAnswer sets up, its prelude runs before the body is read, and its time limit is ASK_TIMEOUT_MS except
// in a sealed test run. The Python app's questions on the same session are in python-app/host-ask.test.ts.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import type { Decision } from "../data-protection/guard.ts";
import { createKnowledgeStore, unshadowedChunk, type KnowledgeStore } from "../knowledge-base/store.ts";
import { idFor } from "../knowledge-base/embeddings.ts";
import { setDefaultVectorStore } from "../knowledge-base/vector-store.ts";
import { createMemoryVectorStore } from "../knowledge-base/vector-store.testing.ts";
import { HeldSecrets } from "../vault-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SideJobText } from "../side-jobs.ts";
import { ASK_TIMEOUT_MS, createBotKnowledge, knowledgeAskTimeoutMs } from "./bot-knowledge.ts";
import type { RouteContext } from "./table.ts";

const QUOTE = "Vacation requests need 5 days of notice.";
const QUESTION = "How many days of notice do vacation requests need?";
const OWNER = { kind: "loopback", trust: "owner" } as unknown as RequestAuth;
const NO_STORE = "private, no-store";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-session-")); });
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

type Options = Parameters<NonNullable<SideJobText["generateText"]>>[1];
type Deps = Parameters<typeof createBotKnowledge>[0];

/** The model's replies by the prompt's first words: the quote, then its verification. */
const replyTo = (prompt: string) => JSON.stringify(prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote: QUOTE }] } : { supported: [true] });

function storeWithLeave(): KnowledgeStore {
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b1", { name: "Leave.txt", text: QUOTE });
  return knowledge;
}

/** A request's response as the routes see it: its headers and the one JSON answer. */
function response() {
  const headers = new Map<string, string>();
  const res = Object.assign(new EventEmitter(), { setHeader: (name: string, value: string) => { headers.set(name, value); } });
  return { res, headers };
}

function subject(overrides: Partial<Deps> = {}, knowledge: KnowledgeStore = storeWithLeave()) {
  const calls: Array<{ prompt: string; options: Options }> = [];
  const writer: SideJobText = { via: "engine", generateText: async (prompt, options) => { calls.push({ prompt, options }); return replyTo(prompt); } };
  const created = createBotKnowledge({ knowledge, exists: (id) => id === "b1", levelOf: () => "edit", sharedWorkspace: true, writer: () => writer, ...overrides });
  /** A route context; `body` is what readBody gives, or a function that is the read itself. */
  const context = (method: string, path: string, body: unknown, res = response().res) => {
    let reply: { status: number; body: unknown } | undefined;
    const url = new URL(`http://x${path}`);
    const readBody = vi.fn(typeof body === "function" ? body as () => Promise<unknown> : async () => body);
    const ctx = {
      req: {} as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method, auth: OWNER,
      json: ((_res: unknown, status: number, payload: unknown) => { reply = { status, body: payload }; }) as RouteContext["json"],
      readBody: readBody as unknown as RouteContext["readBody"],
    };
    return { ctx, readBody, reply: () => reply };
  };
  const ask = async (body: unknown, res = response().res, bot = "b1") => {
    const made = context("POST", `/api/bots/${bot}/knowledge/ask`, body, res);
    await created.routes(made.ctx);
    return { reply: made.reply(), readBody: made.readBody };
  };
  return { knowledge, created, calls, ask, context };
}

describe("Ask's session, which the route and an agent's conversations answer on", () => {
  it("makes every model call the same way for both: the deadline's signal, Ask's time limit, JSON, a reply budget per question part", async () => {
    const { created, calls, ask } = subject({ askTimeoutMs: 7_000 });
    expect((await ask({ question: `  ${QUESTION}  ` })).reply).toMatchObject({ status: 200, body: { status: "answered" } });
    const viaRoute = calls.splice(0);
    const viaChat = await created.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal });
    expect(viaChat).toMatchObject({ ok: true, answer: { status: "answered" } });
    expect(calls.map(({ prompt }) => prompt), "the trimmed question gives the same prompts").toEqual(viaRoute.map(({ prompt }) => prompt));
    for (const { options } of [...viaRoute, ...calls]) {
      expect(options).toEqual({ signal: expect.any(AbortSignal), timeoutMs: 7_000, responseFormat: "json_object", maxOutputTokens: 700 });
      expect(options?.signal?.aborted).toBe(false);
    }
    // A question in two parts gets two reply budgets (the batched answer needs one part a question, so it is unreadable here).
    calls.length = 0;
    expect((await ask({ question: `${QUESTION} Who approves vacation requests?` })).reply?.status).toBe(502);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ options }) => options?.maxOutputTokens === 1_400)).toBe(true);
    // Without a limit given, Ask's own.
    const plain = subject();
    await plain.ask({ question: QUESTION });
    expect(plain.calls[0]?.options?.timeoutMs).toBe(ASK_TIMEOUT_MS);
  });

  it("answers 504 at the time limit for both, and lets the agent go once the call stopped", async () => {
    const hanging: SideJobText = { via: "engine", generateText: (_prompt, options) => new Promise<string>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    }) };
    const { created, ask } = subject({ askTimeoutMs: 60, writer: () => hanging });
    const started = Date.now();
    expect((await ask({ question: QUESTION })).reply).toEqual({ status: 504, body: { error: "The model took too long to check the sources. Try one question or select fewer files." } });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await created.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal }))
      .toEqual({ ok: false, status: 504, body: { error: "The model took too long to check the sources. Try one question or select fewer files." } });
  });

  it("holds one lock for both: a conversation's question keeps Ask waiting, and Ask's keeps the conversation's", async () => {
    /** A model whose every reply waits until `open` is called; `calls` counts the calls that reached it. */
    const gated = () => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      const model = { calls: 0, open: () => open(), writer: undefined as unknown as SideJobText };
      model.writer = { via: "engine", generateText: async (prompt) => { model.calls += 1; await gate; return replyTo(prompt); } };
      return model;
    };
    let model = gated();
    const { created, ask } = subject({ writer: () => model.writer });
    const conversation = () => created.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal });
    const busy = { error: "This Knowledge Base is answering a question. Try again when it finishes." };
    const chatting = conversation();
    await vi.waitFor(() => expect(model.calls).toBe(1));
    expect((await ask({ question: QUESTION })).reply).toEqual({ status: 409, body: busy });
    model.open();
    expect(await chatting).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    model = gated();
    const asking = ask({ question: QUESTION });
    await vi.waitFor(() => expect(model.calls).toBe(1));
    expect(await conversation()).toEqual({ ok: false, status: 409, body: busy });
    model.open();
    expect((await asking).reply?.status).toBe(200);
  });
});

describe("Ask's ranking pool", () => {
  it("adds every passage that already has a vector, in Ask and in a conversation (BLOCKERS row 3)", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const rules = Array.from({ length: 150 }, (_, index) => `Ward ${index} rule: ${`the night team of ward ${index} records each handover in the ward book `.repeat(11)}.`);
    const text = [QUOTE, ...rules].join("\n\n");
    knowledge.add("b1", { name: "Wards.txt", text });
    const passages = unshadowedChunk("Wards.txt", text).length;
    expect(passages, "more than the 96 a ranking takes without them").toBeGreaterThan(96);
    const memory = createMemoryVectorStore();
    const ranked: number[] = [];
    setDefaultVectorStore({
      ...memory,
      // Every passage has a vector already.
      has: async (_collection, ids) => ids.map(() => true),
      similarities: (collection, queries, ids) => { ranked.push(ids.length); return memory.similarities(collection, queries, ids); },
    });
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => Response.json({ embeddings: (JSON.parse(String(init.body)) as { input: string[] }).input.map(() => [1, 0]) }));
    try {
      const { created, ask } = subject({ embeddingUrl: () => "http://127.0.0.1:11461/api/embed" }, knowledge);
      await ask({ question: QUESTION });
      await created.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal });
      expect(ranked).toEqual([passages, passages]);
    } finally {
      vi.unstubAllGlobals();
      setDefaultVectorStore(undefined);
    }
  });
});

describe("the vectors of a removed file", () => {
  it("are deleted at the next sweep, however it was removed, those another file still has kept (BLOCKERS row 1)", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    knowledge.add("b1", { name: "Leave.txt", text: QUOTE });
    knowledge.add("b1", { name: "Hours.txt", text: "The clinic opens at eight." });
    const memory = createMemoryVectorStore();
    setDefaultVectorStore(memory);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => Response.json({ embeddings: (JSON.parse(String(init.body)) as { input: string[] }).input.map(() => [1, 0]) }));
    const stored = () => [...memory.collections.values()].flatMap((rows) => [...rows.values()].map(({ text }) => text)).sort();
    try {
      const deps = { embeddingUrl: () => "http://127.0.0.1:11462/api/embed", vectorLedger: join(dataDir, "knowledge-vectors.json") };
      const { created } = subject(deps, knowledge);
      created.host.prepareVectors("b1");
      await vi.waitFor(() => expect(stored()).toEqual(["The clinic opens at eight.", QUOTE]));
      await created.sweepVectors();
      expect(stored()).toHaveLength(2);
      knowledge.remove("b1", knowledge.list("b1")[0]!.id);
      // A server started since reads the list the earlier one wrote.
      await subject(deps, knowledge).created.sweepVectors();
      expect(stored()).toEqual(["The clinic opens at eight."]);
      knowledge.deleteForBot("b1");
      await created.sweepVectors();
      await subject(deps, knowledge).created.sweepVectors();
      expect(stored()).toEqual([]);
      expect(JSON.parse(readFileSync(deps.vectorLedger, "utf8"))).toEqual({ files: {}, agents: {} });
    } finally {
      vi.unstubAllGlobals();
      setDefaultVectorStore(undefined);
    }
  });
});

it("prepares a synced room only for an eligible local model and stops on source revocation", () => {
  const file = { id: "d".repeat(64), name: "Rules.pdf", passages: [QUOTE], origin: "drive" as const, link: "https://example.test/room" };
  let room = [file];
  let decision: Decision = { allowed: true, destination: { kind: "hosted", engine: "claude" } };
  const prepareVectors = vi.fn<NonNullable<Deps["prepareVectors"]>>().mockResolvedValue(0);
  const { created } = subject({
    embeddingUrl: () => "http://127.0.0.1:11434/api/embed",
    dataRoomDocuments: () => room,
    prepareVectors,
    protection: { decide: () => decision, authorize: () => decision, enforced: () => true, guard: (_botId, generate) => generate },
  });
  created.prepareDataRoomVectors("b1");
  expect(prepareVectors).not.toHaveBeenCalled();
  decision = { allowed: true, destination: { kind: "local", engine: "llama" } };
  created.prepareDataRoomVectors("b1");
  expect(prepareVectors).toHaveBeenCalledTimes(1);
  const heldCut = prepareVectors.mock.calls[0]?.[2]?.heldCut;
  expect(heldCut?.()).toEqual(new Set());
  room = [];
  expect(() => heldCut?.()).toThrow();
});

describe("the vectors of a Data Room file read again under the same id", () => {
  const before = "Ward A rule: dose 5 mg.";
  it.each([
    ["of the same length", "Ward A rule: dose 7 mg."],
    ["of another length", "Ward B rule: the night team records each handover."],
  ])("are kept for its text now and deleted for its old text and once it is gone: new text %s", async (_, after) => {
    const memory = createMemoryVectorStore();
    setDefaultVectorStore(memory);
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => Response.json({ embeddings: (JSON.parse(String(init.body)) as { input: string[] }).input.map(() => [1, 0]) }));
    const stored = () => [...memory.collections.values()].flatMap((rows) => [...rows.values()].map(({ text }) => text)).sort();
    const file = { id: "d".repeat(64), name: "Rules.txt", passages: [before], origin: "drive" as const, link: "https://x" };
    let room = [file];
    try {
      const { created } = subject({ embeddingUrl: () => "http://127.0.0.1:11463/api/embed", vectorLedger: join(dataDir, "knowledge-vectors.json"), dataRoomDocuments: () => room }, createKnowledgeStore(dataDir));
      created.host.prepareVectors("b1");
      await vi.waitFor(() => expect(stored()).toEqual([before]));
      await created.sweepVectors();
      expect(stored()).toEqual([before]);
      // Read again by a sync: other text, the same id.
      room = [{ ...file, passages: [after] }];
      created.host.prepareVectors("b1");
      await vi.waitFor(() => expect(stored()).toContain(after));
      await created.sweepVectors();
      expect(stored()).toEqual([after]);
      room = [];
      await created.sweepVectors();
      expect(stored()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      setDefaultVectorStore(undefined);
    }
  });
});

describe("the vectors of files already stored", () => {
  it("are deleted once their file is removed, though nothing noted them: no local model, switched off", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    knowledge.add("b1", { name: "Leave.txt", text: QUOTE });
    knowledge.setEnabled("b1", false);
    const memory = createMemoryVectorStore();
    setDefaultVectorStore(memory);
    // Stored by the server before the list was kept.
    await memory.put("knowledge_old", [{ id: idFor(QUOTE), vector: Float32Array.of(1, 0), text: QUOTE }]);
    const stored = () => [...memory.collections.values()].flatMap((rows) => [...rows.values()].map(({ text }) => text));
    try {
      const { created } = subject({ vectorLedger: join(dataDir, "knowledge-vectors.json"), bots: () => [{ id: "b1", name: "Ward" }] }, knowledge);
      knowledge.remove("b1", knowledge.list("b1")[0]!.id);
      await created.sweepVectors();
      expect(stored()).toEqual([]);
    } finally {
      setDefaultVectorStore(undefined);
    }
  });
});

describe("Ask's session and a value held mid-answer that the chunker cut across passages", () => {
  it("sends no call after it is held, for the route and a conversation alike (BLOCKERS M-1)", async () => {
    const phrase = "correct horse battery staple";
    const clause = (count: number) => Array.from({ length: count }, (_, index) => `ward round ${index} starts after handover`).join(", ");
    // One sentence longer than a passage, cut at a space: padded until the cut falls inside the phrase.
    const text = (pad: number) => `${QUOTE}\n\nThe ${"so ".repeat(pad)}${clause(26)} and the admin passphrase is ${phrase} and it rotates monthly with ${clause(40)}.`;
    const words = Array.from({ length: 40 }, (_, index) => index).find((pad) => {
      const passages = unshadowedChunk("Leave.txt", text(pad));
      return !passages.some((passage) => passage.includes(phrase)) && passages.some((passage) => passage.includes("battery staple"));
    })!;
    expect(words).toBeDefined();
    const values: string[] = [];
    const stored = { version: 0, secretValues: () => values };
    const held = new HeldSecrets(stored);
    const remove = addHeldSecretScrubber((value) => held.scrub(value), () => held.state());
    try {
      const knowledge = createKnowledgeStore(dataDir);
      knowledge.add("b1", { name: "Leave.txt", text: text(words) });
      const prompts: string[] = [];
      const writer: SideJobText = { via: "engine", generateText: async (prompt) => {
        prompts.push(prompt);
        values.push(phrase);
        stored.version++;
        return replyTo(prompt);
      } };
      const { created, ask } = subject({ writer: () => writer }, knowledge);
      expect((await ask({ question: QUESTION })).reply?.status).not.toBe(200);
      expect(prompts).toHaveLength(1);
      // Asked again, the files are prepared with the value held: the passages it runs into are left out, and it answers.
      prompts.length = 0;
      expect(await created.chat.ask("b1", QUESTION, { allowed: () => true, refused: { error: "No." }, signal: new AbortController().signal })).toMatchObject({ ok: true });
      expect(prompts.join("\n")).not.toContain("battery staple");
      expect(prompts.join("\n")).not.toContain("correct horse");
    } finally {
      remove();
    }
  });
});

describe("Ask's prelude: the steps before its body is read", () => {
  /** A body that never parses: read, it fails as index.ts's readBody fails it. */
  const invalidJson = async () => { throw Object.assign(new Error("invalid JSON body"), { status: 400 }); };

  it("refuses a caller who may not ask whatever they sent, before reading it: the agent, the right to ask, the switch, the store", async () => {
    const guest = subject({ levelOf: () => "none" });
    for (const [made, bot, expected] of [
      [guest, "b-gone", { status: 404, body: { error: "No such agent." } }],
      [guest, "b1", { status: 403, body: { error: "You cannot ask this agent’s Knowledge Base." } }],
    ] as const) {
      const { res, headers } = response();
      const { reply, readBody } = await made.ask(invalidJson, res, bot);
      expect(reply).toEqual(expected);
      expect(readBody).not.toHaveBeenCalled();
      expect(headers.get("cache-control")).toBe(NO_STORE);
    }
    const off = subject();
    off.knowledge.setEnabled("b1", false);
    const switched = await off.ask(invalidJson);
    expect([switched.reply, switched.readBody.mock.calls.length]).toEqual([{ status: 409, body: expect.objectContaining({ code: "knowledge_off" }) }, 0]);
    const newer = subject();
    writeFileSync(join(dataDir, "knowledge-base", "b1.json"), JSON.stringify({ version: 3, documents: [] }));
    const refused = await newer.ask(invalidJson);
    expect([refused.reply, refused.readBody.mock.calls.length]).toEqual([{ status: 409, body: expect.objectContaining({ code: "knowledge_store_newer" }) }, 0]);
    // Someone who may ask has the body read: its failure is the server's 400, as before.
    rmSync(join(dataDir, "knowledge-base", "b1.json"));
    const owner = subject();
    await expect(owner.ask(invalidJson)).rejects.toMatchObject({ status: 400, message: "invalid JSON body" });
  });

  it("is what askPrelude runs for the Python app's forward: the same answers, and go-on only for a caller who may ask", async () => {
    const { created, context, knowledge } = subject();
    const run = async (path: string, auth?: RequestAuth) => {
      const { res, headers } = response();
      const made = context("POST", path, invalidJson, res);
      if (auth) made.ctx.auth = auth;
      const goOn = await created.askPrelude(made.ctx);
      return { goOn, reply: made.reply(), readBody: made.readBody.mock.calls.length, cache: headers.get("cache-control") };
    };
    expect(await run("/api/bots/b1/knowledge/ask")).toEqual({ goOn: true, reply: undefined, readBody: 0, cache: NO_STORE });
    expect(await run("/api/bots/b-gone/knowledge/ask")).toEqual({ goOn: false, reply: { status: 404, body: { error: "No such agent." } }, readBody: 0, cache: NO_STORE });
    const guest = subject({ levelOf: () => "view" }, knowledge);
    const made = guest.context("POST", "/api/bots/b1/knowledge/ask", invalidJson);
    expect([await guest.created.askPrelude(made.ctx), made.reply(), made.readBody.mock.calls.length]).toEqual([false, { status: 403, body: { error: "You cannot ask this agent’s Knowledge Base." } }, 0]);
    knowledge.setEnabled("b1", false);
    expect(await run("/api/bots/b1/knowledge/ask")).toMatchObject({ goOn: false, reply: { status: 409, body: { code: "knowledge_off" } }, readBody: 0 });
    // A store this server cannot read: answered as the routes answer it.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    rmSync(join(dataDir, "knowledge-base", "b1.json"));
    mkdirSync(join(dataDir, "knowledge-base", "b1.json"));
    expect(await run("/api/bots/b1/knowledge/ask")).toMatchObject({ goOn: false, reply: { status: 503, body: { code: "knowledge_store_unavailable" } }, readBody: 0 });
    // Only for Ask.
    for (const [method, path] of [["GET", "/api/bots/b1/knowledge/ask"], ["POST", "/api/bots/b1/knowledge"], ["POST", "/api/bots/b1/knowledge/ask/original"], ["POST", "/api/knowledge-bases"]]) {
      await expect(created.askPrelude(context(method!, path!, {}).ctx)).rejects.toThrow("askPrelude: not a Knowledge Base question");
    }
  });
});

describe("Ask's time limit in a sealed test run", () => {
  it("is ASK_TIMEOUT_MS unless OMB_TEST_SEALED_PATH=1, and then whole milliseconds between 1 and 120 seconds", () => {
    const limit = (value: string | undefined, sealed?: string) => knowledgeAskTimeoutMs({ OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS: value, OMB_TEST_SEALED_PATH: sealed });
    expect(ASK_TIMEOUT_MS).toBe(120_000);
    for (const sealed of [undefined, "", "0", "true", "yes"]) expect(limit("2000", sealed), `sealed ${sealed}`).toBe(120_000);
    expect(limit("2000", "1")).toBe(2_000);
    expect(limit("1", "1")).toBe(1_000);
    expect(limit("0", "1")).toBe(1_000);
    expect(limit("999999999", "1")).toBe(120_000);
    for (const odd of [undefined, "", "abc", "1.5", "-5", " 2000", "2e3", "1234567890"]) expect(limit(odd, "1"), `value ${odd}`).toBe(120_000);
    expect(knowledgeAskTimeoutMs({})).toBe(120_000);
  });

  it("is what the server gives Ask, read nowhere else", () => {
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index.split("askTimeoutMs: knowledgeAskTimeoutMs(process.env)").length - 1).toBe(1);
    expect(index).not.toContain("OMB_TEST_KNOWLEDGE_ASK_TIMEOUT_MS");
  });
});
