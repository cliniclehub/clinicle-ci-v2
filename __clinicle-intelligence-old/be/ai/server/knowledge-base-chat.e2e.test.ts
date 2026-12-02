// End-to-end: an agent on a local OpenAI-compatible model answers in chat from a PDF in its own Knowledge Base. A real
// server and agents proxy mount knowledge_base, the model calls it, the Knowledge Base's answer code reads the PDF, and
// the conversation shows the sources, which open the original on the cited page. The model is an in-process stub on
// loopback (so the data-protection policy counts it as local); no external service is reached.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../../../devops/scripts/agent-app/control-omb.ts";
import type { KnowledgeAnswer, KnowledgeBaseView } from "../shared/knowledge-base.ts";
import { KNOWLEDGE_BASE_CHAIN_UNKNOWN, KNOWLEDGE_BASE_NOT_READY } from "./routes/knowledge-base-chat.ts";
import { pdfOf } from "./testing/pdf-fixture.ts";

const CAPABILITY_KEY = randomBytes(16).toString("hex");
const FILE = "cdc-outpatient-infection-prevention-guide.pdf";
const quote = "Multi-dose vials are dated when first opened and discarded within 28 days.";
const question = "How long can we keep using an opened multi-dose vial?";
const pdf = pdfOf(["Hand hygiene is performed before and after every patient contact.", undefined, quote]);

type ChatMessage = { role: string; content?: unknown };
/** How the stub answers a chat turn: "tool" calls knowledge_base when offered; "direct" never does, answering from its message alone. */
let mode: "tool" | "direct" = "tool";
type ChatRequest = { stream?: boolean; messages?: ChatMessage[]; tools?: Array<{ function: { name: string } }> };
const turnRequests: ChatRequest[] = [];
const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const text = (content: unknown) => typeof content === "string" ? content : JSON.stringify(content ?? "");
/** The tool's own text, out of the envelope the chat engine sends a tool result in. */
const toolText = (content: unknown) => {
  try {
    const parsed = JSON.parse(text(content)) as { result?: unknown };
    return typeof parsed.result === "string" ? parsed.result : text(content);
  } catch {
    return text(content);
  }
};

let model: Server;
let modelUrl: string;
let fixture: VerificationServer;

beforeAll(async () => {
  model = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      if (request.url?.endsWith("/models")) return response.end(JSON.stringify({ data: [{ id: "local-test" }] }));
      if (request.method === "GET") { response.statusCode = 404; return response.end(); }
      const body = JSON.parse(raw || "{}") as ChatRequest;
      const last = text(body.messages?.at(-1)?.content);
      if (!body.stream) {
        // The Knowledge Base's own answer calls (Ask's code): pick the passage's quote, then confirm it.
        const content = last.startsWith("Answer by selecting source quotes") ? JSON.stringify({ parts: [{ source: 1, quote }] })
          : last.startsWith("Independently verify proposed answers") ? JSON.stringify({ supported: [true] }) : "{}";
        response.setHeader("content-type", "application/json");
        return response.end(JSON.stringify({ id: "c1", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] }));
      }
      // The agent's chat turn: call knowledge_base once, then answer from what it returned.
      turnRequests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (mode === "direct") return response.end(frame({ content: `Within 28 days (from the message: ${last.includes(quote) ? "quote present" : "quote missing"})` }, "stop") + "data: [DONE]\n\n");
      const tool = body.tools?.map(({ function: { name } }) => name).find((name) => name.endsWith("knowledge_base"));
      const result = body.messages?.find(({ role }) => role === "tool");
      if (result) return response.end(frame({ content: `Within 28 days, per ${FILE}, page 3. Tool said: ${toolText(result.content)}` }, "stop") + "data: [DONE]\n\n");
      if (tool) {
        const call = { index: 0, id: "kb-call", type: "function", function: { name: tool, arguments: JSON.stringify({ question }) } };
        return response.end(frame({ tool_calls: [call] }, "tool_calls") + "data: [DONE]\n\n");
      }
      response.end(frame({ content: "I have no Knowledge Base tool." }, "stop") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  modelUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
  fixture = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, OMB_AGENTS_TOOL_BRIDGE: "0" });
}, 90_000);

afterAll(async () => {
  await fixture?.close();
  await new Promise((resolve) => model?.close(resolve));
});

async function api<T = any>(method: string, path: string, status: number, data?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  const body = await response.json();
  expect(response.status, `${method} ${path}: ${JSON.stringify(body)}`).toBe(status);
  return body as T;
}

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 45_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(value).slice(0, 2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function policiesBot(name: string, modelSelection?: { instanceId: string; model: string }) {
  const local = modelSelection ?? { instanceId: (await api<{ instanceId: string }>("POST", "/api/instances/openai-compat", 201, {
    displayName: `Local model for ${name}`, url: modelUrl, key: "local-test-key", models: ["local-test"] })).instanceId, model: "local-test" };
  const { bot } = await api<{ bot: { id: string; threadId: string; activeTaskId?: string } }>("POST", "/api/bots", 201, { name, modelSelection: local });
  const uploaded = await fetch(`${fixture.info.url}/api/bots/${bot.id}/knowledge/pdf?name=${encodeURIComponent(FILE)}`, {
    method: "POST", headers: { "content-type": "application/pdf" }, body: Buffer.from(pdf) });
  expect(uploaded.status, await uploaded.clone().text()).toBe(200);
  const view = await uploaded.json() as KnowledgeBaseView;
  return { bot, threadId: bot.activeTaskId ?? bot.threadId, documentId: view.documents[0]!.id };
}

const messages = async (threadId: string) => (await api<{ messages: Array<Record<string, any>> }>("GET", `/api/threads/${threadId}/messages?limit=100`, 200)).messages;

it("answers in chat from the agent's own PDF, citing the file and page, and shows a source that opens the original", async () => {
  const { bot, documentId } = await policiesBot("Clinic Policies");
  const { threadId } = await api<{ threadId: string }>("POST", `/api/bots/${bot.id}/messages`, 202, { text: question });
  const thread = await until(() => messages(threadId), (rows) => rows.some((row) => row.role === "bot" && row.kind === "text" && /28 days/.test(row.text ?? "")), "the answer");

  const offered = turnRequests.flatMap(({ tools }) => (tools ?? []).map(({ function: { name } }) => name));
  expect(offered.some((name) => name.endsWith("knowledge_base")), "the tool is mounted for an agent with a Knowledge Base on a local model").toBe(true);
  const reply = thread.findLast((row) => row.role === "bot" && row.kind === "text")!;
  expect(reply.text).toContain(`"${quote}" (${FILE}, page 3)`);

  const card = thread.find((row) => row.knowledgeAnswer);
  expect(card).toMatchObject({ role: "bot", kind: "activity", tool: { name: "knowledge_base", ok: true } });
  const answer = card!.knowledgeAnswer as { botId: string; answer: KnowledgeAnswer };
  expect(answer.botId).toBe(bot.id);
  const source = answer.answer.parts[0]!.source!;
  expect(source).toMatchObject({ id: documentId, name: FILE, quote, context: quote, page: 3, revision: expect.stringMatching(/^[a-f\d]{64}$/) });
  expect(thread.indexOf(card!), "the sources come before the reply that cites them").toBeLessThan(thread.indexOf(reply));

  const original = await fetch(`${fixture.info.url}/api/bots/${bot.id}/knowledge/${source.id}/original?revision=${source.revision}`);
  expect([original.status, original.headers.get("content-type")]).toEqual([200, "application/pdf"]);
  expect(Buffer.from(await original.arrayBuffer())).toEqual(Buffer.from(pdf));
}, 120_000);

it("answers the person's message from the Knowledge Base before the turn, so the sources show even when the model never calls the tool", async () => {
  mode = "direct";
  try {
    const { bot } = await policiesBot("Policies without tool calls");
    const { threadId } = await api<{ threadId: string }>("POST", `/api/bots/${bot.id}/messages`, 202, { text: question });
    const thread = await until(() => messages(threadId), (rows) => rows.some((row) => row.role === "bot" && row.kind === "text" && /quote (present|missing)/.test(row.text ?? "")), "the answer");
    const card = thread.find((row) => row.knowledgeAnswer);
    expect(card, "the sources row comes from the answer found before the turn").toMatchObject({ role: "bot", kind: "activity", tool: { name: "knowledge_base", ok: true } });
    expect((card!.knowledgeAnswer as { answer: KnowledgeAnswer }).answer.parts[0]!.source).toMatchObject({ name: FILE, quote, page: 3 });
    const reply = thread.findLast((row) => row.role === "bot" && row.kind === "text")!;
    expect(reply.text).toContain("quote present");
    expect(thread.indexOf(card!), "the sources come before the reply").toBeLessThan(thread.indexOf(reply));
    const turn = turnRequests.at(-1)!;
    expect(turn.messages?.some(({ role }) => role === "tool"), "no tool call was made").toBe(false);
    const asked = text(turn.messages?.findLast(({ role }) => role === "user")?.content);
    expect(asked).toContain(`"${quote}" (${FILE}, page 3)`);
    expect(asked).toContain("before this turn");
    expect(asked).toContain(question);
  } finally {
    mode = "tool";
  }
}, 120_000);

it("checks the switch, the engine and a hand-off on every call", async () => {
  const { bot, threadId } = await policiesBot("Policies route");
  const mint = async (depth: number) => (await api<{ token: string }>("POST", "/api/testing/internal-capability", 201, { botId: bot.id, threadId, depth }, { "x-openmausbot-test-capability": CAPABILITY_KEY })).token;
  const ask = (token: string, status: number) => api<{ text?: string; error?: string }>("POST", "/api/internal/knowledge/base", status, { question }, { authorization: `Bearer ${token}` });

  expect((await ask(await mint(0), 200)).text).toContain(`"${quote}" (${FILE}, page 3)`);
  // Handed over (depth 1) with no hand-off on record: who the answer goes back to can't be told, so nothing is read.
  expect((await ask(await mint(1), 403)).error).toBe(KNOWLEDGE_BASE_CHAIN_UNKNOWN);
  await api("PUT", `/api/bots/${bot.id}/knowledge/enabled`, 200, { enabled: false });
  expect((await ask(await mint(0), 403)).error).toBe(KNOWLEDGE_BASE_NOT_READY);
  await api("PUT", `/api/bots/${bot.id}/knowledge/enabled`, 200, { enabled: true });

  // The same files on a hosted engine: the default policy keeps Knowledge Base text on this computer.
  const hosted = await policiesBot("Hosted policies", { instanceId: "claude", model: "claude-sonnet-5" });
  const token = (await api<{ token: string }>("POST", "/api/testing/internal-capability", 201, { botId: hosted.bot.id, threadId: hosted.threadId }, { "x-openmausbot-test-capability": CAPABILITY_KEY })).token;
  expect(await api("POST", "/api/internal/knowledge/base", 403, { question }, { authorization: `Bearer ${token}` })).toMatchObject({ code: "knowledge_model_not_allowed" });
  expect((await messages(threadId)).filter((row) => row.knowledgeAnswer), "only the answered call showed sources").toHaveLength(1);
}, 120_000);
