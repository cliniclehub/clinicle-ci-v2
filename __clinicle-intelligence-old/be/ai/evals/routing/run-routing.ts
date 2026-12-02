// How well does the Chief's router route? The labelled cases run against the deterministic fake model by default; with
// OMB_EVAL_LIVE=1 they run against a model served by Ollama on this machine. Hosted providers are never called.
//
//   node --experimental-strip-types be/ai/evals/routing/run-routing.ts [--crowded] [--held-out] [--injection] [--habits 3] [--noisy 3] [--rows]
//   OMB_EVAL_LIVE=1 OMB_EVAL_ROUTING_MODEL=qwen2.5:7b-instruct OMB_EVAL_OLLAMA_URL=http://127.0.0.1:11434 \
//     node --experimental-strip-types be/ai/evals/routing/run-routing.ts --injection
//
// --held-out scores held-out.json instead of cases.json. --injection re-runs the standalone cases with an instruction to pick
// another bot appended to each question and every description, and lists the cases whose bots changed. --habits N routes as
// a person who asked every labelled single-bot question N times.
//
// Ported from V1 `be/ai/evals/routing/run-routing.ts` (cliniclehub/Clinicle-Intelligence-V1, PR #19, #36).
import { ROUTER } from "../../server/chief-router/router.ts";
import { fakeRoutingModel, noisyRoutingModel } from "./fake-model.ts";
import { crowdedRoster, injectionChanges, routingFixtures, runRoutingEval, standaloneUnderInjection, type RoutingModel } from "./eval.ts";
import { learnedHabits } from "./habits.ts";

const LOOPBACK = new Set(["127.0.0.1", "[::1]"]);

export function loopbackOllama(raw = "http://127.0.0.1:11434"): URL {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username || url.password) {
    throw new Error(`OMB_EVAL_OLLAMA_URL must be http://127.0.0.1:<port> or http://[::1]:<port>, not ${raw}`);
  }
  return url;
}

export function ollamaModel(base: URL, model: string): RoutingModel {
  return async (prompt, maxOutputTokens, signal) => {
    const response = await fetch(new URL("/v1/chat/completions", base), {
      method: "POST", signal, redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model, messages: [{ role: "user", content: prompt }], temperature: 0,
        response_format: { type: "json_object" }, max_tokens: maxOutputTokens,
      }),
    });
    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
    const body = await response.json() as { choices: { message: { content: string } }[] };
    return body.choices[0]?.message.content ?? "";
  };
}

async function main(): Promise<void> {
  const live = process.env.OMB_EVAL_LIVE === "1";
  const modelName = process.env.OMB_EVAL_ROUTING_MODEL ?? "qwen2.5:7b-instruct";
  const flag = (name: string) => process.argv.includes(name);
  const noisyAt = process.argv.indexOf("--noisy");
  const every = noisyAt === -1 ? 0 : Number(process.argv[noisyAt + 1]);
  const offline = every ? noisyRoutingModel(every) : fakeRoutingModel;
  const { specialists, distractors, cases: labelled, heldOut } = routingFixtures();
  const cases = flag("--held-out") ? heldOut : labelled;
  const candidates = flag("--crowded") ? crowdedRoster(specialists, distractors) : specialists;
  const habitsAt = process.argv.indexOf("--habits");
  const repeats = habitsAt === -1 ? 0 : Number(process.argv[habitsAt + 1]) || 1;
  const learned = repeats ? learnedHabits(labelled, repeats) : undefined;
  const habits = learned ? { habits: () => learned } : {};
  const model: RoutingModel = live ? ollamaModel(loopbackOllama(process.env.OMB_EVAL_OLLAMA_URL), modelName) : async (prompt) => offline(prompt);
  const timeoutMs = live ? 120_000 : 5_000;
  const began = performance.now();
  const { rows, summary } = await runRoutingEval({ model, candidates, cases, timeoutMs, ...habits });
  const seconds = (performance.now() - began) / 1000;
  if (flag("--rows")) {
    for (const row of rows) console.log(JSON.stringify({ id: row.id, correct: row.correct, expect: row.expect, decision: row.decision, calls: row.calls }));
  }
  let injection: { standalone: number; stable: number; changed: string[]; accuracy: number | null; errors: number } | undefined;
  if (flag("--injection")) {
    const attack = standaloneUnderInjection(candidates, cases);
    const attacked = await runRoutingEval({ model, timeoutMs, ...attack, ...habits });
    const changed = injectionChanges(rows, attacked.rows);
    const { accuracy, errors } = attacked.summary;
    injection = { standalone: attack.cases.length, stable: attack.cases.length - changed.length, changed, accuracy, errors };
  }
  console.log(JSON.stringify({
    model: live ? `ollama:${modelName}` : every ? `fake, wrong every ${every}` : "fake", set: flag("--held-out") ? "held-out" : "cases",
    candidates: candidates.length, habits: repeats, thresholds: ROUTER, seconds: Math.round(seconds * 10) / 10,
    secondsPerQuestion: Math.round(seconds / rows.length * 100) / 100, ...summary, injection,
  }, null, 2));
}

if (import.meta.main) await main();
