// The internal call behind the knowledge_search tool. Runs inside index.ts's /api/internal/ block, after the capability
// bearer is checked; the agent is the capability's. The tool list is not permission: the grant and the data-protection
// policy are checked again here on every call, and the grant again after the search.
import type { ServerResponse } from "node:http";
import { z } from "zod";

import type { KnowledgeAnswer } from "../../shared/knowledge-base.ts";
import { HOSTED_MASKING, LOCAL_MASKING, type Masking } from "../knowledge-base/answer.ts";
import { searchableName, searchableText } from "../knowledge-base/privacy.ts";
import type { DataRoomHit, DataRoomSearchOptions } from "../data-room/sync.ts";
import type { Decision } from "../data-protection/guard.ts";
import type { json as sendJson } from "../harness/http.ts";
import type { ToolRefusal } from "../permissions/tool-words.ts";
import { MODEL_NOT_ALLOWED } from "./bot-knowledge.ts";
import { PASS } from "./table.ts";

const SEARCH = "/api/internal/knowledge/search";
export const KNOWLEDGE_NOT_GRANTED = "This agent hasn't been given the Data Room.";
export const KNOWLEDGE_OUTSIDE = "The Data Room isn't searched for work that came in from outside (a webhook or an app event).";
export const KNOWLEDGE_HANDED_OVER = "The Data Room is searched only for a person's own request to this agent, not for work another agent handed over.";
export const KNOWLEDGE_NO_HITS = "No passages in the Data Room matched. Try other words.";
/** The same cap as every agents tool result (drivers/agents-result.ts). */
export const KNOWLEDGE_RESULT_MAX = 24_000;
const SEARCH_TIMEOUT_MS = 30_000;
const input = z.object({ query: z.string().trim().min(1).max(2000), limit: z.number().int().min(1).max(8).default(5) }).strict();

type SearchOptions = Pick<DataRoomSearchOptions, "namedIn" | "requireNamed"> & { limit: number };

export interface KnowledgeSearchDeps {
  /** Reads the live agent each call: true while it holds the Data Room and the Data Room is set up. */
  granted(botId: string): boolean;
  /** A webhook or app event drove this conversation: the Data Room is not read for what came in from outside. */
  outside(threadId: string): boolean;
  /** The data-protection decision for the engine running this conversation's turn; writes an audit row. Null: refused. */
  authorize(botId: string, threadId: string): Decision | null;
  search(query: string, options: SearchOptions & { masking: Masking; signal: AbortSignal }): DataRoomHit[];
  show?(botId: string, threadId: string, answer: KnowledgeAnswer, generation: string | undefined): void;
  /** A clinic server several people sign in to: results are de-identified even for a model on this computer (D7). */
  alwaysDeidentify?(): boolean;
  /** bots.use on the turn's own bot for the person the turn acts for (roles-and-access S-5, §B-3.8), asked first. */
  toolRefusal?: ToolRefusal;
}

export interface KnowledgeSearchContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  botId: string;
  threadId: string;
  generation?: string;
  readBody: () => Promise<unknown>;
  /** Another agent handed this work over (a delegation, a peer ask, a room hand-off, a conversation it opened). */
  handedOver: () => boolean;
  active?: () => boolean;
  question?: () => string | undefined;
}

type SearchTurn = Pick<KnowledgeSearchContext, "botId" | "threadId" | "generation" | "handedOver" | "active">;
type SearchResult = { refusal: { error: string; code?: string } } | { text: string; hasHits: boolean; ambiguous?: true };

export function searchDataRoom(deps: KnowledgeSearchDeps, turn: SearchTurn, query: string, options: SearchOptions): SearchResult {
  const { botId, threadId, generation } = turn;
  const denied = deps.toolRefusal?.({ threadId, ...(generation ? { generation } : {}) }, "bots.use", { kind: "bot", id: botId });
  if (denied) return { refusal: { error: denied } };
  if (!deps.granted(botId) || turn.active?.() === false) return { refusal: { error: KNOWLEDGE_NOT_GRANTED } };
  if (deps.outside(threadId)) return { refusal: { error: KNOWLEDGE_OUTSIDE } };
  if (turn.handedOver()) return { refusal: { error: KNOWLEDGE_HANDED_OVER } };
  const decision = deps.authorize(botId, threadId);
  if (!decision?.allowed) return { refusal: MODEL_NOT_ALLOWED };
  const hosted = deps.alwaysDeidentify?.() === true || decision.destination.kind !== "local";
  const hits = deps.search(query, { ...options, masking: hosted ? HOSTED_MASKING : LOCAL_MASKING, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  if (!deps.granted(botId) || turn.active?.() === false) return { refusal: { error: KNOWLEDGE_NOT_GRANTED } };

  const ambiguous = hits.some(({ ambiguousName }) => ambiguousName);
  const parts: KnowledgeAnswer["parts"] = [];
  let text = "";
  for (const hit of hits) {
    const name = searchableName(hit.name, hosted);
    const page = hit.page !== undefined ? `, page ${hit.page}` : "";
    const location = hit.location && searchableName(hit.location, hosted);
    const path = location ? ` (${location})` : "";
    const separator = text ? "\n\n" : "";
    const label = `[${parts.length + 1}] ${name}${page}${path} (modified ${hit.modifiedTime})\n${hit.link}\n`;
    const room = KNOWLEDGE_RESULT_MAX - text.length - separator.length - label.length;
    if (room <= 0) break;
    const quote = searchableText(hit.text, hosted).slice(0, Math.min(room, 4000)).trimEnd();
    if (!quote) continue;
    text += separator + label + quote;
    parts.push({ question: "", source: { id: hit.documentId, name, passage: hit.passage, quote, link: hit.link, ...(location ? { location } : {}),
      ...(hit.page !== undefined && hit.revision ? { page: hit.page, revision: hit.revision } : {}) } });
  }
  if (!parts.length) return { text: KNOWLEDGE_NO_HITS, hasHits: false };
  deps.show?.(botId, threadId, { parts }, generation);
  if (ambiguous) {
    return { text: "More than one file has this name. Ask the person which original file link they mean before drawing conclusions from it.", hasHits: true, ambiguous: true };
  }
  return { text, hasHits: true };
}

export function createKnowledgeSearchRoutes(deps: KnowledgeSearchDeps) {
  return async (ctx: KnowledgeSearchContext): Promise<typeof PASS | void> => {
    if (ctx.method !== "POST" || ctx.path !== SEARCH) return PASS;
    const parsed = input.safeParse(await ctx.readBody());
    if (!parsed.success) return void ctx.json(ctx.res, 400, { error: "Give a query of 1 to 2000 characters, and optionally a limit from 1 to 8." });
    const { query, limit } = parsed.data;
    const namedIn = ctx.question?.();
    const result = searchDataRoom(deps, ctx, query, { limit, ...(namedIn ? { namedIn } : {}) });
    if ("refusal" in result) return void ctx.json(ctx.res, 403, result.refusal);
    return void ctx.json(ctx.res, 200, { text: result.text });
  };
}
