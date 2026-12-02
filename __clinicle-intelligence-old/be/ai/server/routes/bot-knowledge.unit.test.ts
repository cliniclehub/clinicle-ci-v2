import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Decision } from "../data-protection/guard.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SideJobText } from "../side-jobs.ts";
import { KnowledgeStoreUnavailable, KnowledgeStoreVersionError, createKnowledgeStore, type KnowledgeStore } from "../knowledge-base/store.ts";
import { createBotKnowledge, createBotKnowledgeRoutes } from "./bot-knowledge.ts";
import type { RouteContext } from "./table.ts";
import { useTestDocumentReader } from "../testing/document-reader.ts";
import { pdfOf } from "../testing/pdf-fixture.ts";

type Reply = { status: number; body: Record<string, unknown> };

let dataDir: string;
let engine: () => void;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-knowledge-route-"));
  engine = useTestDocumentReader();
});
afterEach(() => {
  engine();
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function harness(knowledge: KnowledgeStore, overrides: Partial<Parameters<typeof createBotKnowledgeRoutes>[0]> = {}) {
  const routes = createBotKnowledgeRoutes({
    knowledge, exists: () => true, levelOf: () => "edit", sharedWorkspace: true,
    writer: () => ({ via: "engine", generateText: async () => JSON.stringify({ parts: [null] }) }),
    ...overrides,
  });
  const call = async (method: string, target: string, body?: unknown, res: EventEmitter = new EventEmitter(), req: object = {}) => {
    let reply: Reply | undefined;
    const url = new URL(`http://x/api/bots/b1/knowledge${target}`);
    await routes({
      req: req as IncomingMessage, res: res as unknown as ServerResponse, url,
      path: url.pathname, method, auth: { kind: "loopback", trust: "owner" } as unknown as RequestAuth,
      json: ((_res: unknown, status: number, payload: Record<string, unknown>) => { reply = { status, body: payload }; }) as RouteContext["json"],
      readBody: vi.fn(async () => body) as unknown as RouteContext["readBody"],
    });
    return reply;
  };
  return { call };
}

const question = { question: "How many days of notice do vacation requests need?" };

function storeWithLeave() {
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice." });
  return knowledge;
}

it("answers 409 without touching the store when it was written by a newer app version", async () => {
  const newer = () => {
    throw new KnowledgeStoreVersionError("newer");
  };
  const knowledge = { list: vi.fn(newer), add: vi.fn(newer), remove: vi.fn(newer), enabled: vi.fn(newer), setEnabled: vi.fn(newer), edit: vi.fn(newer),
    damaged: vi.fn(() => null), clearDamaged: vi.fn(), deleteForBot: vi.fn() } as unknown as KnowledgeStore;
  const { call } = harness(knowledge);
  const replies = [await call("GET", ""), await call("POST", "", { name: "Leave.txt", text: "Vacation needs notice." })];
  expect(replies.map((reply) => [reply?.status, reply?.body.code])).toEqual([[409, "knowledge_store_newer"], [409, "knowledge_store_newer"]]);
});

it("releases the per-agent lock when setting up an answer throws", async () => {
  const embeddingUrl = vi.fn<() => string | undefined>().mockImplementationOnce(() => {
    throw new Error("config read failed");
  }).mockReturnValue(undefined);
  const { call } = harness(storeWithLeave(), { embeddingUrl });
  expect((await call("POST", "/ask", question))?.status).toBe(503);
  expect((await call("POST", "/ask", question))?.status).toBe(200);
});

it("keeps the agent busy while an abandoned model call is still running, up to a limit, then accepts questions again", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const writer: SideJobText = { via: "engine", generateText: () => new Promise<string>(() => {}) };
  const { call } = harness(storeWithLeave(), { drainLimitMs: 80, writer: vi.fn().mockReturnValueOnce(writer).mockReturnValue({ via: "engine", generateText: async () => JSON.stringify({ parts: [null] }) }) });
  const res = new EventEmitter();
  const first = call("POST", "/ask", question, res);
  await vi.waitFor(() => expect(res.listenerCount("close")).toBe(1));
  expect((await call("POST", "/ask", question))?.status).toBe(409);
  res.emit("close");
  expect(await first).toBeUndefined();
  const busy = await call("POST", "/ask", question);
  expect([busy?.status, busy?.body.code], "the abandoned call is still running").toEqual([409, "knowledge_still_finishing"]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(warn).toHaveBeenCalledOnce();
  expect((await call("POST", "/ask", question))?.status).toBe(200);
});

it("frees the agent as soon as an abandoned model call settles, and never runs two model calls at once", async () => {
  let inFlight = 0;
  let peak = 0;
  let finish: (() => void) | undefined;
  const generateText = vi.fn(() => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise<string>((resolve) => {
      finish = () => {
        inFlight -= 1;
        resolve(JSON.stringify({ parts: [null] }));
      };
    });
  });
  const { call } = harness(storeWithLeave(), { writer: () => ({ via: "engine", generateText }) });
  for (let round = 0; round < 3; round++) {
    const res = new EventEmitter();
    const asked = call("POST", "/ask", question, res);
    await vi.waitFor(() => expect(generateText).toHaveBeenCalledTimes(round + 1));
    res.emit("close");
    await asked;
    expect((await call("POST", "/ask", question))?.status, "the first call has not settled").toBe(409);
    finish!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(peak).toBe(1);
});

it("answers 409, not 503, when the store turns out newer after answering", async () => {
  const real = storeWithLeave();
  const list = vi.fn(real.list).mockImplementationOnce(real.list).mockImplementationOnce(() => {
    throw new KnowledgeStoreVersionError("newer");
  });
  const { call } = harness({ ...real, list });
  const reply = await call("POST", "/ask", question);
  expect([reply?.status, reply?.body.code]).toEqual([409, "knowledge_store_newer"]);
});

it("answers a fixed 503 for store I/O failures without the path or system error", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failure = new KnowledgeStoreUnavailable("Knowledge Base file is unreadable", {
    cause: Object.assign(new Error(`EACCES: permission denied, open '${dataDir}/knowledge-base/b1.json'`), { code: "EACCES" }),
  });
  const knowledge = { ...createKnowledgeStore(dataDir), list: () => {
    throw failure;
  } };
  const { call } = harness(knowledge);
  for (const reply of [await call("GET", ""), await call("POST", "/ask", question)]) {
    expect([reply?.status, reply?.body.code]).toEqual([503, "knowledge_store_unavailable"]);
    expect(JSON.stringify(reply?.body)).not.toMatch(/EACCES|knowledge-base\/b1|\//u);
  }
  expect(JSON.stringify(warn.mock.calls)).not.toContain(dataDir);
});

it("keeps every upload when uploads arrive concurrently", async () => {
  const { call } = harness(createKnowledgeStore(dataDir));
  const replies = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    call("POST", "", { name: `Policy ${index}.txt`, text: `Rule ${index} applies to ward ${index}.` })));
  expect(replies.map((reply) => reply?.status)).toEqual([200, 200, 200, 200, 200, 200]);
  const { body } = (await call("GET", ""))!;
  expect((body.documents as unknown[]).length).toBe(6);
});

it("offers the existing source on a name clash and replaces it on request", async () => {
  const knowledge = storeWithLeave();
  const { call } = harness(knowledge);
  const clash = (await call("POST", "", { name: "leave.TXT", text: "Vacation requests need 10 days of notice." }))!;
  const documentId = knowledge.list("b1")[0]!.id;
  expect([clash.status, clash.body.code, clash.body.documentId]).toEqual([409, "knowledge_same_name", documentId]);
  const replaced = (await call("POST", "", { name: "leave.TXT", text: "Vacation requests need 10 days of notice.", replaces: documentId }))!;
  expect(replaced.status).toBe(200);
  expect((replaced.body.documents as { name: string }[]).map(({ name }) => name)).toEqual(["leave.TXT"]);
  expect((await call("POST", "", { name: "Other.txt", text: "x y z", replaces: "not-an-id" }))?.status).toBe(400);
});

it("tells editors about unreadable copies and lets them delete the copies", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const knowledge = storeWithLeave();
  writeFileSync(join(dataDir, "knowledge-base", "b1.json"), "{ truncated");
  const { call } = harness(knowledge);
  const before = (await call("GET", ""))!;
  expect(before.body.documents).toEqual([]);
  expect(before.body.damaged).toMatchObject({ copies: 1 });
  expect(Date.parse(String((before.body.damaged as { latestAt: string }).latestAt))).not.toBeNaN();

  const viewer = harness(knowledge, { levelOf: () => "chat" });
  expect((await viewer.call("GET", ""))?.body.damaged).toBeUndefined();
  expect((await viewer.call("DELETE", "/damaged"))?.status).toBe(403);

  const after = (await call("DELETE", "/damaged"))!;
  expect([after.status, after.body.damaged]).toEqual([200, undefined]);
  expect(readdirSync(join(dataDir, "knowledge-base")).filter((name) => name.includes("damaged"))).toEqual([]);
});

it("says Ask is ready, finding passages by words and meaning, when the agent's local Ollama has the embedding model", async () => {
  const embeddingStatus = vi.fn(async () => "ready" as const);
  const { call } = harness(storeWithLeave(), { embeddingUrl: () => "http://127.0.0.1:11434/api/embed", embeddingStatus });
  const reply = await call("GET", "");
  expect(reply?.body.readiness).toEqual({ answers: { ready: true }, meaning: { ready: true, model: "qwen3-embedding:0.6b" } });
  expect(embeddingStatus).toHaveBeenCalledWith("http://127.0.0.1:11434/api/embed", "qwen3-embedding:0.6b");
});

it("says why Ask finds passages by words only, or can't answer yet", async () => {
  const notLocal = harness(storeWithLeave());
  expect((await notLocal.call("GET", ""))?.body.readiness).toEqual({ answers: { ready: true }, meaning: { ready: false, model: "qwen3-embedding:0.6b", reason: "not-local-ollama" } });
  const notPulled = harness(storeWithLeave(), { embeddingUrl: () => "http://127.0.0.1:11434/api/embed", embeddingModel: "nomic-embed-text", embeddingStatus: async () => "model-not-pulled" });
  expect((await notPulled.call("GET", ""))?.body.readiness).toMatchObject({ meaning: { ready: false, model: "nomic-embed-text", reason: "model-not-pulled" } });
  const noModel = harness(storeWithLeave(), { writer: () => null });
  expect((await noModel.call("GET", ""))?.body.readiness).toMatchObject({ answers: { ready: false, reason: "no-model" } });
  const refused = harness(storeWithLeave(), { protection: {
    decide: () => ({ allowed: false, reason: "local-only", destination: { kind: "hosted", engine: "Hosted" } }) as never,
    authorize: () => null, enforced: () => true, guard: (_botId, generate) => generate,
  } });
  expect((await refused.call("GET", ""))?.body.readiness).toMatchObject({ answers: { ready: false, reason: "model-not-allowed" } });
});

it("names the newer edition Ask answers from instead of an older one, and gives no readiness to someone who can't ask", async () => {
  const knowledge = createKnowledgeStore(dataDir);
  knowledge.add("b1", { name: "Leave policy v1.txt", text: "Vacation requests need 3 days of notice." });
  knowledge.add("b1", { name: "Leave policy v2.txt", text: "Vacation requests need 5 days of notice." });
  const { call } = harness(knowledge);
  const documents = (await call("GET", ""))?.body.documents as Array<{ name: string; supersededBy?: string; passages: number }>;
  expect(documents.map(({ name, supersededBy, passages }) => [name, supersededBy, passages])).toEqual([
    ["Leave policy v1.txt", "Leave policy v2.txt", 1], ["Leave policy v2.txt", undefined, 1],
  ]);
  const reader = harness(knowledge, { levelOf: () => "view" });
  expect((await reader.call("GET", ""))?.body).not.toHaveProperty("readiness");
});

it("says which files a narrowed question searched, and nothing when it searched them all", async () => {
  const knowledge = storeWithLeave();
  knowledge.add("b1", { name: "Fees.txt", text: "A consultation costs 150 SAR." });
  const [leave, fees] = knowledge.list("b1");
  const { call } = harness(knowledge);
  expect((await call("POST", "/ask", question))?.body).not.toHaveProperty("scope");
  expect((await call("POST", "/ask", { ...question, scope: { mode: "only", documentIds: [leave!.id] } }))?.body.scope)
    .toEqual({ mode: "only", files: [{ id: leave!.id, name: "Leave.txt" }] });
  expect((await call("POST", "/ask", { ...question, scope: { mode: "except", documentIds: [fees!.id] } }))?.body.scope)
    .toEqual({ mode: "except", files: [{ id: fees!.id, name: "Fees.txt" }] });
});

it("sends nothing more to the model once a file being answered from is removed, and says the files changed", async () => {
  const knowledge = storeWithLeave();
  knowledge.add("b1", { name: "Fees.txt", text: "Vacation requests are approved by the ward manager." });
  const prompts: string[] = [];
  const { call } = harness(knowledge, {
    writer: () => ({ via: "engine", generateText: async (prompt: string) => {
      prompts.push(prompt);
      // The person removes a file while the model is still choosing a quote.
      knowledge.remove("b1", knowledge.list("b1").find(({ name }) => name === "Fees.txt")!.id);
      return JSON.stringify({ parts: [{ source: 1, quote: "Vacation requests need 5 days of notice." }] });
    } }),
  });
  const reply = await call("POST", "/ask", question);
  expect(reply).toMatchObject({ status: 409, body: { code: "knowledge_scope_changed" } });
  expect(prompts).toHaveLength(1);
});

it("stops once a Data Room file being answered from holds other text under the same id, in a call or after the last", async () => {
  const other = "Vacation requests need 9 days of notice.";
  for (const changeAt of [1, 2]) {
    const file = { id: "d".repeat(64), name: "Policy.txt", origin: "drive" as const, link: "https://drive.test/policy" };
    let text = "Vacation requests need 5 days of notice.";
    const prompts: string[] = [];
    // The quote chosen, then the check of it: the whole answer.
    const replies = [{ parts: [{ source: 1, quote: text }] }, { supported: [true] }];
    const { call } = harness(createKnowledgeStore(dataDir), {
      dataRoomDocuments: () => [{ ...file, passages: [text] }],
      writer: () => ({ via: "engine", generateText: async (prompt: string) => {
        if (prompts.push(prompt) === changeAt) text = other;
        return JSON.stringify(replies[prompts.length - 1]);
      } }),
    });
    const answered = await call("POST", "/ask", question);
    expect(answered, `changed at call ${changeAt}`).toMatchObject({ status: 409, body: { code: "knowledge_scope_changed" } });
    expect(prompts, `changed at call ${changeAt}`).toHaveLength(changeAt);
  }
});

it("stops before the next model call when the asker loses access, and refuses the answer", async () => {
  let level: "chat" | "none" = "chat";
  const prompts: string[] = [];
  const { call } = harness(storeWithLeave(), {
    levelOf: () => level,
    writer: () => ({ via: "engine", generateText: async (prompt: string) => {
      prompts.push(prompt);
      level = "none";
      return JSON.stringify({ parts: [{ source: 1, quote: "Vacation requests need 5 days of notice." }] });
    } }),
  });
  expect((await call("POST", "/ask", question))?.status).toBe(403);
  expect(prompts).toHaveLength(1);
});

it("tells browsers and proxies not to keep Knowledge Base answers or file lists", async () => {
  const headers = new Map<string, string>();
  const res = Object.assign(new EventEmitter(), { setHeader: (name: string, value: string) => { headers.set(name, value); } });
  const { call } = harness(storeWithLeave());
  await call("GET", "", undefined, res);
  expect(headers.get("cache-control")).toBe("private, no-store");
});

it("prepares the agent's passages for meaning search in the background, only on its own local Ollama", async () => {
  const prepareVectors = vi.fn(async () => 1);
  const local = harness(storeWithLeave(), { embeddingUrl: () => "http://127.0.0.1:11434/api/embed", embeddingStatus: async () => "ready", prepareVectors });
  await local.call("GET", "");
  // with the check that reads the files again for a value held since and cut across their passages (held-cuts.ts)
  expect(prepareVectors).toHaveBeenCalledWith("http://127.0.0.1:11434/api/embed", ["Vacation requests need 5 days of notice."], expect.objectContaining({ model: undefined, heldCut: expect.any(Function) }));
  expect((prepareVectors.mock.calls[0] as unknown as [string, string[], { heldCut: () => ReadonlySet<string> }])[2].heldCut()).toEqual(new Set());
  await local.call("POST", "", { name: "Fees.txt", text: "A consultation costs 150 SAR." });
  expect(prepareVectors).toHaveBeenCalledTimes(2);

  const hosted = vi.fn(async () => 1);
  await harness(storeWithLeave(), { prepareVectors: hosted }).call("GET", "");
  expect(hosted).not.toHaveBeenCalled();
});

const driveText = "Vaccine fridges must stay between 2 and 8 degrees.";
const drive = { id: "d".repeat(64), name: "Cold chain.md", passages: [driveText], origin: "drive" as const, link: "https://drive.google.com/file/d/abc/view" };
const driveWriter: SideJobText = { via: "engine", generateText: async (prompt: string) => JSON.stringify(
  prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote: driveText }] } : { supported: [true] }) };
const driveAsk = { question: "What temperature must vaccine fridges stay between?" };

it("shows the Data Room in the view only with a live grant and the right to ask or edit, apart from the agent's own files", async () => {
  const dataRoomView = vi.fn(() => ({ documents: [{ id: drive.id, name: drive.name, passages: 1, origin: "drive" as const, link: drive.link }], syncedAt: 5 }));
  const granted = (await harness(storeWithLeave(), { dataRoomView }).call("GET", ""))?.body as { documents: Array<{ name: string }>; dataRoom?: { documents: unknown[]; syncedAt: number } };
  expect(granted.dataRoom?.syncedAt).toBe(5);
  expect(granted.documents.map(({ name }) => name)).toEqual(["Leave.txt"]);
  expect((await harness(storeWithLeave(), { dataRoomView: () => null }).call("GET", ""))?.body.dataRoom).toBeUndefined();
  expect((await harness(storeWithLeave(), { dataRoomView, levelOf: () => "view" }).call("GET", ""))?.body.dataRoom).toBeUndefined();
});

it("answers from a Data Room file, names its Drive link on the source, and cannot remove or edit it", async () => {
  const { call } = harness(storeWithLeave(), { writer: () => driveWriter, dataRoomDocuments: () => [drive] });
  const answer = (await call("POST", "/ask", driveAsk))?.body as { parts: Array<{ source: { name: string; link?: string; origin?: string } | null }> };
  expect(answer.parts[0]?.source).toMatchObject({ name: "Cold chain.md", link: drive.link, origin: "drive" });
  expect((await call("DELETE", `/${drive.id}`))?.status).toBe(404);
  expect((await call("PATCH", `/${drive.id}`, { name: "x.md" }))?.status).toBe(404);
  expect((await call("POST", "/ask", { ...driveAsk, scope: { mode: "only", documentIds: [drive.id] } }))?.status).toBe(200);
  expect((await harness(storeWithLeave(), { writer: () => driveWriter, dataRoomDocuments: () => [] }).call("POST", "/ask", { ...driveAsk, scope: { mode: "only", documentIds: [drive.id] } }))?.status).toBe(409);
});

/** A response that records a raw (non-JSON) reply. */
function rawReply() {
  const sent: { status?: number; headers?: Record<string, string>; body?: Uint8Array } = {};
  const res = Object.assign(new EventEmitter(), {
    setHeader: () => {},
    writeHead: (status: number, headers: Record<string, string>) => { sent.status = status; sent.headers = headers; },
    end: (body: Uint8Array) => { sent.body = body; },
  });
  return { res, sent };
}
/** A writer whose model always selects `quote` from the first passage it is shown, and confirms it. */
const quoting = (quote: string): SideJobText => ({ via: "engine", generateText: async (prompt: string) => JSON.stringify(
  prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote }] } : { supported: [true] }) });
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const manualBytes = pdfOf(["Opening hours are posted at reception.", undefined, undefined, driveText]);
const manual = { id: "e".repeat(64), name: "Cold chain.pdf", passages: ["Opening hours are posted at reception.", driveText], origin: "drive" as const,
  link: "https://drive.google.com/file/d/xyz/view", pages: [1, 4], revision: md5(manualBytes) };
const opening = { "content-type": "application/pdf", "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store" };

it("fills each source from stored data: the passage as Ask read it, and a Drive PDF's page and revision", async () => {
  const own = (await harness(storeWithLeave(), { writer: () => quoting("Vacation requests need 5 days of notice.") }).call("POST", "/ask", question))?.body as { parts: Array<{ source: Record<string, unknown> }> };
  expect(own.parts[0]?.source).toMatchObject({ name: "Leave.txt", passage: 1, context: "Vacation requests need 5 days of notice." });
  for (const field of ["page", "revision", "link"]) expect(own.parts[0]?.source).not.toHaveProperty(field);

  const drive = (await harness(storeWithLeave(), { writer: () => driveWriter, dataRoomDocuments: () => [manual] }).call("POST", "/ask", driveAsk))?.body as { parts: Array<{ source: Record<string, unknown> }> };
  expect(drive.parts[0]?.source).toEqual({ id: manual.id, name: "Cold chain.pdf", passage: 2, quote: driveText, context: driveText, link: manual.link, origin: "drive", page: 4, revision: manual.revision });
});

it("sends a Data Room PDF's original to someone who may ask, downloaded now, and nothing to anyone else", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const dataRoomOriginal = vi.fn(async () => manualBytes as Uint8Array | "changed" | null);
  const open = async (overrides: Partial<Parameters<typeof createBotKnowledgeRoutes>[0]>, target = `/${manual.id}/original?revision=${manual.revision}`, knowledge = storeWithLeave()) => {
    const { res, sent } = rawReply();
    const reply = await harness(knowledge, { levelOf: () => "chat", dataRoomDocuments: () => [manual], dataRoomOriginal, ...overrides }).call("GET", target, undefined, res);
    return { reply, sent };
  };
  const shown = await open({});
  expect(shown.reply).toBeUndefined();
  expect(shown.sent.status).toBe(200);
  expect(shown.sent.headers).toMatchObject({ ...opening, "content-length": String(manualBytes.byteLength) });
  expect(shown.sent.headers?.["content-disposition"]).toMatch(/^attachment; .*Cold%20chain\.pdf/u);
  expect(shown.sent.body).toEqual(manualBytes);
  expect(dataRoomOriginal).toHaveBeenCalledWith("b1", manual.id, expect.any(AbortSignal));

  dataRoomOriginal.mockClear();
  expect((await open({ levelOf: () => "view" })).reply?.status).toBe(403);
  expect((await open({ dataRoomDocuments: () => [] })).reply?.status, "the agent no longer holds the Data Room").toBe(404);
  expect((await open({}, `/${"f".repeat(64)}/original?revision=${manual.revision}`)).reply?.status).toBe(404);
  expect((await open({}, `/${manual.id}/original?revision=${"b".repeat(32)}`)).reply?.body.code).toBe("knowledge_source_changed");
  const off = storeWithLeave();
  off.setEnabled("b1", false);
  expect((await open({}, undefined, off)).reply).toMatchObject({ status: 409, body: { code: "knowledge_off" } });
  off.setEnabled("b1", true);
  expect(dataRoomOriginal).not.toHaveBeenCalled();

  dataRoomOriginal.mockResolvedValueOnce("changed");
  expect((await open({})).reply).toMatchObject({ status: 409, body: { code: "knowledge_source_changed" } });
  expect(JSON.stringify(warn.mock.calls)).not.toContain("Cold chain");
});

it("sends nothing when the Data Room is taken from the agent while its PDF downloads", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let granted = true;
  const dataRoomOriginal = vi.fn(async () => { granted = false; return manualBytes; });
  const { res, sent } = rawReply();
  const reply = await harness(storeWithLeave(), { levelOf: () => "chat", dataRoomDocuments: () => granted ? [manual] : [], dataRoomOriginal })
    .call("GET", `/${manual.id}/original?revision=${manual.revision}`, undefined, res);
  expect(dataRoomOriginal).toHaveBeenCalledOnce();
  expect(reply?.status).toBe(404);
  expect(sent.status).toBeUndefined();
});

it("reads an uploaded PDF page by page, keeps its original to open on the cited page, and refuses a PDF without text", async () => {
  const knowledge = createKnowledgeStore(dataDir);
  const { call } = harness(knowledge, { writer: () => quoting("Masks are worn in theatre.") });
  const upload = (name: string, bytes: Uint8Array) => call("POST", `/pdf?name=${encodeURIComponent(name)}`, undefined, new EventEmitter(),
    Object.assign(Readable.from([Buffer.from(bytes)]), { headers: { "content-type": "application/pdf", "content-length": String(bytes.byteLength) } }));
  const bytes = pdfOf(["Gloves are changed between patients.", undefined, "Masks are worn in theatre."]);
  const sha = createHash("sha256").update(bytes).digest("hex");

  const added = (await upload("Infection control.pdf", bytes))!;
  expect(added.status).toBe(200);
  expect(added.body.documents).toEqual([{ id: expect.any(String), name: "Infection control.pdf", passages: 2 }]);
  const [stored] = knowledge.list("b1");
  expect(stored).toMatchObject({ passages: ["Gloves are changed between patients.", "Masks are worn in theatre."], pages: [1, 3], revision: sha });
  expect(stored).not.toHaveProperty("text");
  const original = join(dataDir, "knowledge-base", "b1.pdfs", `${sha}.pdf`);
  expect(readFileSync(original)).toEqual(Buffer.from(bytes));
  expect([statSync(original).mode & 0o777, statSync(join(dataDir, "knowledge-base", "b1.pdfs")).mode & 0o777]).toEqual([0o600, 0o700]);

  const answer = (await call("POST", "/ask", { question: "Where are masks worn?" }))?.body as { parts: Array<{ source: Record<string, unknown> }> };
  expect(answer.parts[0]?.source).toMatchObject({ id: stored!.id, passage: 2, context: "Masks are worn in theatre.", page: 3, revision: sha });

  const { res, sent } = rawReply();
  await call("GET", `/${stored!.id}/original?revision=${sha}`, undefined, res);
  expect([sent.status, sent.headers]).toEqual([200, expect.objectContaining(opening)]);
  expect(Buffer.from(sent.body!)).toEqual(Buffer.from(bytes));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect((await call("GET", `/${stored!.id}/original?revision=${"0".repeat(64)}`))?.body.code).toBe("knowledge_source_changed");
  expect((await call("PATCH", `/${stored!.id}`, { text: "Masks are optional." }))?.status, "a PDF is not edited as text").toBe(422);

  const scan = (await upload("Scan.pdf", pdfOf([undefined, undefined])))!;
  expect([scan.status, scan.body.code]).toEqual([422, "knowledge_pdf_no_text"]);
  expect(knowledge.list("b1")).toHaveLength(1);
  expect(readdirSync(join(dataDir, "knowledge-base", "b1.pdfs"))).toEqual([`${sha}.pdf`]);

  expect((await call("DELETE", `/${stored!.id}`))?.status).toBe(200);
  expect(existsSync(original), "the original goes with its document").toBe(false);
});

it("E11 (D7): on a clinic server a local model's Ask is de-identified too; on a one-person server it is not", async () => {
  const local = { allowed: true, destination: { kind: "local", engine: "llama" } } as never;
  const protection = { decide: () => local, authorize: () => local, enforced: () => true, guard: (_botId: string, generate: (prompt: string) => Promise<string>) => generate };
  const asked = async (alwaysDeidentify: boolean) => {
    const knowledge = createKnowledgeStore(mkdtempSync(join(dataDir, "kb-")));
    knowledge.add("b1", { name: "Leave.txt", text: "Vacation requests need 5 days of notice. Call Ada Lovelace on 555-123-4567 to file one." });
    const prompts: string[] = [];
    const writer: SideJobText = { via: "engine", generateText: async (prompt: string) => { prompts.push(prompt); return JSON.stringify({ parts: [null] }); } };
    const reply = await harness(knowledge, { writer: () => writer, protection, alwaysDeidentify: () => alwaysDeidentify }).call("POST", "/ask", question);
    expect(reply?.status).toBe(200);
    expect(prompts.length).toBeGreaterThan(0);
    return prompts.join("\n");
  };
  expect(await asked(true)).not.toContain("555-123-4567");
  expect(await asked(false)).toContain("555-123-4567");
});

describe("an agent's own Knowledge Base in its conversations (createBotKnowledge().chat)", () => {
  const chatFor = (knowledge: KnowledgeStore, overrides: Partial<Parameters<typeof createBotKnowledge>[0]> = {}) => createBotKnowledge({
    knowledge, exists: () => true, levelOf: () => "edit", sharedWorkspace: true, writer: () => quoting("Masks are worn in theatre."), ...overrides,
  });
  const allowed = { allowed: () => true, refused: { error: "No." } };

  it("answers from its own PDF with Ask's page and revision, and is ready only while it is on and holds files", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    const { chat, routes } = chatFor(knowledge);
    expect(chat.ready("b1"), "no files yet").toBe(false);
    const bytes = pdfOf(["Gloves are changed between patients.", undefined, "Masks are worn in theatre."]);
    const url = new URL("http://x/api/bots/b1/knowledge/pdf?name=Infection%20control.pdf");
    await routes({ req: Object.assign(Readable.from([Buffer.from(bytes)]), { headers: { "content-type": "application/pdf", "content-length": String(bytes.byteLength) } }) as unknown as IncomingMessage,
      res: new EventEmitter() as unknown as ServerResponse, url, path: url.pathname, method: "POST", auth: { kind: "loopback", trust: "owner" } as unknown as RequestAuth,
      json: (() => {}) as unknown as RouteContext["json"], readBody: vi.fn() as unknown as RouteContext["readBody"] });
    expect(chat.ready("b1")).toBe(true);
    const outcome = await chat.ask("b1", "Where are masks worn?", { ...allowed, signal: new AbortController().signal });
    // No data-protection decision: masked, as Ask is.
    expect(outcome).toMatchObject({ ok: true, hosted: true, answer: { parts: [{ source: { name: "Infection control.pdf", passage: 2, context: "Masks are worn in theatre.", page: 3,
      revision: createHash("sha256").update(bytes).digest("hex") } }] } });
    knowledge.setEnabled("b1", false);
    expect(chat.ready("b1")).toBe(false);
    expect(await chat.ask("b1", "Where are masks worn?", { ...allowed, signal: new AbortController().signal })).toMatchObject({ ok: false, status: 409, body: { code: "knowledge_off" } });
  });

  it("never answers from the Data Room, which keeps its own tool and rules", async () => {
    const { chat } = chatFor(storeWithLeave(), { writer: () => driveWriter, dataRoomDocuments: () => [drive] });
    const outcome = await chat.ask("b1", driveAsk.question, { ...allowed, signal: new AbortController().signal });
    expect(outcome?.ok && outcome.answer.parts.every(({ source }) => source?.origin !== "drive")).toBe(true);
  });

  it("applies Ask's data-protection decision and guard, and de-identifies for a hosted reader up a hand-off", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    knowledge.add("b1", { name: "Leave.txt", text: "Patient: Layla Ahmed asked. Vacation requests need 5 days of notice." });
    const prompts: string[] = [];
    const generateText = async (prompt: string) => { prompts.push(prompt); return JSON.stringify(prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote: "Vacation requests need 5 days of notice." }] } : { supported: [true] }); };
    const local: Decision = { allowed: true, destination: { kind: "local", engine: "llama" } };
    const protection = { decide: () => local, authorize: vi.fn(() => local), enforced: () => false, guard: vi.fn((_botId: string, generate: (prompt: string) => Promise<string>) => generate) };
    const { chat } = chatFor(knowledge, { writer: () => ({ via: "engine", generateText }), protection });
    const own = await chat.ask("b1", question.question, { ...allowed, signal: new AbortController().signal });
    expect(own).toMatchObject({ ok: true, hosted: false });
    expect(protection.authorize).toHaveBeenCalledWith("b1");
    expect(protection.guard).toHaveBeenCalled();
    expect(prompts.some((prompt) => prompt.includes("Layla")), "a local reader keeps the text").toBe(true);
    prompts.length = 0;
    const handed = await chat.ask("b1", question.question, { ...allowed, hostedReader: true, signal: new AbortController().signal });
    expect(handed).toMatchObject({ ok: true, hosted: true });
    expect(prompts.some((prompt) => prompt.includes("Layla")), "a hosted reader up the hand-off gets it de-identified").toBe(false);
    const refused = chatFor(knowledge, { protection: { ...protection, authorize: (): Decision => ({ allowed: false, destination: { kind: "hosted", engine: "claude" }, reason: "local-only" }) } });
    expect(await refused.chat.ask("b1", question.question, { ...allowed, signal: new AbortController().signal })).toMatchObject({ ok: false, status: 403, body: { code: "knowledge_model_not_allowed" } });
  });

  it("stops sending when the turn is no longer allowed mid-answer, and shares Ask's one-question-at-a-time lock", async () => {
    let turnLive = true;
    let release!: () => void;
    const generateText = vi.fn(async (prompt: string) => {
      turnLive = false;
      if (prompt.startsWith("Answer by selecting")) await new Promise<void>((resolve) => { release = resolve; });
      return JSON.stringify({ parts: [null] });
    });
    const { chat, routes } = chatFor(storeWithLeave(), { writer: () => ({ via: "engine", generateText }) });
    const pending = chat.ask("b1", question.question, { allowed: () => turnLive, refused: { error: "The turn ended." }, signal: new AbortController().signal });
    await vi.waitFor(() => expect(generateText).toHaveBeenCalled());
    let busy: Reply | undefined;
    const url = new URL("http://x/api/bots/b1/knowledge/ask");
    await routes({ req: {} as IncomingMessage, res: new EventEmitter() as unknown as ServerResponse, url, path: url.pathname, method: "POST", auth: { kind: "loopback", trust: "owner" } as unknown as RequestAuth,
      json: ((_res: unknown, status: number, body: Record<string, unknown>) => { busy = { status, body }; }) as RouteContext["json"], readBody: vi.fn(async () => question) as unknown as RouteContext["readBody"] });
    release?.();
    expect((await pending)).toMatchObject({ ok: false, status: 403, body: { error: "The turn ended." } });
    expect(busy?.status, "Ask waits for the conversation's question").toBe(409);
    expect(generateText.mock.calls.length, "no model call after the turn ended").toBeLessThanOrEqual(1);
  });

  it("on a clinic server (D7) de-identifies for the agent's own local model too, and says so", async () => {
    const knowledge = createKnowledgeStore(dataDir);
    knowledge.add("b1", { name: "Leave.txt", text: "Patient: Layla Ahmed asked. Vacation requests need 5 days of notice." });
    const prompts: string[] = [];
    const generateText = async (prompt: string) => { prompts.push(prompt); return JSON.stringify(prompt.startsWith("Answer by selecting") ? { parts: [{ source: 1, quote: "Vacation requests need 5 days of notice." }] } : { supported: [true] }); };
    const local: Decision = { allowed: true, destination: { kind: "local", engine: "llama" } };
    const protection = { decide: () => local, authorize: () => local, enforced: () => false, guard: (_botId: string, generate: (prompt: string) => Promise<string>) => generate };
    const { chat } = chatFor(knowledge, { writer: () => ({ via: "engine", generateText }), protection, alwaysDeidentify: () => true });
    const outcome = await chat.ask("b1", question.question, { ...allowed, signal: new AbortController().signal });
    expect(outcome).toMatchObject({ ok: true, hosted: true });
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.some((prompt) => prompt.includes("Layla")), "a clinic's local model gets it de-identified").toBe(false);
  });
});

describe("the read steps the Python app asks for (createBotKnowledge().host)", () => {
  const owner = { kind: "loopback", trust: "owner" } as unknown as RequestAuth;
  const hosted: Decision = { allowed: false, destination: { kind: "hosted", engine: "Hosted" } } as Decision;
  const protection = { decide: () => hosted, authorize: () => hosted, enforced: () => true, guard: (_botId: string, generate: (prompt: string) => Promise<string>) => generate };
  const subject = (knowledge: KnowledgeStore, overrides: Partial<Parameters<typeof createBotKnowledge>[0]> = {}) => {
    const created = createBotKnowledge({
      knowledge, exists: (id) => id !== "gone", levelOf: () => "edit", sharedWorkspace: false, writer: () => null,
      bots: () => [{ id: "b1", name: "One", section: "  Ward " }, { id: "b2", name: "Two" }, { id: "b3", name: "Hidden", hidden: true }],
      embeddingUrl: () => "http://127.0.0.1:11434/api/embed", embeddingStatus: async () => "ready", vectorStoreReady: async () => false, protection,
      dataRoomView: () => ({ documents: [], syncedAt: null }), prepareVectors: async () => 0, ...overrides,
    });
    const get = async (path: string) => {
      let reply: Reply | undefined;
      const url = new URL(`http://x${path}`);
      await created.routes({ req: {} as IncomingMessage, res: new EventEmitter() as unknown as ServerResponse, url, path: url.pathname, method: "GET", auth: owner,
        json: ((_res: unknown, status: number, payload: Record<string, unknown>) => { reply = { status, body: payload }; }) as RouteContext["json"], readBody: vi.fn() as unknown as RouteContext["readBody"] });
      return reply!;
    };
    return { host: created.host, get };
  };

  it("are the parts the route builds its view and overview from, read the same way", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const knowledge = storeWithLeave();
    knowledge.add("b1", { name: "Leave v2.txt", text: "Vacation requests need 7 days of notice." });
    knowledge.add("b2", { name: "Fees.txt", text: "A consultation costs 150 SAR." });
    const { host, get } = subject(knowledge);
    const view = (await get("/api/bots/b1/knowledge")).body;
    const facts = host.facts(owner, "b1", true);
    const read = host.store("b1", { list: true, damaged: true, enabled: true });
    expect(facts).toEqual({ exists: true, canEdit: view.canEdit, canAsk: view.canAsk, canSwitch: view.canSwitch, dataRoom: view.dataRoom });
    expect(read).toEqual({ documents: knowledge.list("b1"), damaged: null, enabled: view.enabled });
    expect(await host.readiness("b1")).toEqual({ model: view.model, readiness: view.readiness });
    expect(view.readiness).toEqual({ answers: { ready: false, reason: "model-not-allowed" }, meaning: { ready: false, model: "qwen3-embedding:0.6b", reason: "unreachable" } });
    expect(host.facts(owner, "gone", true)).toEqual({ exists: false });
    expect(host.facts(owner, "b1", false)).not.toHaveProperty("dataRoom");
    const overview = (await get("/api/knowledge-bases")).body.knowledgeBases as Array<Record<string, unknown>>;
    expect(host.overviewBots(owner)).toEqual(overview.map(({ botId, name, section, canEdit, canSwitch }) => ({ botId, name, section, canEdit, canSwitch })));
    expect(overview.map(({ botId, documents, passages }) => [botId, documents, passages])).toEqual([["b1", 2, 2], ["b2", 1, 1]]);

    writeFileSync(join(dataDir, "knowledge-base", "b2.json"), "{ torn");
    expect(host.store("b2", { enabled: true }), "only what is asked is read").toEqual({ enabled: true });
    expect(readdirSync(join(dataDir, "knowledge-base")).filter((name) => name.startsWith("b2.damaged-")), "a read sets the damaged file aside").toHaveLength(1);
    expect(host.store("b2", { list: true, damaged: true })).toMatchObject({ documents: [], damaged: { copies: 1 } });
    writeFileSync(join(dataDir, "knowledge-base", "b2.json"), JSON.stringify({ version: 3, documents: [] }));
    expect(host.store("b2", { list: true })).toEqual({ refused: "newer" });
    expect((await get("/api/bots/b2/knowledge")).status).toBe(409);
  });

  it("prepare the vectors the view prepares, and nothing for an agent without a local Ollama", async () => {
    const prepareVectors = vi.fn(async () => 0);
    const { host } = subject(storeWithLeave(), { prepareVectors });
    host.prepareVectors("b1");
    expect(prepareVectors).toHaveBeenCalledWith("http://127.0.0.1:11434/api/embed", ["Vacation requests need 5 days of notice."], expect.objectContaining({ model: undefined }));
    const none = vi.fn(async () => 0);
    subject(storeWithLeave(), { prepareVectors: none, embeddingUrl: () => undefined }).host.prepareVectors("b1");
    expect(none).not.toHaveBeenCalled();
  });
});
