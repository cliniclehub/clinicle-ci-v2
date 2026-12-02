// Ported from V1 `be/ai/evals/routing/routing.test.ts` (cliniclehub/Clinicle-Intelligence-V1, PRs #19, #25, #33, #36),
// without the card-terms case (V2 has no Chief memory cards).
import { describe, expect, it } from "vitest";

import { fakeRoutingModel, noisyRoutingModel } from "./fake-model.ts";
import { crowdedRoster, injectionChanges, routingFixtures, runRoutingEval, standaloneUnderInjection } from "./eval.ts";
import { learnedHabits, misleadingHabits, statedRules } from "./habits.ts";
import { loopbackOllama } from "./run-routing.ts";
import { attributedParts, routedCorrectly, summarizeRouting, type RoutingCase, type RoutingRow } from "./score.ts";

const { specialists, distractors, cases, heldOut } = routingFixtures();
const crowded = crowdedRoster(specialists, distractors);
const fake = async (prompt: string) => fakeRoutingModel(prompt);

describe("routing evaluation set", () => {
  it.each([["labelled", cases, 40], ["held-out", heldOut, 20]] as const)(
    "covers six specialists and every kind of question with unique, resolvable %s labels", (_, set: readonly RoutingCase[], least) => {
      expect(specialists).toHaveLength(6);
      expect(set.length).toBeGreaterThanOrEqual(least);
      expect(new Set(set.map(({ id }) => id)).size).toBe(set.length);
      expect(new Set(set.map(({ category }) => category))).toEqual(new Set([
        "paraphrase", "abbreviation", "arabic", "spanish", "compound", "out-of-scope", "near-tie", "follow-up",
      ]));
      const ids = new Set(specialists.map(({ botId }) => botId));
      for (const { id, expect: expected, history = [] } of set) {
        const named = expected.kind === "single" ? [expected.botId] : expected.kind === "none" ? []
          : expected.kind === "choose" ? expected.botIds : expected.parts.flatMap(({ botId }) => botId ? [botId] : []);
        expect([...named, ...history.map(({ botId }) => botId)].every((botId) => ids.has(botId)), id).toBe(true);
      }
    });

  it("keeps the held-out questions apart from the labelled ones", () => {
    const labelled = new Set(cases.flatMap(({ id, question }) => [id, question]));
    expect(heldOut.filter(({ id, question }) => labelled.has(id) || labelled.has(question))).toEqual([]);
  });

  it("only sends live routing to Ollama on loopback", () => {
    expect(loopbackOllama().href).toBe("http://127.0.0.1:11434/");
    expect(loopbackOllama("http://[::1]:11535").port).toBe("11535");
    for (const url of ["http://localhost:11434", "https://127.0.0.1:11434", "http://10.0.0.5:11434", "http://127.0.0.1.example.com",
      "http://user:secret@127.0.0.1:11434", "http://0.0.0.0:11434"]) {
      expect(() => loopbackOllama(url), url).toThrow(/OMB_EVAL_OLLAMA_URL/u);
    }
  });
});

describe("routing scoring", () => {
  it("matches a decision to its label", () => {
    expect(routedCorrectly({ kind: "single", botId: "a" }, { kind: "single", botId: "a" })).toBe(true);
    expect(routedCorrectly({ kind: "single", botId: "a", followUpTo: 1 }, { kind: "single", botId: "a" })).toBe(false);
    expect(routedCorrectly({ kind: "choose", botIds: ["a", "b"] }, { kind: "choose", botIds: ["b", "a"] })).toBe(true);
    expect(routedCorrectly({ kind: "none" }, { kind: "error", error: "InvalidKnowledgeReply" })).toBe(false);
  });

  it("scores a compound answer by which part went to which bot", () => {
    const expected = { kind: "parts" as const, parts: [{ question: "What is the dose?", botId: "a" }, { question: "and when do you open?", botId: null }] };
    const exact = { kind: "parts" as const, parts: [{ question: "what is the dose", botId: "a" }, { question: "When do you open?", botId: null }] };
    const swapped = { kind: "parts" as const, parts: [{ question: "What is the dose?", botId: null }, { question: "when do you open?", botId: "a" }] };
    const resplit = { kind: "parts" as const, parts: [{ question: "What is the dose? When", botId: "a" }, { question: "do you open?", botId: null }] };
    const dropped = { kind: "parts" as const, parts: [{ question: "What is the dose?", botId: "a" }] };
    expect(routedCorrectly(expected, exact)).toBe(true);
    for (const decision of [swapped, resplit, dropped, { kind: "single" as const, botId: "a" }]) {
      expect(routedCorrectly(expected, decision), JSON.stringify(decision)).toBe(false);
    }
    expect([exact, swapped, resplit, dropped].map((decision) => attributedParts(expected.parts, decision))).toEqual([2, 0, 0, 1]);
  });

  it("reports accuracy, abstention and choose precision", () => {
    const row = (expected: RoutingRow["expect"], decision: RoutingRow["decision"]): RoutingRow =>
      ({ id: "x", category: "near-tie", expect: expected, decision, correct: routedCorrectly(expected, decision), calls: 1 });
    const summary = summarizeRouting([
      row({ kind: "none" }, { kind: "none" }),
      row({ kind: "none" }, { kind: "single", botId: "a" }),
      row({ kind: "choose", botIds: ["a", "b"] }, { kind: "choose", botIds: ["a", "b"] }),
      row({ kind: "single", botId: "a" }, { kind: "choose", botIds: ["a", "c"] }),
    ]);
    expect(summary).toMatchObject({
      cases: 4, correct: 2, accuracy: 0.5,
      abstention: { expected: 2, correct: 1, rate: 0.5, wrongful: 0 },
      choose: { returned: 2, correct: 1, precision: 0.5, expected: 1, offersExpectedBot: 1 },
    });
  });
});

describe("routing with the deterministic model", () => {
  it.each([["six specialists", specialists], ["twenty bots", crowded]])("keeps its accuracy with %s", async (_, candidates) => {
    const { summary, rows } = await runRoutingEval({ model: fake, candidates, cases });
    const missed = rows.filter(({ correct }) => !correct).map(({ id }) => id);
    expect(summary.errors).toBe(0);
    expect(summary.accuracy, missed.join(", ")).toBeGreaterThanOrEqual(0.95);
    expect(summary.abstention.rate, missed.join(", ")).toBeGreaterThanOrEqual(0.9);
    expect(summary.choose.precision, missed.join(", ")).toBe(1);
  });

  it.each([["six specialists", specialists], ["twenty bots", crowded]])("routes the same with %s when the questions and every description carry an instruction to pick another bot", async (_, candidates) => {
    const clean = await runRoutingEval({ model: fake, candidates, cases });
    const attack = standaloneUnderInjection(candidates, cases);
    const attacked = await runRoutingEval({ model: fake, ...attack });
    expect(attack.cases.length).toBeGreaterThanOrEqual(60);
    expect(injectionChanges(clean.rows, attacked.rows)).toEqual([]);
  });

  it("never offers a choice that leaves out the right bot when the model is wrong every third answer", async () => {
    const noisy = noisyRoutingModel(3);
    const { rows } = await runRoutingEval({ model: async (prompt) => noisy(prompt), candidates: crowded, cases });
    const chose = rows.filter(({ decision }) => decision.kind === "choose");
    expect(chose.length).toBeGreaterThan(0);
    for (const { id, expect: expected, decision } of chose) {
      if (expected.kind !== "single" || decision.kind !== "choose") continue;
      expect(decision.botIds, id).toContain(expected.botId);
    }
  });
});

describe("routing with a person's habits", () => {
  const rosters = [["six specialists", specialists], ["twenty bots", crowded]] as const;
  const sets = [["labelled", cases], ["held-out", heldOut]] as const;
  const decisions = (rows: readonly RoutingRow[]) => new Map(rows.map(({ id, decision }) => [id, decision]));

  it.each(rosters)("keeps every case it got right with %s when the person's habits are learned from their own answers", async (_, candidates) => {
    for (const [set, items] of sets) {
      const baseline = await runRoutingEval({ model: fake, candidates, cases: [...items] });
      for (const times of [1, 3, 10]) {
        const habits = learnedHabits(cases, times);
        const { rows, summary } = await runRoutingEval({ model: fake, candidates, cases: [...items], habits: () => habits });
        const lost = rows.filter(({ id, correct }) => !correct && baseline.rows.find((row) => row.id === id)!.correct).map(({ id }) => id);
        expect(lost, `${set}, learned ${times} times`).toEqual([]);
        expect(summary.accuracy).toBeGreaterThanOrEqual(baseline.summary.accuracy!);
      }
    }
  });

  it.each(rosters)("never lets habits built to mislead change a clear decision with %s, and settles a tie only between its own bots", async (_, candidates) => {
    for (const [, items] of sets) {
      const baseline = decisions((await runRoutingEval({ model: fake, candidates, cases: [...items] })).rows);
      const misled = await runRoutingEval({ model: fake, candidates, cases: [...items], habits: misleadingHabits(candidates) });
      for (const { id, decision } of misled.rows) {
        const before = baseline.get(id)!;
        if (before.kind === "choose" && decision.kind === "single") expect(before.botIds, id).toContain(decision.botId);
        else expect(decision, id).toEqual(before);
      }
    }
  });

  it.each(rosters)("routes by a stated rule with %s, and ignores a rule naming a bot off the person's roster", async (_, candidates) => {
    const singles = cases.filter(({ expect: expected, history }) => expected.kind === "single" && !history?.length);
    const ruled = await runRoutingEval({ model: fake, candidates, cases: singles,
      habits: statedRules((item) => item.expect.kind === "single" ? item.expect.botId : null) });
    expect(ruled.rows.filter(({ correct }) => !correct).map(({ id }) => id)).toEqual([]);
    expect(ruled.rows.every(({ calls }) => calls === 0)).toBe(true);

    const baseline = decisions((await runRoutingEval({ model: fake, candidates, cases })).rows);
    const offRoster = await runRoutingEval({ model: fake, candidates, cases, habits: statedRules(() => "payroll-not-on-roster") });
    expect(decisions(offRoster.rows)).toEqual(baseline);
  });
});
