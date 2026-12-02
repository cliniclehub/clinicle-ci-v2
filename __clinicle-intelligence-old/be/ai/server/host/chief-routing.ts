// Routing a person's line to a teammate before the Chief's own model turn.
//
// On a small local model the Chief of Staff says "I have assigned the task" and never calls coordinate_bots. V1's
// per-person orchestrator decided the teammate with a deterministic router and one JSON classify call instead
// (`chief-router/router.ts`); here the harness runs that router on the person's line, hands the work or question on
// through the same coordinate-bots path the model would have used (every cap, refusal, chip and receipt applies),
// and ends the Chief's turn so it resumes once with the teammates' reports. When the router finds nothing, the model
// turn runs exactly as before.
//
// The flag `features.chiefRouting` is "off", "local" (the default: only when the Chief runs on a model on this
// machine or network) or "always"; OMB_CHIEF_ROUTING=0|local|1 wins over it.
import { routeCandidates } from "../chief-router/candidates.ts";
import type { RouteHistoryEntry, RoutingDocument } from "../chief-router/contract.ts";
import { plannedHandoffs } from "../chief-router/decision.ts";
import { passagesForBrief } from "../chief-router/passages.ts";
import { routeQuestion } from "../chief-router/router.ts";
import type { RosterMember } from "../peer-roster.ts";

export type ChiefRoutingMode = "off" | "local" | "always";

export function chiefRoutingMode(cfg: { features?: { chiefRouting?: ChiefRoutingMode } }, env: NodeJS.ProcessEnv = process.env): ChiefRoutingMode {
  const override = env.OMB_CHIEF_ROUTING;
  if (override === "0") return "off";
  if (override === "1") return "always";
  if (override === "local") return "local";
  return cfg.features?.chiefRouting ?? "local";
}

export interface RoutingTurn {
  botId: string;
  threadId: string;
  /** The turn's generation: the root the hand-offs hang under. */
  generation: string;
  text: string;
  /** The person's own line at depth 0: not a hand-off, a card, a routine, a room line or a compaction. */
  personLine: boolean;
  room: boolean;
  goalRun: boolean;
  /** The line asks for a file the Chief makes itself: its own turn asks teammates for the data instead. */
  ownFile?: boolean;
  /** Whether the Chief's engine for this turn is a model on this machine or network. */
  localEngine: boolean;
}

export interface CoordinateCall {
  chiefId: string;
  threadId: string;
  generation: string;
  botIds: string[];
  message: string;
  consult: boolean;
  /** A teammate's own clauses of a list, when it has them; a teammate missing here gets `message`. */
  briefs?: Record<string, string>;
}

export interface ChiefRoutingDeps {
  mode(): ChiefRoutingMode;
  /** Whether the bot holds a Chief of Staff's powers. */
  chief(botId: string): boolean;
  /** The teammates this Chief may reach for this conversation, as its prompt lists them. */
  peers(chiefId: string, threadId: string): readonly RosterMember[];
  /** A bot's Knowledge Base; empty when it has none or it is switched off. */
  library(botId: string): readonly RoutingDocument[];
  /** Whether that bot's engine may be sent its library's text, and whether it must be de-identified first. */
  passages(botId: string): { allowed: boolean; hosted: boolean } | null;
  /** Hand-offs this conversation already made, newest first: the same bot keeps a follow-up. */
  history(threadId: string): readonly { botId: string; subject: string }[];
  /** One classify call on the Chief's own engine, or null when nobody can write it. */
  generate(chiefId: string): ((prompt: string, maxOutputTokens: number, signal: AbortSignal) => Promise<string>) | null;
  coordinate(call: CoordinateCall): Promise<{ status: number; error?: string }>;
  log?(line: string): void;
  timeoutMs?: number;
}

export interface Routed {
  kind: "single" | "parts" | "choose";
  /** Hand-offs the coordinator accepted. */
  sent: number;
  botIds: string[];
}

const ROUTING_TIMEOUT_MS = 15_000;
const HISTORY_MAX = 6;
const MESSAGE_MAX = 3_900;

export function createChiefRouting(deps: ChiefRoutingDeps) {
  const log = deps.log ?? (() => {});

  function eligible(turn: RoutingTurn): boolean {
    if (!turn.personLine || turn.room || turn.goalRun || turn.ownFile || !turn.text.trim()) return false;
    const mode = deps.mode();
    if (mode === "off" || (mode === "local" && !turn.localEngine)) return false;
    return deps.chief(turn.botId);
  }

  /** Null: nothing was routed, the turn goes on as before. */
  async function route(turn: RoutingTurn): Promise<Routed | null> {
    if (!eligible(turn)) return null;
    const candidates = routeCandidates({ id: turn.botId }, deps.peers(turn.botId, turn.threadId), deps.library);
    if (!candidates.length) return null;
    const generate = deps.generate(turn.botId);
    if (!generate) { log(`chief-router: no model can route for ${turn.botId}`); return null; }
    const known = new Set(candidates.map(({ botId }) => botId));
    const history: RouteHistoryEntry[] = deps.history(turn.threadId).filter(({ botId }) => known.has(botId)).slice(0, HISTORY_MAX);
    const signal = AbortSignal.timeout(deps.timeoutMs ?? ROUTING_TIMEOUT_MS);
    const began = performance.now();
    let calls = 0;
    let decision;
    try {
      decision = await routeQuestion({
        question: turn.text, candidates, history, signal,
        generate: (prompt, maxOutputTokens) => { calls += 1; return generate(prompt, maxOutputTokens, signal); },
      });
    } catch (error) {
      log(`chief-router: ${error instanceof Error ? error.constructor.name : "error"} after ${calls} call(s), ${Math.round(performance.now() - began)} ms; the model turn runs instead`);
      return null;
    }
    const planned = plannedHandoffs(decision, turn.text);
    const ms = Math.round(performance.now() - began);
    if (!planned.length) { log(`chief-router: ${decision.kind} (${calls} call(s), ${ms} ms); the model turn runs instead`); return null; }
    const sent: string[] = [];
    // A teammate's brief quotes the passages of its own library that match its words, when it alone reads them.
    const quoted = (botId: string, text: string) => {
      const verdict = deps.passages(botId);
      const block = verdict?.allowed ? passagesForBrief(text, deps.library(botId), verdict.hosted) : "";
      return block && text.length + block.length <= MESSAGE_MAX ? text + block : text;
    };
    for (const handoff of planned) {
      const [only] = handoff.botIds;
      const message = handoff.botIds.length === 1 && only ? quoted(only, handoff.message) : handoff.message;
      const briefs = handoff.briefs && Object.fromEntries(Object.entries(handoff.briefs).map(([botId, text]) => [botId, quoted(botId, text)]));
      const result = await deps.coordinate({ chiefId: turn.botId, threadId: turn.threadId, generation: turn.generation, botIds: handoff.botIds, message, consult: handoff.consult, ...(briefs ? { briefs } : {}) });
      if (result.status === 200) sent.push(...handoff.botIds);
      else log(`chief-router: hand-off to ${handoff.botIds.join(", ")} refused (${result.status}): ${result.error ?? ""}`);
    }
    log(`chief-router: ${decision.kind} → ${sent.length ? sent.join(", ") : "nothing sent"} (${calls} call(s), ${ms} ms)`);
    return sent.length ? { kind: decision.kind as Routed["kind"], sent: sent.length, botIds: sent } : null;
  }

  return { eligible, route };
}

export type ChiefRouting = ReturnType<typeof createChiefRouting>;
