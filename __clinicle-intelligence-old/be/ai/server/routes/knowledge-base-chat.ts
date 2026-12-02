// The internal call behind the knowledge_base tool: an agent answering from its own Knowledge Base in a conversation.
// Runs inside index.ts's /api/internal/ block, after the capability bearer is checked; the agent is the capability's.
// The answer is Ask's (routes/bot-knowledge.ts createBotKnowledge().chat): the same ranking, quote checks, masking,
// data-protection decision and guard. The tool list is not permission: everything is checked again here on every call.
//
// Handed-over work (the Chief of Staff or another agent asked this one) may use it, unlike the Data Room's
// knowledge_search: these files were given to this agent to answer from, and answering its teammates is what it is for.
// But the answer goes back into the conversation of every agent up the hand-off, and so to their models. So each of
// them must be allowed to receive Knowledge Base text under the data-protection policy (`knowledgeBase.allow`), the
// same check this agent's own engine passes; one that may not is named in the refusal. When the chain can't be read
// from the harness's records, it is refused. The answer is de-identified when any of those models is hosted.
import type { ServerResponse } from "node:http";
import { z } from "zod";

import type { KnowledgeAnswer, KnowledgeSource } from "../../shared/knowledge-base.ts";
import type { Decision } from "../data-protection/guard.ts";
import type { json as sendJson } from "../harness/http.ts";
import { searchableName } from "../knowledge-base/privacy.ts";
import { KNOWLEDGE_BASE_PATH } from "../drivers/agents-knowledge-tool.ts";
import type { KnowledgeBaseChat } from "./bot-knowledge.ts";
import { MODEL_NOT_ALLOWED } from "./bot-knowledge.ts";
import { PASS } from "./table.ts";

export const KNOWLEDGE_BASE_NOT_READY = "This agent's Knowledge Base is switched off or has no files.";
export const KNOWLEDGE_BASE_OUTSIDE = "The Knowledge Base isn't read for work that came in from outside (a webhook or an app event).";
export const KNOWLEDGE_BASE_CHAIN_UNKNOWN = "This work was handed over, and who it goes back to can't be told, so the Knowledge Base isn't read for it. Ask this agent directly.";
export const KNOWLEDGE_BASE_NOT_FOUND = "The Knowledge Base has no passage that answers this. Tell the person so, and do not answer from memory.";
export const knowledgeBaseHandedToRefused = (name: string) =>
  `This answer would go back to ${name}, whose model the data-protection settings don't allow to receive Knowledge Base text. Ask this agent directly, or ask the person responsible for data protection.`;
/** The same cap as every agents tool result (drivers/agents-result.ts). */
export const KNOWLEDGE_BASE_RESULT_MAX = 24_000;
const input = z.object({ question: z.string().trim().min(1).max(2000) }).strict();

/** One agent the answer goes back to, nearest first. */
export interface KnowledgeRecipient { botId: string; threadId: string; name: string }

export interface KnowledgeBaseChatDeps {
  chat: KnowledgeBaseChat;
  /** A webhook or app event drove this conversation: its Knowledge Base is not read for what came in from outside. */
  outside(threadId: string): boolean;
  /** The data-protection decision for Knowledge Base text reaching the engine and model this conversation's turn runs
   * on; null (refused) when they can't be known. `audited` writes the outbound audit row. */
  verdict(botId: string, threadId: string, audited: boolean): Decision | null;
  /** Shows the answer's sources in the conversation, as Ask shows them. */
  show(botId: string, threadId: string, answer: KnowledgeAnswer): void;
}

export interface KnowledgeBaseChatContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  botId: string;
  threadId: string;
  readBody: () => Promise<unknown>;
  /** Another agent handed this work over (a delegation, a peer ask, a room hand-off, a conversation it opened). */
  handedOver: () => boolean;
  /** For handed-over work, every agent up the hand-off, nearest first; null when it can't be read. */
  handedFrom: () => KnowledgeRecipient[] | null;
  /** The turn is still the conversation's running one. */
  active: () => boolean;
}

const citation = (source: KnowledgeSource, hosted: boolean) =>
  `${searchableName(source.name, hosted)}, ${source.page !== undefined ? `page ${source.page}` : `passage ${source.passage}`}`;

/** The tool's text: each part's quote and where it is, nothing the model has to work out, and no instructions from the
 * files. Names are masked as the quotes are. */
export function knowledgeAnswerText(answer: KnowledgeAnswer, hosted: boolean): string {
  if (!answer.parts.some(({ source }) => source)) return KNOWLEDGE_BASE_NOT_FOUND;
  const lines = ["Quotes from your Knowledge Base, shown to the person as sources they can open. Answer from these only, and cite each as given in parentheses."];
  answer.parts.forEach(({ question, source, conflict }, index) => {
    lines.push("", `[${index + 1}] ${question}`);
    if (!source) {
      lines.push("Not found in the Knowledge Base: say so.");
      return;
    }
    lines.push(`"${source.quote}" (${citation(source, hosted)})`);
    if (conflict) lines.push(`Another file says differently; give both: "${conflict.quote}" (${citation(conflict, hosted)})`);
  });
  return lines.join("\n").slice(0, KNOWLEDGE_BASE_RESULT_MAX);
}

export function createKnowledgeBaseChatRoutes(deps: KnowledgeBaseChatDeps) {
  return async (ctx: KnowledgeBaseChatContext): Promise<typeof PASS | void> => {
    if (ctx.method !== "POST" || ctx.path !== KNOWLEDGE_BASE_PATH) return PASS;
    const { botId, threadId } = ctx;
    if (!deps.chat.ready(botId)) return void ctx.json(ctx.res, 403, { error: KNOWLEDGE_BASE_NOT_READY });
    if (deps.outside(threadId)) return void ctx.json(ctx.res, 403, { error: KNOWLEDGE_BASE_OUTSIDE });
    const parsed = input.safeParse(await ctx.readBody());
    if (!parsed.success) return void ctx.json(ctx.res, 400, { error: "Give a question of 1 to 2000 characters." });
    const own = deps.verdict(botId, threadId, true);
    if (!own?.allowed) return void ctx.json(ctx.res, 403, MODEL_NOT_ALLOWED);
    let hostedReader = false;
    if (ctx.handedOver()) {
      const recipients = ctx.handedFrom();
      if (!recipients?.length) return void ctx.json(ctx.res, 403, { error: KNOWLEDGE_BASE_CHAIN_UNKNOWN });
      for (const recipient of recipients) {
        const decision = deps.verdict(recipient.botId, recipient.threadId, true);
        if (!decision?.allowed) return void ctx.json(ctx.res, 403, { error: knowledgeBaseHandedToRefused(recipient.name) });
        if (decision.destination.kind !== "local") hostedReader = true;
      }
    }
    const refused = { error: KNOWLEDGE_BASE_NOT_READY };
    const cancel = new AbortController();
    const abort = () => cancel.abort();
    ctx.res.once("close", abort);
    try {
      const outcome = await deps.chat.ask(botId, parsed.data.question, {
        // The turn, the switch, the files and this agent's own engine, re-read before every model call.
        allowed: () => ctx.active() && deps.chat.ready(botId) && deps.verdict(botId, threadId, false)?.allowed === true,
        refused, signal: cancel.signal, hostedReader,
      });
      if (!outcome) return;
      if (!outcome.ok) return void ctx.json(ctx.res, outcome.status, { error: outcome.body.error });
      if (outcome.answer.parts.some(({ source }) => source)) deps.show(botId, threadId, outcome.answer);
      return void ctx.json(ctx.res, 200, { text: knowledgeAnswerText(outcome.answer, outcome.hosted) });
    } finally {
      ctx.res.off("close", abort);
    }
  };
}
