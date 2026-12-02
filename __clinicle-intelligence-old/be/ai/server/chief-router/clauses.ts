// A list that names several teammates' subjects is handed out clause by clause: each teammate gets the line's lead-in
// and only the clauses that name its own subject, so the Appointments Desk is not asked for the feedback score and does
// not spend its turn on the parts it does not own. The Chief's own resume quotes the whole line, so a clause nobody
// owns stays with it, and a teammate that owns no clause of its own gets the whole line as before.
import { routingTerms } from "./tokens.ts";

/** A clause that refers back to an earlier one ("… and will I get an invoice for it?") cannot stand alone. */
export const REFERS_BACK = /\b(?:it|its|they|them|their|these|those|that|same|su|sus|eso|esto|ello)\b|(?<!\p{L})(?:ذلك|هذا|هذه|تلك)(?!\p{L})/iu;

export interface Clause {
  botId: string;
  text: string;
}

export interface ClauseOwner {
  botId: string;
  /** The subject words (as `routingTerms` stems them) this bot holds and the others in the group do not. */
  terms: ReadonlySet<string>;
}

const SEPARATOR = /\s*[,;،؛]\s*|\s+(?=(?:and|y|و)\s+)/iu;
const CONJUNCTION = /^(?:and|y|و)\s+/iu;
/** "Give me a morning briefing: …", "Resumen de hoy: …": a short lead-in before a colon introduces the list. */
const LEAD_IN = /^([^,;،؛:：]{1,80}[:：])\s*(\S[\s\S]*)$/u;

/** The lead-in and the items of a list. A fragment that names no subject joins the one before it; a fragment that
 * refers back makes the whole line one item, since its clauses depend on each other. */
export function listItems(line: string): { lead: string; items: string[] } {
  const text = line.trim();
  const match = LEAD_IN.exec(text);
  const lead = match ? match[1]!.trim() : "";
  const rest = match ? match[2]! : text;
  const items: string[] = [];
  for (const raw of rest.split(SEPARATOR)) {
    const piece = raw.replace(CONJUNCTION, "").trim();
    if (!piece) continue;
    if (items.length && REFERS_BACK.test(piece)) return { lead, items: [rest] };
    if (items.length && !routingTerms(piece).length) items[items.length - 1] += ` ${piece}`;
    else items.push(piece);
  }
  return { lead, items };
}

/** Each bot's own clauses of a list, with the lead-in, when at least two bots get a part of the line and not all of it.
 * A clause goes to every bot whose own words it names; `undefined` means every bot gets the whole line. */
export function clausesFor(line: string, owners: readonly ClauseOwner[]): Clause[] | undefined {
  const { lead, items } = listItems(line);
  if (items.length < 2 || owners.length < 2) return undefined;
  const named = items.map((item) => {
    const words = routingTerms(item);
    return new Set(owners.filter(({ terms }) => words.some((word) => terms.has(word))).map(({ botId }) => botId));
  });
  const clauses = owners.flatMap(({ botId }) => {
    const own = items.filter((_, index) => named[index]!.has(botId));
    return own.length && own.length < items.length ? [{ botId, text: [lead, own.join(", ")].filter(Boolean).join(" ") }] : [];
  });
  return clauses.length >= 2 ? clauses : undefined;
}
