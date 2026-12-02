// A clinic server several people sign in to (B§3.6, §3.9): each conversation is its starter's, and the colleagues they
// share it with, alone. The visibility gate already answers 404 for a conversation the caller can't read; these are the
// rules beyond reading: who changes a conversation, who answers its cards, and which local requests skip the gate.
import type { RequestAuth } from "../request-auth.ts";

export const CLINIC_CHANGE_REFUSAL = "Only the person who started this conversation can change it.";
export const CLINIC_CARD_REFUSAL = "Only the person who started this conversation, or a colleague it is shared with, can answer this card.";

/** K5 a: the only loopback requests that skip the visibility gate. Their handlers check the turn's capability bearer and
 * read through the turn's own audience (readableFrom); every other local request is a viewer with no person. */
const INTERNAL = /^\/api\/(?:internal\/|testing\/internal-capability$)/;

export function skipsVisibilityGate(auth: RequestAuth, path: string): boolean {
  return auth.kind === "loopback" && INTERNAL.test(path);
}

/** Renaming, archiving, its model or approval, deleting: the starter's alone (a reader only reads, writes and answers). */
export function clinicChangeRefusal(auth: RequestAuth, starter: string | undefined, person: (auth: RequestAuth & { kind: "session" }) => string): string | null {
  return auth.kind === "session" && starter !== undefined && starter === person(auth) ? null : CLINIC_CHANGE_REFUSAL;
}
