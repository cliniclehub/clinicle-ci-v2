import type { RouteDecision, RouteHistoryEntry } from "../../server/chief-router/contract.ts";

export interface ExpectedPart {
  question: string;
  botId: string | null;
}

export type ExpectedRoute =
  | { kind: "single"; botId: string; followUpTo?: number }
  | { kind: "parts"; parts: ExpectedPart[] }
  | { kind: "choose"; botIds: string[] }
  | { kind: "none" };

export interface RoutingCase {
  id: string;
  category: "paraphrase" | "abbreviation" | "arabic" | "spanish" | "compound" | "out-of-scope" | "near-tie" | "follow-up";
  question: string;
  history?: RouteHistoryEntry[];
  expect: ExpectedRoute;
}

export interface RoutingRow {
  id: string;
  category: RoutingCase["category"];
  expect: ExpectedRoute;
  decision: RouteDecision | { kind: "error"; error: string };
  correct: boolean;
  calls: number;
}

const sameSet = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && [...left].sort().join("\n") === [...right].sort().join("\n");

const partText = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim()
  .replace(/^(?:and|y|و)\s+/u, "").replace(/[\s?؟.!]+$/u, "");

export function attributedParts(expected: readonly ExpectedPart[], decision: RoutingRow["decision"]): number {
  if (decision.kind !== "parts") return 0;
  return expected.filter((part) => decision.parts.some(({ question, botId }) =>
    partText(question) === partText(part.question) && botId === part.botId)).length;
}

export function routedCorrectly(expected: ExpectedRoute, decision: RoutingRow["decision"]): boolean {
  switch (expected.kind) {
    case "single":
      return decision.kind === "single" && decision.botId === expected.botId && decision.followUpTo === expected.followUpTo;
    case "parts":
      return decision.kind === "parts" && decision.parts.length === expected.parts.length &&
        expected.parts.every((part, index) => partText(decision.parts[index]!.question) === partText(part.question) &&
          decision.parts[index]!.botId === part.botId);
    case "choose":
      return decision.kind === "choose" && sameSet(decision.botIds, expected.botIds);
    case "none":
      return decision.kind === "none";
  }
}

const rate = (hits: number, total: number) => total ? Number((hits / total).toFixed(3)) : null;

export function summarizeRouting(rows: readonly RoutingRow[]) {
  const count = (keep: (row: RoutingRow) => boolean) => rows.filter(keep).length;
  const abstain = rows.filter(({ expect }) => expect.kind === "none");
  const chose = rows.filter(({ decision }) => decision.kind === "choose");
  const categories = [...new Set(rows.map(({ category }) => category))];
  return {
    cases: rows.length,
    correct: count(({ correct }) => correct),
    accuracy: rate(count(({ correct }) => correct), rows.length),
    abstention: {
      expected: abstain.length,
      correct: abstain.filter(({ correct }) => correct).length,
      rate: rate(abstain.filter(({ correct }) => correct).length, abstain.length),
      wrongful: count(({ expect, decision }) => expect.kind !== "none" && decision.kind === "none"),
    },
    choose: {
      returned: chose.length,
      correct: chose.filter(({ correct }) => correct).length,
      precision: rate(chose.filter(({ correct }) => correct).length, chose.length),
      expected: count(({ expect }) => expect.kind === "choose"),
      offersExpectedBot: chose.filter(({ expect, decision }) =>
        expect.kind === "single" && decision.kind === "choose" && decision.botIds.includes(expect.botId)).length,
    },
    parts: {
      expected: rows.reduce((sum, { expect }) => sum + (expect.kind === "parts" ? expect.parts.length : 0), 0),
      attributed: rows.reduce((sum, { expect, decision }) => sum + (expect.kind === "parts" ? attributedParts(expect.parts, decision) : 0), 0),
    },
    errors: count(({ decision }) => decision.kind === "error"),
    calls: rows.reduce((sum, { calls }) => sum + calls, 0),
    byCategory: Object.fromEntries(categories.map((category) => {
      const group = rows.filter((row) => row.category === category);
      return [category, { cases: group.length, correct: group.filter(({ correct }) => correct).length }];
    })),
  };
}
