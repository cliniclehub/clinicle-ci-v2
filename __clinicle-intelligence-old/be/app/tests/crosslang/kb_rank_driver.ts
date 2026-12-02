// Runs the Node server's own Knowledge Base lexical ranking over the cases test_kb_rank_parity.py sends: answer.ts's
// lexical half (terms, stem, questionParts, the two maskings, searchablePassages, knowledgePassageTexts, lexicalScores,
// the editions, retrieve, followUpEvidence, rankingPool, strongest), language.ts asciiDigits, chief-router/passages.ts
// (passagesForBrief, subjectOf) and the Data Room search core of data-room/sync.ts.
//
// answer.ts keeps terms, STOP_WORDS, compareVersions, newer, rankingPool and strongest to itself; a module hook appends
// one `export { ... }` line to the module's source as Node loads it, so these are the server's own functions, unchanged.
// The search core is what sync.ts search() ranks, as written there; every search case also runs through createDataRoomSync's own search
// over an index holding the same documents, and the driver counts where the two part.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const ANSWER = "/knowledge-base/answer.ts";
const HIDDEN = "terms, STOP_WORDS, compareVersions, newer, rankingPool, strongest";
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    return url.endsWith(ANSWER) ? { ...loaded, source: `${String(loaded.source)}\nexport { ${HIDDEN} };\n` } : loaded;
  },
});

type Document = { id: string; name: string; passages: string[] };
type Evidence = { id: string; name: string; passage: number; quote: string };
type Prepared = Evidence & { tokens: Set<string>; titleTokens: Set<string> };
type Masking = { text(text: string): string; sentences(text: string): string; hosted: boolean };
type Edition = { family: string; year: number; version: number[] };
type Hit = { fileId: string; name: string; link: string; modifiedTime: string; passage: number; text: string };

const answer = await import(`../../../ai/server${ANSWER}`) as {
  HOSTED_MASKING: Masking;
  LOCAL_MASKING: Masking;
  STOP_WORDS: Set<string>;
  terms(text: string): string[];
  stem(token: string): string;
  questionParts(question: string): string[];
  searchablePassages(documents: Document[], masking?: Masking): Prepared[];
  knowledgePassageTexts(documents: Document[], deidentify: boolean): string[];
  lexicalScores(question: string, candidates: Prepared[], masking?: Masking): number[];
  documentEdition(name: string): Edition | null;
  compareVersions(left: number[], right: number[]): number;
  newer(left: Edition, right: Edition): boolean;
  newerEditions(documents: { id: string; name: string }[]): Map<string, string>;
  supersededDocuments(documents: Document[], question: string): Set<string>;
  retrieve(lexical: number[], candidates: Prepared[], semantic?: number[], limit?: number): Evidence[];
  followUpEvidence(lexical: number[], candidates: Prepared[], semantic: number[] | undefined, tried: Evidence[], wanted: ReadonlySet<string>, limit?: number): Evidence[];
  rankingPool(scores: number[][], candidates: Prepared[], cached?: readonly boolean[]): number[];
  strongest(first: number[] | undefined, second: number[] | undefined): number[] | undefined;
};
const { asciiDigits } = await import("../../../ai/server/knowledge-base/language.ts") as { asciiDigits(text: string): string };
const brief = await import("../../../ai/server/chief-router/passages.ts") as {
  PASSAGES_MARKER: string;
  passagesForBrief(question: string, documents: readonly Document[], hosted: boolean): string;
  subjectOf(brief: string): string;
};
const { createDataRoomSync } = await import("../../../ai/server/data-room/sync.ts") as {
  createDataRoomSync(deps: unknown): { documents(): Document[]; search(query: string, options?: { limit?: number; masking?: Masking }): Hit[] };
};

interface Question {
  library: number;
  question: string;
  hosted: boolean;
  limit: number | null;
  semantic: number[] | null;
  /** More words for followUpEvidence's wanted set, as answerFromKnowledge adds the query's context and translation. */
  extra: string;
  followLimit: number | null;
  /** More questions, ranked over the same passages: the rows rankingPool spreads. */
  rows: string[];
  cached: boolean[] | null;
  second: number[] | null;
  /** The brief and the Data Room search too (they prepare the whole library again in Python). */
  full: boolean;
}

interface Request {
  libraries: Document[][];
  questions: Question[];
  retrievals: { library: number; hosted: boolean; lexical: number[]; semantic: number[] | null; limit: number | null }[];
  followUps: { library: number; hosted: boolean; lexical: number[]; semantic: number[] | null; tried: Evidence[]; wanted: string[]; limit: number | null }[];
  pools: { library: number; hosted: boolean; rows: number[][]; cached: boolean[] | null }[];
  strongest: [(number | null)[] | null, (number | null)[] | null][];
  texts: string[];
  tokens: string[];
  names: string[];
  versions: [string[], string[]][];
  pairs: [string, string][];
  editionSets: { documents: { id: string; name: string }[]; questions: string[] }[];
  briefs: { question: string; documents: Document[]; hosted: boolean }[];
  searches: { query: string; documents: Document[]; hosted: boolean; limit: number | null }[];
  subjects: string[];
}

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const maskings = [answer.LOCAL_MASKING, answer.HOSTED_MASKING];
const maskingOf = (hosted: boolean) => maskings[Number(hosted)]!;
const shown = (value: unknown) => JSON.stringify(value) ?? "undefined";
const prepared = (passage: Prepared) => ({ ...passage, tokens: [...passage.tokens], titleTokens: [...passage.titleTokens] });
const SPARSE_OVER = 120;
/** A row of scores: whole for a small library, else its length and the scores that are not 0, by index. */
const scores = (row: number[]) => row.length <= SPARSE_OVER ? row : [row.length, row.flatMap((score, index) => score !== 0 ? [[index, score]] : [])];
const optional = (row: (number | null)[] | null) => row ? row.map((value) => value ?? undefined) as number[] : undefined;

/** data-room/sync.ts search(): the masking, the passages, retrieve over the lexical scores, as written there. */
function dataRoomSearch(query: string, documents: Document[], hosted: boolean, limit: number | null): Evidence[] {
  const masking = maskingOf(hosted);
  const candidates = answer.searchablePassages(documents, masking);
  return answer.retrieve(answer.lexicalScores(query, candidates, masking), candidates, undefined, limit ?? undefined);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
let syncChecked = 0;
const syncParted: string[] = [];
/** createDataRoomSync's own search over an index holding the same documents (file ids are the documents' ids), against
 * the core over the documents that sync builds from it (its own ids, one per distinct text). */
function checkWithSync(query: string, documents: Document[], hosted: boolean, limit: number | null): void {
  const files: Record<string, unknown> = {};
  const contents: Record<string, string[]> = {};
  for (const { id, name, passages } of documents) {
    const content = sha256(passages.join("\0"));
    contents[content] = passages;
    files[id] = { name, mimeType: "text/plain", modifiedTime: "t1", parents: ["root"], link: `https://drive.example/${id}`, content };
  }
  const state = { version: 1, folderId: "root", pageToken: "tok", folders: ["root"], files, contents };
  const sync = createDataRoomSync({
    config: { folderId: "root", intervalMinutes: 15, serviceAccount: () => null },
    drive: {}, extract: async () => ({ skipped: "unsupported-type" }), now: () => 0, log: { info() {}, warn() {} },
    index: { read: () => state, write() {} },
  });
  const own = sync.documents();
  const fileOf = new Map(Object.keys(files).map((fileId) => [sha256(`drive\0${fileId}\0t1`), fileId]));
  const theirs = sync.search(query, { limit: limit ?? undefined, masking: maskingOf(hosted) })
    .map(({ fileId, name, passage, text }) => ({ fileId, name, passage, text }));
  const ours = dataRoomSearch(query, own, hosted, limit).map(({ id, name, passage, quote }) => ({ fileId: fileOf.get(id), name, passage, text: quote }));
  syncChecked++;
  if (shown(theirs) !== shown(ours) && syncParted.length < 5) syncParted.push(shown({ query, theirs, ours }));
}

const libraries = request.libraries.map((documents) => maskings.map((masking) => {
  const candidates = answer.searchablePassages(documents, masking);
  return {
    prepared: shown(candidates.map(prepared)),
    texts: shown(answer.knowledgePassageTexts(documents, masking.hosted)),
  };
}));
const libraryAnswers = request.libraries.map((documents, index) => ({
  local: libraries[index]![0]!, hosted: libraries[index]![1]!,
  editions: shown(documents.map(({ name }) => answer.documentEdition(name))),
  newer: shown([...answer.newerEditions(documents)]),
}));

const questions = request.questions.map((asked) => {
  const masking = maskingOf(asked.hosted);
  const documents = request.libraries[asked.library]!;
  const superseded = answer.supersededDocuments(documents, asked.question);
  const candidates = answer.searchablePassages(documents.filter(({ id }) => !superseded.has(id)), masking);
  const lexical = answer.lexicalScores(asked.question, candidates, masking);
  const semantic = asked.semantic ?? undefined;
  const evidence = answer.retrieve(lexical, candidates, semantic, asked.limit ?? undefined);
  const wanted = new Set(answer.terms(masking.text(`${asked.question} ${asked.extra}`)));
  const more = answer.followUpEvidence(lexical, candidates, semantic, evidence, wanted, asked.followLimit ?? undefined);
  const rows = [lexical, ...asked.rows.map((other) => answer.lexicalScores(other, candidates, masking))];
  const cached = asked.cached?.slice(0, candidates.length);
  const out: Record<string, string> = {
    terms: shown(answer.terms(asked.question)),
    parts: shown(answer.questionParts(asked.question)),
    superseded: shown([...superseded]),
    lexical: shown(scores(lexical)),
    rows: shown(rows.slice(1).map(scores)),
    evidence: shown(evidence),
    more: shown(more),
    pool: shown(answer.rankingPool(rows, candidates, cached)),
  };
  if (asked.second) out.strongest = shown(answer.strongest(semantic, asked.second));
  if (asked.full) {
    const block = brief.passagesForBrief(asked.question, documents, asked.hosted);
    out.brief = shown(block);
    out.subject = shown(brief.subjectOf(`${asked.question}${block}`));
    out.search = shown(dataRoomSearch(asked.question, documents, asked.hosted, asked.limit));
    checkWithSync(asked.question, documents, asked.hosted, asked.limit);
  }
  return out;
});

const candidatesOf = (library: number, hosted: boolean) => answer.searchablePassages(request.libraries[library]!, maskingOf(hosted));
// Given scores and cached flags are written for every passage of the library, and cut here to the passages the masking
// keeps, as answerFromKnowledge's always are; similarities may be shorter (ragged).
const fitted = <T,>(values: T[], candidates: Prepared[]) => values.slice(0, candidates.length);

process.stdout.write(JSON.stringify({
  stopWords: [...answer.STOP_WORDS],
  marker: brief.PASSAGES_MARKER,
  libraries: libraryAnswers,
  questions,
  retrievals: request.retrievals.map(({ library, hosted, lexical, semantic, limit }) => {
    const candidates = candidatesOf(library, hosted);
    return shown(answer.retrieve(fitted(lexical, candidates), candidates, semantic ?? undefined, limit ?? undefined));
  }),
  followUps: request.followUps.map(({ library, hosted, lexical, semantic, tried, wanted, limit }) => {
    const candidates = candidatesOf(library, hosted);
    return shown(answer.followUpEvidence(fitted(lexical, candidates), candidates, semantic ?? undefined, tried, new Set(wanted), limit ?? undefined));
  }),
  pools: request.pools.map(({ library, hosted, rows, cached }) => {
    const candidates = candidatesOf(library, hosted);
    return shown(answer.rankingPool(rows.map((row) => fitted(row, candidates)), candidates, cached ? fitted(cached, candidates) : undefined));
  }),
  strongest: request.strongest.map(([first, second]) => shown(answer.strongest(optional(first), optional(second)))),
  texts: request.texts.map((text) => shown({ terms: answer.terms(text), parts: answer.questionParts(text), digits: asciiDigits(text) })),
  tokens: request.tokens.map((token) => answer.stem(token)),
  names: request.names.map((name) => shown(answer.documentEdition(name))),
  versions: request.versions.map(([left, right]) => shown(answer.compareVersions(left.map(Number), right.map(Number)))),
  pairs: request.pairs.map(([left, right]) => {
    const [first, second] = [answer.documentEdition(left), answer.documentEdition(right)];
    return first && second ? answer.newer(first, second) : null;
  }),
  editionSets: request.editionSets.map(({ documents, questions: asked }) => shown({
    newer: [...answer.newerEditions(documents)],
    superseded: asked.map((question) => [...answer.supersededDocuments(documents.map((document) => ({ ...document, passages: [] })), question)]),
  })),
  briefs: request.briefs.map(({ question, documents, hosted }) => shown(brief.passagesForBrief(question, documents, hosted))),
  searches: request.searches.map(({ query, documents, hosted, limit }) => {
    checkWithSync(query, documents, hosted, limit);
    return shown(dataRoomSearch(query, documents, hosted, limit));
  }),
  subjects: request.subjects.map((text) => brief.subjectOf(text)),
  sync: { checked: syncChecked, parted: syncParted },
}));
