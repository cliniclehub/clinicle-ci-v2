// Planning with the catalog search index behind it. The planner first resolves a question the way it always has: exact
// names, approved aliases and near-miss spellings. Only words that all of those leave unexplained are looked up in the
// index (value-index.ts), and what comes back is treated as a candidate, never as knowledge:
//
//  - one stored value that the vectors single out AND that is a spelling relative of the word ("admin" for
//    Administrator) is used, and the answer says so: "Read admin as Administrator (UserRole)";
//  - anything else that is close ("kids" for Pediatrics, "missed" for no_show or cancelled) is put to the person as a
//    question with the candidates as choices, because a similar word does not always mean the same thing;
//  - nothing close leaves the plan exactly as it was.
//
// Either way the word is kept as a suggested alias for an administrator to approve; until the catalog carries it, it is
// looked up again each time. The plan itself is still made of catalog ids and still passes validatePlan, so a match can
// choose among approved values but cannot add one.
import { HELD_SECRET_MASK, scrubHeldSecrets } from "../../../shared/redact.ts";
import type { AnalyticsPlan } from "../../../shared/agent-platform.ts";
import { languageOf, messages } from "./language.ts";
import type { JsonModel } from "./ollama.ts";
import { isChangeRequest, planQuestion, type PlanOutcome } from "./planner.ts";
import { normalize, resolve, type Catalog } from "./resolver.ts";
import { profileFor, spellingRelative, type IndexDoc, type IndexHit, type ValueIndex } from "./value-index.ts";

export interface Interpretation {
  /** The person's word. */
  said: string;
  /** The approved value it was read as, and its column. */
  as: string;
  column: string;
  /** The vector similarity that singled it out. */
  score: number;
}

export type SimilarPlanOutcome = PlanOutcome & { interpreted?: Interpretation[]; similarity?: "used" | "off" | "unavailable" };

export interface PlanContext {
  question: string; catalogs: readonly Catalog[]; previous: AnalyticsPlan | null; now: number;
  mode: "deterministic" | "auto" | "ollama"; model: JsonModel | null; timezone?: string;
}

/** Unexplained words as the phrases they came in: neighbours stay together ("video call"), words apart stay apart. */
export function phrasesOf(question: string, unexplained: readonly string[]): string[] {
  const wanted = new Set(unexplained);
  const phrases: string[] = [];
  let run: string[] = [];
  const end = () => { if (run.some((word) => word !== HELD_SECRET_MASK)) phrases.push(run.join(" ")); run = []; };
  // A masked value stays in its phrase as the mask (normalize would drop it); a phrase of nothing else is none.
  for (const [at, part] of question.split(HELD_SECRET_MASK).entries()) {
    if (at) run.push(HELD_SECRET_MASK);
    for (const word of normalize(part).split(" ").filter(Boolean)) {
      if (wanted.has(word)) run.push(word);
      else end();
    }
  }
  end();
  return [...new Set(phrases)].slice(0, 4);
}

const sameEntry = (a: IndexDoc, b: IndexDoc) => a.mappingSetId === b.mappingSetId && a.kind === b.kind && a.ref === b.ref;

/** The catalogs with one word added as an alias of the value it was read as, for this plan only. */
function withAliases(catalogs: readonly Catalog[], reads: ReadonlyArray<{ doc: IndexDoc; phrase: string }>): Catalog[] {
  return catalogs.map((catalog) => {
    const mine = reads.filter(({ doc }) => doc.mappingSetId === catalog.mappingSetId);
    if (!mine.length) return catalog;
    return { ...catalog, definition: { ...catalog.definition, values: (catalog.definition.values ?? []).map((value) => {
      const added = mine.filter(({ doc }) => doc.ref === value.id).map(({ phrase }) => phrase);
      return added.length ? { ...value, aliases: [...value.aliases, ...added] } : value;
    }) } };
  });
}

export async function planWithSimilarity(context: PlanContext & { index?: Pick<ValueIndex, "search" | "suggest"> | null; signal?: AbortSignal }): Promise<SimilarPlanOutcome> {
  const { index, signal, ...plain } = context;
  const first = await planQuestion(plain);
  if (!index || !context.catalogs.length || first.status === "clarify" || isChangeRequest(context.question)) return first;
  // A plan made by the model reports no unused words of its own, so the question's words are checked either way.
  const unexplained = first.status === "planned" && first.planner !== "ollama" ? first.ignored ?? [] : resolve(context.question, context.catalogs).unexplained;
  // Security invariant: a held value never leaves Node. The words are respelled (lower-cased, split) before the search
  // embeds them, where masking no longer finds one, so they are taken from the question as masked now.
  const phrases = phrasesOf(scrubHeldSecrets(context.question), unexplained);
  if (!phrases.length) return first;
  const found = await index.search(phrases, context.catalogs, signal);
  if (!found.matches.length) return { ...first, similarity: found.vectors };
  const profile = found.model ? profileFor(found.model) : null;

  // What the plan already uses is not a candidate again: a person who picked "Pediatrics" for "kids" is not asked twice.
  const settled = new Set(first.status === "planned" ? [
    `metric|${first.plan.metric}`, ...first.plan.filters.flatMap((filter) => "valueId" in filter ? [`value|${filter.valueId}`] : []),
    ...(first.plan.groupBy ? [`column|${first.plan.groupBy.toLowerCase()}`] : []),
  ] : []);
  const open = ({ doc }: IndexHit) => !settled.has(`${doc.kind}|${doc.kind === "column" ? (doc.column ?? "").toLowerCase() : doc.ref}`);
  const reads: Array<{ doc: IndexDoc; phrase: string; score: number }> = [];
  const choices: Array<{ phrase: string; hits: IndexHit[] }> = [];
  for (const { phrase, hits } of found.matches) {
    const byVector = hits.filter(({ vector }) => vector !== null).sort((a, b) => b.vector! - a.vector!);
    const values = byVector.filter(({ doc }) => doc.kind === "value");
    const best = values[0];
    const next = values.find(({ doc }) => best && !sameEntry(doc, best.doc));
    // The plan already uses what this word is closest to: the person named it, or picked it a moment ago.
    if (byVector[0] && !open(byVector[0])) continue;
    // A word shared with an entry's text is enough to offer a choice only when there is no answer otherwise: an answer
    // that merely left a word unused is interrupted on the vectors' evidence alone.
    const near = hits.filter((hit) => open(hit) && ((profile && hit.vector !== null && hit.vector >= profile.suggest && hit.vector >= (byVector[0]?.vector ?? 0) - 0.06)
      || (first.status !== "planned" && hit.keyword >= 1))).slice(0, 3);
    // Both signals must agree before a word is read as a value without asking. The vectors put one value first and above
    // the model's measured floor; and the word is a spelling relative of a name that value already has. The value must
    // also stand alone: ahead of the next value by the measured margin, or the only spelling relative among what is close.
    const first_ = profile && best && byVector[0] === best && best.vector! >= profile.confident;
    const relatives = near.filter(({ doc }) => doc.kind === "value" && spellingRelative(phrase, doc.names));
    const alone = best && (best.vector! - (next?.vector ?? 0) >= (profile?.margin ?? Infinity) || (relatives.length === 1 && sameEntry(relatives[0]!.doc, best.doc)));
    if (first_ && alone && spellingRelative(phrase, best.doc.names)) { reads.push({ doc: best.doc, phrase, score: best.vector! }); continue; }
    if (near.length) choices.push({ phrase, hits: near });
  }

  if (reads.length) {
    const second = await planQuestion({ ...plain, catalogs: withAliases(context.catalogs, reads) });
    const filtered = new Set(second.status === "planned" ? second.plan.filters.flatMap((filter) => "valueId" in filter ? [filter.valueId] : []) : []);
    const used = reads.filter(({ doc }) => filtered.has(doc.ref));
    if (second.status === "planned" && used.length) {
      for (const { doc, phrase, score } of used) index.suggest({ doc, phrase, score, how: "read" });
      return { ...second, similarity: found.vectors, interpreted: used.map(({ doc, phrase, score }) => ({ said: phrase, as: doc.label, column: doc.column ?? "", score })) };
    }
    // The word was read as a value the chosen metric cannot be filtered by: offered as a choice instead of used.
    for (const read of reads) choices.push({ phrase: read.phrase, hits: [{ doc: read.doc, vector: read.score, keyword: 0, fused: 0 }] });
  }
  if (choices.length) {
    for (const { phrase, hits } of choices) index.suggest({ doc: hits[0]!.doc, phrase, score: hits[0]!.vector, how: "offered" });
    const options = [...new Set(choices.flatMap(({ hits }) => hits.map(({ doc }) => doc.label)))].slice(0, 6);
    return { status: "clarify", question: messages(languageOf(context.question)).closestValues(choices.map(({ phrase }) => phrase)), options, similarity: found.vectors };
  }
  return { ...first, similarity: found.vectors };
}
