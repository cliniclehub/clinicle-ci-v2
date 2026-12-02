// Runs the Node server's own chief router (chief-router/router.ts) and what it is built on over the cases
// test_router_parity.py sends: every routed question with the model calls it made, each answered by the case's scripted
// model, and the token, clause, decision, privacy and CJK functions over the same texts.
import { readFileSync } from "node:fs";

import { cjkTokenParts, hasCjk } from "../../../ai/server/cjk-search.ts";
import { listItems } from "../../../ai/server/chief-router/clauses.ts";
import type { RouteCandidate, RouteDecision, RouteHabits, RouteHistoryEntry } from "../../../ai/server/chief-router/contract.ts";
import { looksLikeQuestion, plannedHandoffs } from "../../../ai/server/chief-router/decision.ts";
import { routeQuestion } from "../../../ai/server/chief-router/router.ts";
import { normalizeRoutingQuestion, questionParts, routingTerms, searchKey, searchTerms, stem, stems, terms } from "../../../ai/server/chief-router/tokens.ts";
import { InvalidKnowledgeReply } from "../../../ai/server/knowledge-base/answer.ts";
import { knowledgeModelText, searchableText } from "../../../ai/server/knowledge-base/privacy.ts";
import { reply, type Policy } from "./scripted_model.ts";

interface Route {
  question: string;
  candidates: RouteCandidate[];
  history: RouteHistoryEntry[];
  habits?: { rules: RouteHabits["rules"]; priors: [string, [string, number][]][] };
  notes?: string;
  policy: Policy;
}

interface Request { routes: Route[]; texts: string[]; logs: number[] }

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const signal = new AbortController().signal;
const routes: { prompts: [string, number][]; decision: string; handoffs: string | null }[] = [];
for (const route of request.routes) {
  const prompts: [string, number][] = [];
  const generate = async (prompt: string, maxOutputTokens: number) => {
    prompts.push([prompt, maxOutputTokens]);
    return reply(route.policy, prompt, prompts.length - 1);
  };
  const habits: RouteHabits | undefined = route.habits && {
    rules: route.habits.rules, priors: new Map(route.habits.priors.map(([term, bots]) => [term, new Map(bots)])),
  };
  let decision: RouteDecision | undefined;
  let error = "";
  try {
    decision = await routeQuestion({ question: route.question, candidates: route.candidates, history: route.history, generate, signal, habits, notes: route.notes });
  } catch (thrown) {
    error = thrown instanceof InvalidKnowledgeReply ? "InvalidKnowledgeReply" : `threw ${String(thrown)}`;
  }
  routes.push({
    prompts, decision: decision ? JSON.stringify(decision) : error,
    handoffs: decision ? JSON.stringify(plannedHandoffs(decision, route.question)) : null,
  });
}

const texts = request.texts.map((text) => {
  const words = terms(text);
  return JSON.stringify({
    terms: words, searchKeys: words.map(searchKey), stems: words.map(stem), searchTerms: searchTerms(text),
    stemSet: [...stems(text)].sort(), routingTerms: routingTerms(text), normalized: normalizeRoutingQuestion(text),
    parts: questionParts(text), model: knowledgeModelText(text), searchable: searchableText(text), plain: searchableText(text, false),
    list: listItems(text), question: looksLikeQuestion(text), cjk: hasCjk(text), cjkParts: searchTerms(text).map(cjkTokenParts),
  });
});

process.stdout.write(JSON.stringify({ routes, texts, logs: request.logs.map((x) => Math.log(x)) }));
