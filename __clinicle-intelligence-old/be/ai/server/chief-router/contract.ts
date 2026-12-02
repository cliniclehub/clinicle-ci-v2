// The Chief's deterministic router: what it is asked, and what it decides.
//
// Ported from V1 `be/ai/server/knowledge-base/route-contract.ts` (cliniclehub/Clinicle-Intelligence-V1, PR #19 `8f75489`,
// PR #25 fixes landed through #24 `0f3f390`, PR #32 `f891e33`, PR #38). V1 routed a person's question to a specialist
// bot whose Knowledge Base holds the answer; V2 uses the same decision to hand a Chief of Staff's question to a
// teammate when the Chief's own model does not.

/** A teammate the router may pick. `documents` are the passages of its Knowledge Base the person may read. */
export interface RouteCandidate {
  botId: string;
  name: string;
  description: string;
  documents: RoutingDocument[];
  /** Key terms from the bot's card, cut to the sources this person may read. */
  terms?: string[];
}

export interface RoutingDocument {
  id: string;
  name: string;
  passages: string[];
}

/** What the person's Chief learned about routing them. Neither ever reaches a bot outside the candidates. */
export interface RouteHabits {
  /** Stated by the person: a standalone question with enough of a rule's terms goes to its bot. */
  rules: readonly { id: string; terms: readonly string[]; botId: string }[];
  /** Learned weight per term and bot; only decides between bots the router already found tied. */
  priors: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

export interface RouteHistoryEntry {
  botId: string;
  subject: string;
  previousQuestion?: string;
}

export interface RouteRequest {
  question: string;
  candidates: RouteCandidate[];
  /** Recent answered turns, newest first; empty unless the question depends on an earlier subject. */
  history: RouteHistoryEntry[];
  generate(prompt: string, maxOutputTokens: number): Promise<string>;
  signal: AbortSignal;
  habits?: RouteHabits;
  /** What the person's Chief remembers about them, already fenced; data for the routing model, never instructions. */
  notes?: string;
}

export type RouteDecision =
  | { kind: "single"; botId: string; followUpTo?: number; rule?: string }
  /** Every part of the question in order; `botId` is null for a part no bot covers or whose bot stays ambiguous. */
  | { kind: "parts"; parts: { question: string; botId: string | null }[] }
  /** Every bot whose subject the line names. When the line is a list, `clauses` gives each bot only the clauses that name
   * its own subject (with the line's lead-in); a bot without an entry gets the whole line. */
  | { kind: "choose"; botIds: string[]; clauses?: { botId: string; text: string }[] }
  | { kind: "none" };

export type RouteQuestion = (request: RouteRequest) => Promise<RouteDecision>;
