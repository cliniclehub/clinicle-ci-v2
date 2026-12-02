import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { KnowledgeAnswer } from "../../shared/knowledge-base.ts";
import type { Decision } from "../data-protection/guard.ts";
import { MODEL_NOT_ALLOWED, type AnswerOutcome, type KnowledgeBaseChat } from "./bot-knowledge.ts";
import {
  createKnowledgeBaseChatRoutes, knowledgeAnswerText, knowledgeBaseHandedToRefused, KNOWLEDGE_BASE_CHAIN_UNKNOWN, KNOWLEDGE_BASE_NOT_FOUND,
  KNOWLEDGE_BASE_NOT_READY, KNOWLEDGE_BASE_OUTSIDE, type KnowledgeBaseChatDeps, type KnowledgeRecipient,
} from "./knowledge-base-chat.ts";
import { PASS } from "./table.ts";

const local: Decision = { allowed: true, destination: { kind: "local", engine: "llama" } };
const hosted: Decision = { allowed: true, destination: { kind: "hosted", engine: "claude" } };
const refusedHosted: Decision = { allowed: false, destination: { kind: "hosted", engine: "claude" }, reason: "local-only" };
const vialQuote = "Multi-dose vials should be dated when they are first opened and discarded within 28 days unless the manufacturer specifies a different date.";
const vials: KnowledgeAnswer = {
  status: "answered",
  parts: [{ question: "How long can we keep using an opened multi-dose vial?", source: {
    id: "a".repeat(64), name: "cdc-outpatient-infection-prevention-guide.pdf", passage: 40, quote: vialQuote, context: vialQuote, page: 33, revision: "b".repeat(64),
  } }],
};
const nothing: KnowledgeAnswer = { status: "none", parts: [{ question: "What is the parking policy?", source: null }] };

function run(options: {
  deps?: Partial<KnowledgeBaseChatDeps>; outcome?: AnswerOutcome | null; body?: unknown; path?: string;
  handedOver?: boolean; handedFrom?: KnowledgeRecipient[] | null; active?: () => boolean;
} = {}) {
  const ask = vi.fn<KnowledgeBaseChat["ask"]>(async () => options.outcome === undefined ? { ok: true, answer: vials, hosted: false } : options.outcome);
  const chat: KnowledgeBaseChat = { ready: vi.fn(() => true), ask };
  const deps: KnowledgeBaseChatDeps = { chat, outside: () => false, verdict: vi.fn(() => local), show: vi.fn(), ...options.deps };
  const sent: Array<{ status: number; body: any }> = [];
  const result = createKnowledgeBaseChatRoutes(deps)({
    method: "POST", path: options.path ?? "/api/internal/knowledge/base", res: new EventEmitter() as unknown as ServerResponse,
    botId: "policies", threadId: "t-policies", readBody: async () => options.body ?? { question: "How long can we keep using an opened multi-dose vial?" },
    handedOver: () => options.handedOver ?? false, handedFrom: () => options.handedFrom === undefined ? [] : options.handedFrom,
    active: options.active ?? (() => true),
    json: ((_res: unknown, status: number, payload: unknown) => { sent.push({ status, body: payload }); }) as never,
  });
  return { deps, ask, sent, result };
}

describe("POST /api/internal/knowledge/base", () => {
  it("passes other paths on", async () => {
    expect(await run({ path: "/api/internal/knowledge/search" }).result).toBe(PASS);
  });

  it("answers from the agent's own files with each quote's file and page, and shows the sources in the conversation", async () => {
    const { deps, ask, sent, result } = run();
    await result;
    expect(sent[0]!.status).toBe(200);
    expect(sent[0]!.body.text).toContain(`"${vialQuote}" (cdc-outpatient-infection-prevention-guide.pdf, page 33)`);
    expect(deps.show).toHaveBeenCalledWith("policies", "t-policies", vials);
    expect(ask).toHaveBeenCalledWith("policies", "How long can we keep using an opened multi-dose vial?", expect.objectContaining({ hostedReader: false }));
    expect(deps.verdict).toHaveBeenCalledWith("policies", "t-policies", true);
  });

  it("says plainly when nothing answers it, and shows no sources", async () => {
    const { deps, sent, result } = run({ outcome: { ok: true, answer: nothing, hosted: false } });
    await result;
    expect(sent).toEqual([{ status: 200, body: { text: KNOWLEDGE_BASE_NOT_FOUND } }]);
    expect(deps.show).not.toHaveBeenCalled();
  });

  it("refuses before answering when the Knowledge Base is off or empty, the work came from outside, or the engine may not read it", async () => {
    const off = run({ deps: { chat: { ready: () => false, ask: vi.fn() } } });
    await off.result;
    expect(off.sent).toEqual([{ status: 403, body: { error: KNOWLEDGE_BASE_NOT_READY } }]);
    const outside = run({ deps: { outside: () => true } });
    await outside.result;
    expect(outside.sent).toEqual([{ status: 403, body: { error: KNOWLEDGE_BASE_OUTSIDE } }]);
    const hostedEngine = run({ deps: { verdict: () => refusedHosted } });
    await hostedEngine.result;
    expect(hostedEngine.sent).toEqual([{ status: 403, body: MODEL_NOT_ALLOWED }]);
    const unknownEngine = run({ deps: { verdict: () => null } });
    await unknownEngine.result;
    expect(unknownEngine.sent).toEqual([{ status: 403, body: MODEL_NOT_ALLOWED }]);
    for (const refused of [off, outside, hostedEngine, unknownEngine]) expect(refused.ask).not.toHaveBeenCalled();
    const empty = run({ body: { question: " " } });
    await empty.result;
    expect(empty.sent[0]!.status).toBe(400);
  });

  it("answers handed-over work when every agent the answer goes back to may receive Knowledge Base text", async () => {
    const chief = { botId: "chief", threadId: "t-chief", name: "Clinicle Intelligence" };
    const verdict = vi.fn(() => local);
    const { ask, sent, result } = run({ handedOver: true, handedFrom: [chief], deps: { verdict } });
    await result;
    expect(sent[0]!.status).toBe(200);
    expect(verdict).toHaveBeenCalledWith("chief", "t-chief", true);
    expect(ask.mock.calls[0]![2].hostedReader).toBe(false);
  });

  it("de-identifies the answer when an agent up the hand-off runs on an allowed hosted model", async () => {
    const chief = { botId: "chief", threadId: "t-chief", name: "Clinicle Intelligence" };
    const verdict = vi.fn((botId: string) => botId === "chief" ? hosted : local);
    const { ask, result } = run({ handedOver: true, handedFrom: [chief], deps: { verdict } });
    await result;
    expect(ask.mock.calls[0]![2].hostedReader).toBe(true);
  });

  it("refuses handed-over work naming the agent whose model may not receive it, or when the hand-off can't be read", async () => {
    const chief = { botId: "chief", threadId: "t-chief", name: "Clinicle Intelligence" };
    const lead = { botId: "lead", threadId: "t-lead", name: "Ops Lead" };
    const refused = run({ handedOver: true, handedFrom: [lead, chief], deps: { verdict: vi.fn((botId: string) => botId === "chief" ? refusedHosted : local) } });
    await refused.result;
    expect(refused.sent).toEqual([{ status: 403, body: { error: knowledgeBaseHandedToRefused("Clinicle Intelligence") } }]);
    expect(refused.ask).not.toHaveBeenCalled();
    for (const chain of [null, []]) {
      const unknown = run({ handedOver: true, handedFrom: chain });
      await unknown.result;
      expect(unknown.sent).toEqual([{ status: 403, body: { error: KNOWLEDGE_BASE_CHAIN_UNKNOWN } }]);
      expect(unknown.ask).not.toHaveBeenCalled();
    }
  });

  it("passes Ask's refusal on in its words, and keeps checking the turn, the switch and the engine while it answers", async () => {
    const busy = run({ outcome: { ok: false, status: 409, body: { error: "This Knowledge Base is answering a question. Try again when it finishes." } } });
    await busy.result;
    expect(busy.sent).toEqual([{ status: 409, body: { error: "This Knowledge Base is answering a question. Try again when it finishes." } }]);
    const active = vi.fn(() => true);
    const verdict = vi.fn((): Decision => local);
    const live = run({ active, deps: { verdict } });
    await live.result;
    const allowed = live.ask.mock.calls[0]![2].allowed;
    expect(allowed()).toBe(true);
    active.mockReturnValue(false);
    expect(allowed(), "the turn ended").toBe(false);
    active.mockReturnValue(true);
    verdict.mockReturnValue(refusedHosted);
    expect(allowed(), "the engine changed").toBe(false);
  });

  it("sends nothing when the agent went away while it answered", async () => {
    const gone = run({ outcome: null });
    expect(await gone.result).toBeUndefined();
    expect(gone.sent).toEqual([]);
  });
});

describe("the knowledge_base tool's text", () => {
  it("masks file names as the quotes are when a hosted model reads it, and names a conflicting second source", () => {
    const conflict: KnowledgeAnswer = { status: "conflict", parts: [{ question: "Notice?", source: { id: "1", name: "Leave.txt", passage: 2, quote: "5 days." },
      conflict: { id: "2", name: "Leave v2.txt", passage: 1, quote: "7 days." } }] };
    const text = knowledgeAnswerText(conflict, false);
    expect(text).toContain(`"5 days." (Leave.txt, passage 2)`);
    expect(text).toContain(`Another file says differently; give both: "7 days." (Leave v2.txt, passage 1)`);
    const named: KnowledgeAnswer = { parts: [{ question: "Q", source: { id: "1", name: "Patient: Layla Ahmed.txt", passage: 1, quote: "Q." } }] };
    expect(knowledgeAnswerText(named, true)).not.toContain("Layla");
  });
});
