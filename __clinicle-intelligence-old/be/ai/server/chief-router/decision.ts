// What the Chief's harness does with a routing decision: which teammates get which words, and in which mode.
import type { RouteDecision } from "./contract.ts";
import { ROUTER } from "./router.ts";

export interface PlannedHandoff {
  botIds: string[];
  message: string;
  /** A question the teammate answers from what it knows; otherwise work it does with its own tools. */
  consult: boolean;
  /** When a list gives each teammate its own clauses: that teammate's words instead of `message`. */
  briefs?: Record<string, string>;
}

const QUESTION_MARK = /[?؟]\s*$/u;
const QUESTION_WORD = /^\s*(?:¿\s*)?(?:what|which|who|whom|whose|when|where|how|why|is|are|was|were|does|do|did|can|could|may|might|must|will|would|should|qué|cuál|quién|cuándo|dónde|cómo|por qué|cuánto|cuánta|cuántos|cuántas|هل|من|متى|كم|كيف|ماذا|ما|أين|لماذا)(?!\p{L})/iu;

/** A question is consulted; an instruction ("book an appointment for…") is work. */
export function looksLikeQuestion(text: string): boolean {
  const line = text.trim();
  return QUESTION_MARK.test(line) || QUESTION_WORD.test(line);
}

/** `single`: one hand-off. `parts`: one hand-off per routed bot, with its parts joined; unrouted parts stay with the
 * Chief's own resume turn, whose brief quotes the whole request. `choose`: every bot whose subject the line names
 * (at most `ROUTER.fanOut`) is consulted in one call, so the person gets each answer instead of a question back. `none`: nothing, the Chief's model turn runs as before. */
export function plannedHandoffs(decision: RouteDecision, question: string): PlannedHandoff[] {
  switch (decision.kind) {
    case "single":
      return [{ botIds: [decision.botId], message: question, consult: looksLikeQuestion(question) }];
    case "parts": {
      const byBot = new Map<string, string[]>();
      for (const { question: part, botId } of decision.parts) {
        if (!botId) continue;
        byBot.set(botId, [...(byBot.get(botId) ?? []), part]);
      }
      return [...byBot].map(([botId, parts]) => {
        const message = parts.join(" ");
        return { botIds: [botId], message, consult: parts.every(looksLikeQuestion) };
      });
    }
    case "choose": {
      const botIds = decision.botIds.slice(0, ROUTER.fanOut);
      if (!botIds.length) return [];
      const briefs = Object.fromEntries((decision.clauses ?? []).filter(({ botId }) => botIds.includes(botId)).map(({ botId, text }) => [botId, text]));
      return [{ botIds, message: question, consult: true, ...(Object.keys(briefs).length ? { briefs } : {}) }];
    }
    case "none":
      return [];
  }
}
