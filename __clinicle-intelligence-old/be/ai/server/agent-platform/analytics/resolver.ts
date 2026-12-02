import type { CanonicalValue, SemanticMetric, SqlMappingDefinition, TimePreset } from "../../../shared/agent-platform.ts";
import { sqlObjectKey } from "../sql-guard.ts";
import { languageOf, type Language } from "./language.ts";

/** A published catalog the person and the bot are both granted. Nothing else is ever searched. */
export interface Catalog {
  mappingSetId: string;
  version: number;
  name: string;
  definition: SqlMappingDefinition;
}

/** A period as the question states it. Relative periods become calendar dates only when the planner knows the catalog's
 * time zone, so "today" is the asker's today, not the server's. */
export type TimeAsk =
  | { preset: TimePreset }
  | { from: string; to: string }
  | { lastDays: number }
  /** From that date to today, inclusive. */
  | { since: string }
  /** A rolling window of whole months or years ending today, for "last 3 months". */
  | { last: number; unit: "month" | "year" }
  /** This (0) or the previous (-1) calendar year or quarter. */
  | { calendar: "year" | "quarter"; offset: 0 | -1 }
  /** A named month; without a year, its latest occurrence that has started. */
  | { month: number; year?: number }
  /** An end without a start ("until 2026-11-01"): the planner asks for the start instead of guessing one. */
  | { until: string }
  /** More than one period in one question: the planner asks for one. */
  | { ambiguous: string[] };

type How = "exact" | "loose" | "typo";
type Period = "day" | "week" | "month";

/** "Top", "highest", "أكثر": rank a breakdown or a series by the measure instead of returning a total. */
export interface Rank { order: "asc" | "desc"; limit: number; tokens: number[]; period: Period | null }

export interface Resolution {
  language: Language;
  metrics: Array<{ catalog: Catalog; metric: SemanticMetric; score: number; matched: string; how: How; tokens: number[] }>;
  values: Array<{ catalog: Catalog; value: CanonicalValue; matched: string; how: How; tokens: number[] }>;
  /** Columns a "by" phrase names, with the question words that named them. */
  groupBy: Array<{ catalog: Catalog; object: string; column: string; matched: string; tokens: number[] }>;
  /** Approved columns the question names outside a "by" phrase ("which clinic has the most visits"), for a ranking. */
  mentions: Array<{ catalog: Catalog; object: string; column: string; matched: string; tokens: number[] }>;
  series: Period | null;
  rank: Rank | null;
  time: TimeAsk | null;
  /** Period words no time phrase explained ("fiscal year", "quarter 3"): the planner asks rather than answering for all time. */
  unclearTime: string[];
  unexplained: string[];
}

const ARABIC = /[؀-ۿ]/u;

/** Lowercase words without marks, punctuation or letter-form variants, so a question and a catalog phrase compare equal.
 * Arabic: alef, ya and ta-marbuta forms are unified, tatweel is dropped and Arabic-Indic digits become 0-9. */
export function normalize(text: string): string {
  return text.replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x06F0))
    .toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/ـ/gu, "").replace(/ٱ/gu, "ا").replace(/[ىی]/gu, "ي").replace(/ة/gu, "ه").replace(/ک/gu, "ك")
    .replace(/([؀-ۿ])(\d)/gu, "$1 $2").replace(/(\d)([؀-ۿ])/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}-]+/gu, " ").replace(/\s+/gu, " ").trim();
}

/** A light Arabic stemmer: the article with its attached prepositions, a long word's conjunction, and one plural, dual,
 * feminine or adjective ending. Broken plurals (أطباء, أقسام) are left alone: they belong in a column's synonyms. */
function arabicStem(word: string): string {
  let stemmed = word;
  for (const prefix of ["وال", "فال", "بال", "كال", "لل", "ال"]) {
    if (stemmed.startsWith(prefix) && stemmed.length - prefix.length >= 2) { stemmed = stemmed.slice(prefix.length); break; }
  }
  if (stemmed === word && stemmed.startsWith("و") && stemmed.length >= 5) stemmed = stemmed.slice(1);
  for (const suffix of ["ات", "ون", "ين", "ان", "يه", "ها", "ه", "ي"]) {
    if (stemmed.endsWith(suffix) && stemmed.length - suffix.length >= 3) { stemmed = stemmed.slice(0, -suffix.length); break; }
  }
  return stemmed;
}

export function stem(word: string): string {
  if (ARABIC.test(word)) return arabicStem(word);
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

const stems = (text: string) => normalize(text).split(" ").filter(Boolean).map(stem);
const stemOf = (word: string) => stem(normalize(word));

/** An Arabic word with its attached conjunction and preposition folded into the article, so "بالأمس" and "للشهر" read as
 * "الأمس" and "الشهر" in the period phrases below. Latin words are unchanged. */
export function clitic(word: string): string {
  if (!ARABIC.test(word)) return word;
  if (/^[وف]?[بلك]?ال./u.test(word)) return word.replace(/^[وف]?[بلك]?ال/u, "ال");
  if (/^[وف]?لل./u.test(word)) return word.replace(/^[وف]?لل/u, "ال");
  return word;
}

/** Optimal string alignment distance: insertions, deletions, substitutions and adjacent transpositions. */
export function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i]![j] = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i]![j] = Math.min(rows[i]![j]!, rows[i - 2]![j - 2]! + 1);
    }
  }
  return rows[a.length]![b.length]!;
}

const typoClose = (word: string, target: string) => {
  if (target.length < 5 || word.length < 4 || word[0] !== target[0]) return false;
  return editDistance(word, target) <= (target.length >= 10 ? 2 : 1);
};

/** How a phrase occurs in the question (as a run of words, as all of its words, or with a near miss in a long word) and
 * which question words it used. */
export function locate(question: string[], phrase: string[]): { how: How; tokens: number[] } | null {
  if (!phrase.length) return null;
  for (let start = 0; start + phrase.length <= question.length; start++) {
    if (phrase.every((word, offset) => question[start + offset] === word)) return { how: "exact", tokens: phrase.map((_, offset) => start + offset) };
  }
  if (phrase.every((word) => question.includes(word))) return { how: "loose", tokens: phrase.map((word) => question.indexOf(word)) };
  const near = phrase.map((word) => question.indexOf(word) >= 0 ? question.indexOf(word) : question.findIndex((candidate) => typoClose(candidate, word)));
  return near.every((index) => index >= 0) ? { how: "typo", tokens: near } : null;
}

export function phraseMatch(question: string[], phrase: string[]): How | null {
  return locate(question, phrase)?.how ?? null;
}

const SCORE: Record<How, number> = { exact: 100, loose: 50, typo: 30 };
const FILLER = new Set([
  "what", "whats", "which", "who", "how", "many", "much", "is", "are", "was", "were", "be", "been", "the", "a", "an", "of", "our", "my", "your", "their",
  "its", "it", "this", "that", "these", "those", "there", "here", "do", "does", "did", "have", "has", "had", "show", "me", "give", "tell", "list", "get",
  "find", "i", "we", "us", "you", "please", "and", "or", "but", "also", "only", "just", "then", "so", "about", "for", "in", "on", "at", "by", "per", "with",
  "to", "from", "into", "as", "than", "each", "every", "all", "any", "total", "number", "count", "amount", "instead", "same", "again", "now", "more", "less",
  "today", "yesterday", "week", "month", "day", "year", "time", "ever", "overall", "last", "past", "previous", "current", "daily", "weekly", "monthly",
  "since", "until", "between", "during", "over", "far", "split", "broken", "down",
  // Added in V2: words the period phrases and read-request lead-ins use.
  "quarter", "update", "latest", "till", "through", "before", "after", "starting",
  // Arabic: question and function words, the count and total words, and the period words.
  "ما", "ماذا", "كم", "كيف", "هل", "من", "في", "على", "الى", "إلى", "عن", "مع", "هو", "هي", "هم", "هذا", "هذه", "ذلك", "تلك", "التي", "الذي", "الذين",
  "و", "او", "أو", "ام", "ثم", "كل", "جميع", "عدد", "مجموع", "اجمالي", "إجمالي", "الكلي", "اعرض", "اعطني", "أعطني", "اظهر", "أظهر", "اريد", "أريد", "نريد",
  "لي", "لنا", "يا", "فضلك", "سمحت", "لو", "رجاء", "حسب", "بحسب", "لكل", "خلال", "منذ", "بين", "حتى", "اليوم", "أمس", "امس", "البارحة", "الأسبوع",
  "الشهر", "السنة", "العام", "الماضي", "الماضية", "الحالي", "الحالية", "الجاري", "آخر", "الأخير", "الأخيرة", "أيام", "يوم", "كان", "كانت", "يكون", "تم",
  "لدينا", "عندنا", "عند", "أن", "ان", "قد", "فقط", "أيضا", "الآن", "موزعة", "مقسمة", "ضمن", "فيها", "فيه", "لها", "له", "شهر", "أسبوع", "سنة", "عام",
  "أي", "اي", "لدي", "لديه", "لديها", "لديهم", "حيث", "يوجد", "توجد", "هناك", "حدثني", "أخبرني", "اخبرني", "قل", "تفاصيل", "اطلعني",
].map(stemOf));

/** The words of a text that say what it is about: stemmed, without question words, period words and numbers. Two
 * questions with the same content words ask for the same thing in different periods or word order. */
export const contentStems = (text: string): string[] => stems(text).filter((word) => !FILLER.has(word) && !/^[\d-]+$/u.test(word));
/** The stems of a phrase, as the resolver compares them. */
export const phraseStems = (text: string): string[] => stems(text);

function vocabulary(catalog: Catalog): Set<string> {
  const { definition } = catalog;
  return new Set([
    ...(definition.metrics ?? []).flatMap(({ id, name, synonyms }) => [id.replace(/_/gu, " "), name, ...(synonyms ?? [])]),
    ...definition.objects.flatMap(({ name, columns }) => [name.replace(/[._]/gu, " "), ...columns.flatMap((column) => [column.name, ...(column.synonyms ?? [])])]),
    ...(definition.values ?? []).flatMap(({ canonical, aliases }) => [canonical, ...aliases]),
  ].flatMap(stems));
}
const WEEKDAYS = new Set(["day", "daily", "week", "weekly", "month", "monthly"]);

/** Words of a question that phrase patterns can claim; a claimed word is not claimed again. */
class Phrases {
  readonly text: string;
  readonly tokens: string[];
  readonly taken = new Set<number>();
  private readonly starts: number[] = [];
  constructor(tokens: string[]) {
    this.tokens = tokens;
    let at = 0;
    for (const token of tokens) { this.starts.push(at); at += token.length + 1; }
    this.text = tokens.join(" ");
  }
  private tokensOf(start: number, end: number): number[] {
    const found: number[] = [];
    for (let index = 0; index < this.tokens.length; index++) {
      const from = this.starts[index]!;
      if (from < end && from + this.tokens[index]!.length > start) found.push(index);
    }
    return found;
  }
  /** Every match of `pattern` over words nothing has claimed yet; its words become claimed. */
  take(pattern: RegExp): Array<{ groups: string[]; tokens: number[]; text: string }> {
    const found: Array<{ groups: string[]; tokens: number[]; text: string }> = [];
    for (const match of this.text.matchAll(pattern)) {
      const tokens = this.tokensOf(match.index, match.index + match[0].length);
      if (!tokens.length || tokens.some((token) => this.taken.has(token))) continue;
      for (const token of tokens) this.taken.add(token);
      found.push({ groups: match.slice(1).map((group) => group ?? ""), tokens, text: match[0] });
    }
    return found;
  }
}

/** A pattern bounded by whole words of the normalized question (JavaScript's \b does not see Arabic letters). */
const words = (pattern: string) => new RegExp(`(?<![^ ])(?:${pattern})(?![^ ])`, "gu");

const DATE = "(\\d{4}-\\d{2}-\\d{2})";
const YEAR = "((?:19|20)\\d{2})";
const COUNT_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const MONTHS: Array<[RegExp | string, number]> = [
  ["january|jan", 1], ["february|feb", 2], ["march|mar", 3], ["april|apr", 4], ["may", 5], ["june|jun", 6], ["july|jul", 7], ["august|aug", 8],
  ["september|sept|sep", 9], ["october|oct", 10], ["november|nov", 11], ["december|dec", 12],
  ["يناير|كانون الثاني", 1], ["فبراير|شباط", 2], ["مارس|اذار", 3], ["ابريل|نيسان", 4], ["مايو|ايار", 5], ["يونيو|حزيران", 6], ["يوليو|تموز", 7],
  ["اغسطس|اب", 8], ["سبتمبر|ايلول", 9], ["اكتوبر|تشرين الاول", 10], ["نوفمبر|تشرين الثاني", 11], ["ديسمبر|كانون الاول", 12],
];
const SHORT_MONTH = new Set(["jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "may", "march"]);
const UNITS: Record<string, "day" | "week" | "month" | "year"> = {
  day: "day", days: "day", week: "week", weeks: "week", month: "month", months: "month", year: "year", years: "year",
  ايام: "day", يوم: "day", يوما: "day", اسابيع: "week", اسبوع: "week", اسبوعا: "week", اشهر: "month", شهور: "month", شهر: "month", شهرا: "month",
  سنوات: "year", سنين: "year", سنه: "year", اعوام: "year", عام: "year", عاما: "year",
};
const DUALS: Record<string, "day" | "week" | "month" | "year"> = { يومين: "day", اسبوعين: "week", شهرين: "month", سنتين: "year", عامين: "year" };

const shiftIso = (iso: string, days: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
};

/** Every period phrase of the question, English and Arabic; more than one distinct period is reported, not resolved. */
function periods(text: Phrases): TimeAsk | null {
  const found: Array<{ ask: TimeAsk; text: string }> = [];
  const add = (ask: TimeAsk, matched: string) => found.push({ ask, text: matched });
  const since = "since|from|starting|starting from|beginning|as of|منذ|من|ابتداء من|اعتبارا من|بدءا من|بدء من";
  const until = "until|till|up to|through|before|by|حتى|لغايه|الى|قبل";
  const between = "between|from|بين|من";
  const and = "and|to|until|till|through|-|و|الى|حتى|لغايه";
  for (const { groups, text: matched } of text.take(words(`(?:${between}) ${DATE} (?:${and}) ${DATE}`))) {
    const [a, b] = [groups[0]!, groups[1]!].sort();
    add({ from: a!, to: b! }, matched);
  }
  const loose = text.take(words(`(?:(?:${since}|${until}|after|بعد|on|في|يوم|بتاريخ) )?${DATE}`));
  if (loose.length >= 2) {
    const [a, b] = loose.map(({ groups }) => groups[0]!).sort();
    add({ from: a!, to: b! }, loose.map(({ text: matched }) => matched).join(" "));
  } else if (loose.length === 1) {
    const { text: matched, groups } = loose[0]!;
    const lead = matched.slice(0, matched.length - groups[0]!.length).trim();
    if (new RegExp(`^(?:${since})$`, "u").test(lead)) add({ since: groups[0]! }, matched);
    else if (lead === "after" || lead === "بعد") add({ since: shiftIso(groups[0]!, 1) }, matched);
    else if (new RegExp(`^(?:${until})$`, "u").test(lead)) add({ until: groups[0]! }, matched);
    else add({ from: groups[0]!, to: groups[0]! }, matched);
  }
  for (const { groups, text: matched } of text.take(words(`(?:${between}) (?:(?:the )?years? |عام |سنه |العام )?${YEAR} (?:${and}) ${YEAR}`))) {
    const [a, b] = [groups[0]!, groups[1]!].sort();
    add({ from: `${a}-01-01`, to: `${b}-12-31` }, matched);
  }
  for (const { groups, text: matched } of text.take(words(`(?:since|منذ|من) (?:(?:the )?year |عام |سنه |العام |السنه )?${YEAR}`))) add({ since: `${groups[0]}-01-01` }, matched);
  for (const [names, month] of MONTHS) {
    for (const { groups, text: matched } of text.take(words(`(?:(?:in|during|for|of|the|month|month of|في|خلال|شهر|لشهر) )*(${names})(?: ${YEAR})?`))) {
      const name = groups[0]!;
      const bare = !groups[1] && !/^(?:in|during|for|of|the|month|في|خلال|شهر|لشهر) /u.test(matched);
      if (bare && SHORT_MONTH.has(name)) continue;
      add(groups[1] ? { month, year: Number(groups[1]) } : { month }, matched);
    }
  }
  for (const { groups, text: matched } of text.take(words(`(?:(?:in|during|for|of|the|year|في|خلال|عام|سنه|العام|السنه|لعام|لسنه) )*${YEAR}`))) {
    add({ from: `${groups[0]}-01-01`, to: `${groups[0]}-12-31` }, matched);
  }
  const rolling = (count: number, unit: "day" | "week" | "month" | "year", matched: string) => {
    if (count < 1 || count > 999) return;
    if (unit === "day") add(count === 7 ? { preset: "last_7_days" } : count === 30 ? { preset: "last_30_days" } : { lastDays: count }, matched);
    else if (unit === "week") add({ lastDays: count * 7 }, matched);
    else add({ last: count, unit }, matched);
  };
  const english = `(\\d{1,3}|${Object.keys(COUNT_WORDS).join("|")}) (days?|weeks?|months?|years?)`;
  for (const { groups, text: matched } of text.take(words(`(?:the )?(?:last|past|previous) ${english}`))) {
    rolling(/^\d+$/u.test(groups[0]!) ? Number(groups[0]) : COUNT_WORDS[groups[0]!]!, UNITS[groups[1]!]!, matched);
  }
  const arabicUnits = Object.keys(UNITS).filter((unit) => ARABIC.test(unit)).join("|");
  for (const { groups, text: matched } of text.take(words(`(?:(?:خلال|في) )?(?:الاخير |الماضي )?(?:اخر|الاخيره) (\\d{1,3}) (${arabicUnits})(?: (?:الاخيره|الماضيه|الاخير|الماضي))?`))) {
    rolling(Number(groups[0]), UNITS[groups[1]!]!, matched);
  }
  for (const { groups, text: matched } of text.take(words(`(?:(?:خلال|في) )?(\\d{1,3}) (${arabicUnits}) (?:الاخيره|الماضيه|الاخير|الماضي)`))) {
    rolling(Number(groups[0]), UNITS[groups[1]!]!, matched);
  }
  for (const { groups, text: matched } of text.take(words(`(?:(?:خلال|في) )?(?:(?:اخر|الاخيره) )?(${Object.keys(DUALS).join("|")})(?: (?:الاخيرين|الماضيين|الماضيه|الاخيره))?`))) {
    if (/اخر|الاخير|الماضي|خلال/u.test(matched)) rolling(2, DUALS[groups[0]!]!, matched);
  }
  const presets: Array<[string, TimeAsk]> = [
    ["today|اليوم", { preset: "today" }],
    ["yesterday|امس|الامس|البارحه", { preset: "yesterday" }],
    ["(?:this|current) week|هذا الاسبوع|الاسبوع الحالي|الاسبوع الجاري", { preset: "this_week" }],
    ["(?:last|previous|past) week|الاسبوع الماضي|الاسبوع السابق|الاسبوع المنصرم", { preset: "last_week" }],
    ["(?:this|current) month|هذا الشهر|الشهر الحالي|الشهر الجاري", { preset: "this_month" }],
    ["(?:last|previous|past) month|الشهر الماضي|الشهر السابق|الشهر المنصرم", { preset: "last_month" }],
    ["(?:this|current) year|هذه السنه|هذا العام|هذه العام|السنه الحاليه|العام الحالي|العام الجاري|السنه الجاريه", { calendar: "year", offset: 0 }],
    ["(?:last|previous|past) year|السنه الماضيه|العام الماضي|العام السابق|السنه السابقه|العام المنصرم", { calendar: "year", offset: -1 }],
    ["(?:this|current) quarter|هذا الربع|الربع الحالي|الربع الجاري", { calendar: "quarter", offset: 0 }],
    ["(?:last|previous|past) quarter|الربع الماضي|الربع السابق", { calendar: "quarter", offset: -1 }],
  ];
  for (const [pattern, ask] of presets) for (const { text: matched } of text.take(words(pattern))) add(ask, matched);
  for (const { text: matched } of text.take(words("year to date|ytd|منذ بدايه السنه|منذ بدايه العام"))) add({ calendar: "year", offset: 0 }, matched);
  for (const { text: matched } of text.take(words("all time|ever|in total|overall|طوال الوقت|كل الوقت|على الاطلاق|منذ البدايه"))) add({ preset: "all_time" }, matched);

  const distinct = new Map(found.map((entry) => [JSON.stringify(entry.ask), entry]));
  if (distinct.size > 1) distinct.delete(JSON.stringify({ preset: "all_time" }));
  if (distinct.size > 1) return { ambiguous: [...distinct.values()].map(({ text: matched }) => matched) };
  return [...distinct.values()][0]?.ask ?? null;
}

/** "Daily", "per month", "يومياً", "حسب الشهر": a trend over time. */
function seriesOf(text: Phrases): Period | null {
  const english = text.take(words("(daily|weekly|monthly)|(?:per|each|every|by|for each|split by|broken down by) (?:the )?(day|week|month)"));
  const arabic = text.take(words("(يوميا|يومي|يوميه|اسبوعيا|اسبوعي|اسبوعيه|شهريا|شهري|شهريه)|(?:حسب|بحسب|لكل|كل|على مستوى) (يوم|اليوم|اسبوع|الاسبوع|شهر|الشهر)"));
  const word = [...english, ...arabic].map(({ groups }) => groups.find(Boolean) ?? "")[0];
  if (!word) return null;
  if (/^(?:day|daily)|^(?:ال)?يوم/u.test(word)) return "day";
  if (/^week|^(?:ال)?اسبوع/u.test(word)) return "week";
  return "month";
}

const HIGH = new Set(["top", "highest", "most", "largest", "biggest", "greatest", "best", "اعلى", "الاعلى", "اكثر", "الاكثر", "اكبر", "الاكبر", "افضل", "الافضل"].map(stemOf));
const LOW = new Set(["lowest", "least", "fewest", "smallest", "worst", "bottom", "اقل", "الاقل", "ادنى", "الادنى", "اصغر", "الاصغر", "اسوا"].map(stemOf));
const AVERAGE = new Set(["average", "avg", "mean", "متوسط", "معدل"].map(stemOf));
const MAXIMUM = new Set(["maximum", "max", "longest", "اقصى", "اطول"].map(stemOf));
const MINIMUM = new Set(["minimum", "min", "shortest", "ادنى", "اقصر"].map(stemOf));
const PERIOD_WORDS: Record<string, Period> = { day: "day", week: "week", month: "month", يوم: "day", اسبوع: "week", شهر: "month" };
/** Period words that, left unexplained, would silently mean "all time". */
const UNCLEAR_PERIOD = new Set(["week", "month", "year", "quarter", "fortnight", "fiscal", "fy", "اسبوع", "اسابيع", "شهر", "اشهر", "شهور", "سنه", "سنو", "عام", "اعوام", "ربع"].map(stemOf));

function rankOf(text: Phrases, stemmed: string[]): Rank | null {
  const index = stemmed.findIndex((word, at) => !text.taken.has(at) && (HIGH.has(word) || LOW.has(word)));
  if (index < 0) return null;
  const order = HIGH.has(stemmed[index]!) ? "desc" : "asc";
  const tokens = [index];
  let limit = 1;
  for (const neighbour of [index + 1, index - 1]) {
    const word = text.tokens[neighbour];
    if (word && /^\d{1,3}$/u.test(word) && !text.taken.has(neighbour)) { limit = Math.min(Math.max(Number(word), 1), 100); tokens.push(neighbour); break; }
    if (word && COUNT_WORDS[word] && !text.taken.has(neighbour)) { limit = COUNT_WORDS[word]!; tokens.push(neighbour); break; }
  }
  for (const token of tokens) text.taken.add(token);
  // "Which month had the most visits": a period word nothing else claimed ranks a series ("today" was claimed as a period).
  const period = stemmed.findIndex((word, at) => !text.taken.has(at) && PERIOD_WORDS[word]);
  let periodOf: Period | null = null;
  if (period >= 0) { periodOf = PERIOD_WORDS[stemmed[period]!]!; text.taken.add(period); tokens.push(period); }
  return { order, limit, tokens, period: periodOf };
}

export function parseTime(text: string): TimeAsk | null {
  const tokens = normalize(text).split(" ").filter(Boolean);
  const phrases = new Phrases(tokens.map(clitic));
  seriesOf(phrases);
  return periods(phrases);
}

// V2 adds a bare "each" ("did each clinic have") and "في كل": V1 read them as no breakdown and answered one total.
const ENGLISH_GROUPING = /\b(?:by|per|each|for each|split by|broken down by)\s+([\p{L}\p{N} ]+?)(?=\s+(?:today|yesterday|this|last|past|in|for|during|over|since|between|from|on)\b|$)/u;
const ARABIC_GROUPING = /(?<![^ ])(?:حسب|بحسب|لكل|في كل|موزعه حسب|مقسمه حسب|على مستوى)\s+([\p{L}\p{N} ]+?)(?=\s+(?:اليوم|امس|الامس|هذا|هذه|الشهر|الاسبوع|السنه|العام|في|خلال|منذ|من|بين|اخر|الماضي|الحالي|عن)(?![^ ])|$)/u;

export function resolve(question: string, catalogs: readonly Catalog[]): Resolution {
  const asked = normalize(question).split(" ").filter(Boolean);
  const stemmed = asked.map(stem);
  const text = new Phrases(asked.map(clitic));
  const series = seriesOf(text);
  const time = periods(text);
  const rank = rankOf(text, stemmed);
  const resolution: Resolution = {
    language: languageOf(question), metrics: [], values: [], groupBy: [], mentions: [], series, rank, time, unclearTime: [], unexplained: [],
  };
  if (rank?.period && !series) resolution.series = rank.period;
  const known = new Set<string>();
  const normalized = normalize(question);
  const grouping = ENGLISH_GROUPING.exec(normalized) ?? ARABIC_GROUPING.exec(asked.map(clitic).join(" "));
  for (const catalog of catalogs) {
    for (const word of vocabulary(catalog)) known.add(word);
    for (const metric of catalog.definition.metrics ?? []) {
      let best: { score: number; matched: string; how: How; tokens: number[] } | null = null;
      for (const phrase of [metric.name, metric.id.replace(/_/gu, " "), ...(metric.synonyms ?? [])]) {
        const tokens = stems(phrase);
        const found = locate(stemmed, tokens);
        // Only the words that say what is counted weigh: "عدد الزيارات" (number of visits) is as specific as "الزيارات", so it
        // no longer ties with "الزيارات المكتملة" and asks which one (V1 weighed every word).
        const score = found ? SCORE[found.how] + 10 * tokens.filter((token) => !FILLER.has(token)).length : 0;
        if (found && (!best || score > best.score)) best = { score, matched: phrase, ...found };
      }
      if (best) resolution.metrics.push({ catalog, metric, ...best });
    }
    for (const value of catalog.definition.values ?? []) {
      for (const phrase of [value.canonical, ...value.aliases]) {
        const found = locate(stemmed, stems(phrase));
        if (found) { resolution.values.push({ catalog, value, matched: phrase, ...found }); break; }
      }
    }
    if (grouping) {
      const phrase = stems(grouping[1]!);
      const first = phrase[0] ?? "";
      if (phrase.length === 1 && (WEEKDAYS.has(first) || PERIOD_WORDS[first])) {
        resolution.series ??= PERIOD_WORDS[first] ?? (first.startsWith("day") || first === "daily" ? "day" : first.startsWith("week") ? "week" : "month");
      } else {
        // A column the phrase names ("each clinic" → clinic) comes before one whose longer name merely contains the phrase
        // ("clinic" inside clinic_city, "type" inside visit_type), which counts only when nothing names a column, and never
        // for an identifier or the time column: "per visit" names the row, not a breakdown.
        for (const object of catalog.definition.objects) {
          const named = (column: (typeof object.columns)[number], contains: boolean) => [column.name, ...(column.synonyms ?? [])]
            .find((name) => contains ? phraseMatch(stems(name), phrase) === "exact" : phraseMatch(phrase, stems(name)) === "exact");
          const columns = object.columns.filter((column) => column.role !== "text");
          let found = columns.flatMap((column) => { const match = named(column, false); return match ? [{ column, match }] : []; });
          if (!found.length) {
            found = columns.filter((column) => column.role !== "identifier" && column.role !== "time")
              .flatMap((column) => { const match = named(column, true); return match ? [{ column, match }] : []; });
          }
          for (const { column, match } of found) {
            resolution.groupBy.push({ catalog, object: object.name, column: column.name, matched: match, tokens: locate(stemmed, phrase)?.tokens ?? [] });
          }
        }
      }
    }
    if (rank) {
      for (const object of catalog.definition.objects) {
        for (const column of object.columns) {
          if (column.role === "text" || column.role === "identifier" || column.role === "time") continue;
          for (const name of [column.name, ...(column.synonyms ?? [])]) {
            const found = locate(stemmed, stems(name));
            if (found?.how === "exact" && !found.tokens.some((token) => text.taken.has(token))) {
              resolution.mentions.push({ catalog, object: object.name, column: column.name, matched: name, tokens: found.tokens });
              break;
            }
          }
        }
      }
    }
  }
  // "Amman Central Clinic" names the clinic, not also the city Amman: a value whose words all sit inside a longer value's
  // match is dropped (V1 filtered by both).
  resolution.values = resolution.values.filter((entry) => !resolution.values.some((other) => other !== entry
    && other.tokens.length > entry.tokens.length && entry.tokens.every((token) => other.tokens.includes(token))));
  resolution.metrics.sort((a, b) => b.score - a.score);
  resolution.mentions.sort((a, b) => Math.min(...a.tokens) - Math.min(...b.tokens));
  const used = new Set([...resolution.metrics, ...resolution.values].flatMap(({ tokens }) => tokens));
  const aggregations = new Set(resolution.metrics.map(({ metric }) => metric.aggregation));
  const ranked = Boolean(rank && (rank.period || resolution.mentions.length || resolution.groupBy.length));
  // A ranking word explains itself only when there is something to rank; an aggregation word only when a matched metric
  // aggregates that way ("average" beside an average metric), so "average visits" over a count is still reported.
  const explained = (word: string, index: number) => {
    if (used.has(index) || (text.taken.has(index) && (!rank?.tokens.includes(index) || ranked))) return true;
    if (AVERAGE.has(word)) return aggregations.has("avg");
    if (MAXIMUM.has(word)) return aggregations.has("max");
    if (MINIMUM.has(word)) return aggregations.has("min");
    return FILLER.has(word) || known.has(word) || (HIGH.has(word) && aggregations.has("max")) || (LOW.has(word) && aggregations.has("min"));
  };
  resolution.unexplained = asked.filter((word, index) => !explained(stemmed[index]!, index) && !/^[\d-]+$/u.test(word));
  const grouped = new Set(grouping ? stems(grouping[1]!) : []);
  resolution.unclearTime = asked.filter((_, index) => UNCLEAR_PERIOD.has(stemmed[index]!) && !text.taken.has(index) && !used.has(index) && !grouped.has(stemmed[index]!));
  return resolution;
}

export const sameObject = (a: string, b: string) => sqlObjectKey(a) === sqlObjectKey(b);
