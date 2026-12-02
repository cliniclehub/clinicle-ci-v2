// Words a question and a bot's documents share, for routing.
//
// `terms`, `searchKey` and `searchTerms` are V1's `be/ai/server/knowledge-base/retrieval.ts` (PR #1, plural matching in
// PR #29 `cliniclehub/Clinicle-Intelligence-V1`); `sourceRoutingScore` is V1's `knowledge-base/answer.ts`. V2's own
// Knowledge Base tokenizer (`knowledge-base/answer.ts`) is private to its answer pipeline and stems differently, so the
// router keeps the tokens its thresholds were tuned on.
import { cjkTokenParts } from "../cjk-search.ts";
import { knowledgeModelText, searchableText } from "../knowledge-base/privacy.ts";
import type { RouteCandidate, RoutingDocument } from "./contract.ts";

const STOP = new Set("a an the of at on or and in is are be do does can could may must will would should was were to for from with by who what when where why how which it my me please el la los las de del en y o un una es son que cual quien cuando como por para con في من ما هل كيف متى كم أين على عن إلى".split(" "));

/** Arabic letters a PDF's font, a keyboard or a writer may use for one another, read as one letter by the search. */
const ARABIC_FOLD: Record<string, string> = { "ی": "ي", "ى": "ي", "ک": "ك", "ھ": "ه", "آ": "ا", "أ": "ا", "إ": "ا" };

export function terms(text: string): string[] {
  const normalized = text.toLowerCase().replace(/[یىکھآأإ]/gu, (letter) => ARABIC_FOLD[letter]!)
    .normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
  return (normalized.match(/[\p{L}\p{N}]+/gu) ?? []).flatMap((word) => {
    const { other, bigrams } = cjkTokenParts(word);
    return [...other, ...bigrams].filter((token) => !STOP.has(token));
  });
}

const IRREGULAR_PLURALS: ReadonlyMap<string, string> = new Map([
  ["children", "child"], ["women", "woman"], ["men", "man"], ["teeth", "tooth"], ["feet", "foot"], ["mice", "mouse"],
  ["people", "person"], ["criteria", "criterion"], ["meses", "mes"],
]);
const NOT_PLURAL = new Set(["news", "means", "lens"]);
const ARABIC_WORD = /^\p{Script=Arabic}+$/u;
const ARABIC_ARTICLE = /^(?:[وبفك]?ال|لل)(?=\p{Script=Arabic}{3})/u;
const ARABIC_FEMININE_ENDING = /(?<=\p{Script=Arabic}{3})(?:ات|ة)$/u;

function latinSingular(term: string): string {
  if (term.endsWith("ies") && term.length >= 5) return `${term.slice(0, -3)}y`;
  if (term.endsWith("ie")) return `${term.slice(0, -2)}y`;
  const singular = term.endsWith("s") && !/(?:ss|us|is)$/u.test(term) ? term.slice(0, -1) : term;
  const silentE = singular.endsWith("e") && (singular.length >= 5 || /(?:x|z|ch|sh|ss)e$/u.test(singular));
  return silentE ? singular.slice(0, -1) : singular;
}

export function searchKey(term: string): string {
  const irregular = IRREGULAR_PLURALS.get(term);
  if (irregular) return irregular;
  if (ARABIC_WORD.test(term)) return term.replace(ARABIC_ARTICLE, "").replace(ARABIC_FEMININE_ENDING, "");
  return term.length >= 4 && /^[a-z]+$/u.test(term) && !NOT_PLURAL.has(term) ? latinSingular(term) : term;
}

export function searchTerms(text: string): string[] {
  return terms(text).map(searchKey);
}

/** V1 also rewrote "N weeks" as days here (its `periods.ts`); that served the Knowledge Base's period checks, not the
 * choice of a bot, so it is left out. */
const FUNCTION_WORDS = new Set(
  "their them they these those your yours our ours his her hers its after before about into over under than then there here also only just very some any each every other such".split(" "),
);

/** The router's own stem: the Arabic article and the commonest English endings off a word of five letters or more. */
export function stem(term: string): string {
  if (term.length <= 4) return term;
  return term.replace(/^ال(?=\p{L}{3})/u, "").replace(/(?:ing|ed|s)$/u, "");
}

function subjectTerms(text: string): string[] {
  return terms(text).filter((term) => !FUNCTION_WORDS.has(term));
}

/** The subject stems of a bot's name or description. */
export function stems(text: string): Set<string> {
  return new Set(subjectTerms(text).map(stem));
}

/** The subject stems of a person's line, at most 40, as the router scores them. */
export function routingTerms(question: string): string[] {
  return [...new Set(subjectTerms(knowledgeModelText(normalizeRoutingQuestion(question)))
    .filter((term) => term.length >= 3).map(stem))].slice(0, 40);
}

export function normalizeRoutingQuestion(question: string): string {
  return question.replace(/\bbooked appts?\b/giu, "booked appointments").replace(/\bthe % of\b/giu, "the percentage of");
}

interface Indexed {
  name: string;
  size: number;
  titleTokens: Set<string>;
  passages: Set<string>[];
}

const INDEX_MAX = 512;
const indexed = new Map<string, Indexed>();

/** The tokens the router keeps or reads of a text: a document's passage masked as the model would see it, its title as
 * it is, and a question as its documents are scored against it. */
export function indexTokens(text: string, as: "passage" | "title" | "question"): string[] {
  if (as === "passage") return searchTerms(searchableText(text));
  if (as === "title") return searchTerms(text);
  return searchTerms(knowledgeModelText(normalizeRoutingQuestion(text)));
}

/** Title and passage tokens of a document, masked as the model would see them; kept per document so a Chief with a
 * large team does not re-mask every library on every question. */
function indexOf(document: RoutingDocument): Indexed {
  const known = indexed.get(document.id);
  if (known && known.name === document.name && known.size === document.passages.length) return known;
  const entry: Indexed = {
    name: document.name, size: document.passages.length, titleTokens: new Set(indexTokens(document.name, "title")),
    passages: document.passages.map((text) => new Set(indexTokens(text, "passage"))),
  };
  if (indexed.size >= INDEX_MAX) indexed.delete(indexed.keys().next().value!);
  indexed.set(document.id, entry);
  return entry;
}

/** How clearly a bot's own documents answer the question: 0 unless a passage shares four subject words with it, or two
 * with the document's title and two more in the text. */
export function sourceRoutingScore(question: string, documents: readonly RoutingDocument[]): number {
  const wanted = [...new Set(indexTokens(question, "question"))].filter((term) => term.length >= 3).slice(0, 40);
  let best = 0;
  for (const document of documents) {
    const { titleTokens, passages } = indexOf(document);
    const titleMatches = wanted.filter((term) => titleTokens.has(term)).length;
    for (const counts of passages) {
      if (!counts.size) continue;
      const passageMatches = wanted.filter((term) => counts.has(term)).length;
      if (passageMatches >= 4 || (titleMatches >= 2 && passageMatches >= 2)) {
        best = Math.max(best, passageMatches + titleMatches * 2);
      }
    }
  }
  return best;
}

// "For X, where …?" starts a new part (V1 PR #39): a two-policy question routes each half to its own specialist.
const QUESTION_START = /^(?:and\s+|y\s+|و\s+)?(?:(?:for|in|at|under|regarding|para|en|según)\s+[^,?]{1,60},\s*)?(?:what|which|who|when|where|how|why|is|are|does|do|can|may|must|will|would|could|qué|cuál|quién|cuándo|dónde|cómo|por qué|هل|من|متى|كم|كيف|ماذا|ما|أين)\s/u;

/** The parts of a compound question, each starting with a question word. V1's `knowledge-base/answer.ts` splitter, on
 * which the router's thresholds were measured: V2's own splitter also cuts after every question mark, which turns a
 * line pasted after the question into a part of its own. */
export function questionParts(question: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (const piece of question.trim().split(/(?<=[?؟])\s+|\s+(?=(?:and|y|و)\s+)/iu)) {
    if (!current || QUESTION_START.test(piece.toLowerCase())) {
      if (current) parts.push(current);
      current = piece;
    } else {
      current += ` ${piece}`;
    }
  }
  if (current) parts.push(current);
  return parts.length <= 8 ? parts : [question.trim()];
}

/** Every token the router builds from a routing: the question and each document as its index reads them (indexTokens),
 * and the subject stems of the question and of each bot's name, description and card terms (scoreCandidates). */
export function routingTokens(question: string, candidates: readonly RouteCandidate[]): string[] {
  return [
    ...indexTokens(question, "question"), ...routingTerms(question),
    ...candidates.flatMap(({ name, description, terms: topics = [], documents }) => [
      ...stems(name), ...stems(description), ...topics.map(stem),
      ...documents.flatMap(({ name: title, passages }) => [...indexTokens(title, "title"), ...passages.flatMap((text) => indexTokens(text, "passage"))]),
    ]),
  ];
}
