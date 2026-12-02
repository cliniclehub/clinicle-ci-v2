// The teammates a Chief's question may be routed to, as the router sees them.
import type { RosterMember } from "../peer-roster.ts";
import type { RouteCandidate, RoutingDocument } from "./contract.ts";

/** `peers` are the bots the Chief may reach for this conversation (the same list its prompt shows); `library` is a
 * bot's Knowledge Base, empty when it has none or it is switched off. Hidden bots and the Chief itself never route. */
export function routeCandidates(
  chief: Pick<RosterMember, "id">,
  peers: readonly RosterMember[],
  library: (botId: string) => readonly RoutingDocument[],
): RouteCandidate[] {
  return peers.filter((peer) => peer.id !== chief.id && !peer.hidden).map((peer) => ({
    botId: peer.id,
    name: peer.name,
    description: [peer.title?.trim(), peer.description?.trim()].filter(Boolean).join(". "),
    documents: library(peer.id).map(({ id, name, passages }) => ({ id, name, passages })),
  }));
}
