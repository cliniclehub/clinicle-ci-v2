// What a turn's documents tools have used (B-3.4), kept on the turn's capability, which is revoked when the turn settles.

export interface DocumentTurnState {
  /** Slot -> calls made for it, those still running included: every slot is a file of this reply. */
  renders: Map<string, number>;
  designs: number;
  /** Review images shown by this turn's designs. */
  reviewImages: number;
  codeRuns: number;
  codeRepaired: boolean;
  /** The one refusal of a design without a plan. */
  askedForPlan: boolean;
  plan?: { title: string; slides: Array<{ title: string; points: string[] }> };
  /** Slot -> this reply's parked file. */
  parked: Map<string, { path: string; name?: string; preview?: string }>;
}

export function turnState(turn: { documents?: DocumentTurnState }): DocumentTurnState {
  return turn.documents ??= { renders: new Map(), designs: 0, reviewImages: 0, codeRuns: 0, codeRepaired: false, askedForPlan: false, parked: new Map() };
}

/** A file of the reply: its kind and its name as a person reads it, so "Report" and "report " are one file. */
export const slotOf = (kind: string, name: string): string => `${kind}:${name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()}`;

/** Taken before the first await, so parallel calls stay inside the caps; false when it would be a file too many. */
export function reserve(state: DocumentTurnState, slot: string, maxFiles: number): boolean {
  if (!state.renders.has(slot) && state.renders.size >= maxFiles) return false;
  state.renders.set(slot, (state.renders.get(slot) ?? 0) + 1);
  return true;
}

/** A call that failed, or whose spec was invalid, uses up nothing. */
export function release(state: DocumentTurnState, slot: string): void {
  const left = (state.renders.get(slot) ?? 1) - 1;
  if (left > 0) state.renders.set(slot, left); else state.renders.delete(slot);
}
