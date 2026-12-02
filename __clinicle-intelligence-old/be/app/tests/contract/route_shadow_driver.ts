// The router shadowed end to end: the Node server's own python-app module starts the real Python app with
// OMB_PYTHON_SHADOW=route, the Node router routes each question test_route_shadow_contract.py sends with its scripted
// model (and its habits and notes), and after each one this waits for the server's shadow to have finished with it
// (compared, or skipped, dropped or failed). Prints the decisions, the app's shadow counts, the server's own counts and
// the module's log lines.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

import type { RouteCandidate, RouteDecision, RouteHabits, RouteHistoryEntry } from "../../../ai/server/chief-router/contract.ts";
import { routeQuestion } from "../../../ai/server/chief-router/router.ts";
import { InvalidKnowledgeReply } from "../../../ai/server/knowledge-base/answer.ts";
import { createPythonApp } from "../../../ai/server/python-app/index.ts";
import type { ShadowCounts } from "../../../ai/server/python-app/shadow.ts";
import type { PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import { addHeldSecretScrubber } from "../../../ai/shared/redact.ts";
import { reply, type Policy } from "../crosslang/scripted_model.ts";

interface Route {
  question: string;
  candidates: RouteCandidate[];
  history: RouteHistoryEntry[];
  habits?: { rules: RouteHabits["rules"]; priors: [string, [string, number][]][] };
  notes?: string;
  policy: Policy;
}
interface Request { dataDir: string; held: string; routes: Route[] }
type Counts = Record<string, { compared: number; differed: number }>;

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const logs: string[] = [];
const app = createPythonApp({ dataDir: request.dataDir, env: process.env, log: (line) => logs.push(line) });
const sidecar = app.sidecar as PythonSidecar;

function health(): Promise<Counts> {
  const path = "/api/python/health";
  const principal = sidecar.sign({ rid: randomUUID(), iat: Date.now(), method: "GET", path, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ socketPath: sidecar.socketPath(), path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { shadow: Counts }).shadow));
    });
    asked.on("error", reject);
    asked.end();
  });
}

/** Waits until the server's shadow has finished with `count` routes, whatever became of each. */
async function finished(count: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  const done = () => {
    const { compared, dropped, failed, skipped } = app.shadowCounts()!.route!;
    return compared + dropped + failed + skipped;
  };
  while (done() < count) {
    if (Date.now() > deadline) throw new Error(`the shadow finished with fewer than ${count} routes`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const out: { decisions: string[]; counts: Counts | null; serverCounts: Record<string, ShadowCounts> | null; logs: string[] } = {
  decisions: [], counts: null, serverCounts: null, logs,
};
try {
  if (!await sidecar.whenReady(30_000)) throw new Error(`the Python app did not start:\n${logs.join("\n")}`);
  // Saying what it masks, as the server's scrubbers do (python-app/shadow.ts reads a list of strings on across them for one).
  addHeldSecretScrubber((text) => text.replaceAll(request.held, "•".repeat(6)), () => ({ generation: 1, holds: true, forms: [request.held] }));
  let routed = 0;
  for (const route of request.routes) {
    let index = 0;
    let decision: RouteDecision | string;
    const habits: RouteHabits | undefined = route.habits && {
      rules: route.habits.rules, priors: new Map(route.habits.priors.map(([term, bots]) => [term, new Map(bots)])),
    };
    try {
      decision = await routeQuestion({
        question: route.question, candidates: route.candidates, history: route.history, signal: new AbortController().signal,
        generate: async (prompt) => reply(route.policy, prompt, index++), habits, notes: route.notes,
      });
    } catch (error) {
      if (!(error instanceof InvalidKnowledgeReply)) throw error;
      decision = "InvalidKnowledgeReply";
    }
    out.decisions.push(typeof decision === "string" ? decision : JSON.stringify(decision));
    // Each route is finished with before the next is routed, so none is refused as busy and the app's document index
    // sees the questions in this order. A question that held a secret is skipped, never sent.
    await finished(++routed);
  }
  out.counts = await health();
  out.serverCounts = app.shadowCounts();
} finally {
  await app.close();
}
process.stdout.write(JSON.stringify(out));
