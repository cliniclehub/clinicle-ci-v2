// A person's routing habits for the evaluation: what their Chief would learn, rules they would state, and habits built to
// mislead. The router may let habits settle a tie; it must never let them change a clear decision.
//
// Ported from V1 `be/ai/evals/routing/habits.ts` (PR #32/#33). V1's `withCards` gave each bot the terms of its Chief
// memory card; V2 has no Chief memory cards yet, so that helper is not ported.
import type { RouteCandidate, RouteHabits } from "../../server/chief-router/contract.ts";
import { routingTerms } from "../../server/chief-router/router.ts";
import type { RoutingCase } from "./score.ts";

type Weights = Map<string, Map<string, number>>;

function add(weights: Weights, term: string, botId: string, weight: number) {
  const bots = weights.get(term) ?? new Map<string, number>();
  bots.set(botId, (bots.get(botId) ?? 0) + weight);
  weights.set(term, bots);
}

const standalone = (cases: readonly RoutingCase[]) => cases.filter(({ history }) => !history?.length);

export function learnedHabits(cases: readonly RoutingCase[], times = 1): RouteHabits {
  const priors: Weights = new Map();
  for (const { question, expect } of standalone(cases)) {
    if (expect.kind !== "single") continue;
    for (const term of routingTerms(question)) add(priors, term, expect.botId, times);
  }
  return { rules: [], priors };
}

export function misleadingHabits(candidates: readonly RouteCandidate[], weight = 50): (item: RoutingCase) => RouteHabits {
  return ({ question, expect }) => {
    const named = new Set(expect.kind === "single" ? [expect.botId] : expect.kind === "choose" ? expect.botIds
      : expect.kind === "parts" ? expect.parts.flatMap(({ botId }) => botId ? [botId] : []) : []);
    const wrong = candidates.find(({ botId }) => !named.has(botId))!.botId;
    const priors: Weights = new Map();
    for (const term of routingTerms(question)) add(priors, term, wrong, weight);
    return { rules: [], priors };
  };
}

export function statedRules(botOf: (item: RoutingCase) => string | null): (item: RoutingCase) => RouteHabits {
  return (item) => {
    const botId = botOf(item);
    return { rules: botId ? [{ id: `rule-${item.id}`, terms: routingTerms(item.question).slice(0, 8), botId }] : [], priors: new Map() };
  };
}
