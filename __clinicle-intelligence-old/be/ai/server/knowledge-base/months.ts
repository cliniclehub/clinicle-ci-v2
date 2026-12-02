// A question about one reporting month must not be answered from another month's figures: "How many admissions in
// November?" answered from the October report is the wrong number, however exactly it is quoted. Months are read in
// English, Spanish and Arabic and compared by number, so an Arabic question can match an English report.
import { asciiDigits } from "./language.ts";

const NAMES: Array<[number, string[]]> = [
  [1, ["january", "enero", "يناير", "كانون الثاني"]],
  [2, ["february", "febrero", "فبراير", "شباط"]],
  [3, ["march", "marzo", "مارس", "آذار"]],
  [4, ["april", "abril", "أبريل", "ابريل", "نيسان"]],
  [5, ["may", "mayo", "مايو", "أيار"]],
  [6, ["june", "junio", "يونيو", "حزيران"]],
  [7, ["july", "julio", "يوليو", "تموز"]],
  [8, ["august", "agosto", "أغسطس", "آب"]],
  [9, ["september", "septiembre", "setiembre", "سبتمبر", "أيلول"]],
  [10, ["october", "octubre", "أكتوبر", "اكتوبر", "تشرين الأول"]],
  [11, ["november", "noviembre", "نوفمبر", "تشرين الثاني"]],
  [12, ["december", "diciembre", "ديسمبر", "كانون الأول"]],
];
const NUMBER = new Map(NAMES.flatMap(([month, names]) => names.map((name) => [name, month] as const)));
/** Words that are a month only in a month's company: "May I…", "may be", the verb مارس ("practised"), آب. */
const AMBIGUOUS = new Set(["may", "مارس", "آب"]);
// Longest names first, so "كانون الثاني" wins over a shorter overlap.
const NAME = [...NUMBER.keys()].sort((left, right) => right.length - left.length).map((name) => name.replace(/ /gu, "\\s+")).join("|");
const MONTH = new RegExp(`(?<![\\p{L}\\p{N}])(${NAME})(?![\\p{L}])`, "giu");
const BEFORE = /(?:\b(?:in|for|during|through|throughout|from|of|since|until|till|by|before|after|en|de|desde|hasta|durante)\s+(?:the\s+month\s+of\s+|el\s+mes\s+de\s+)?|(?:شهر|في)\s+|\d\s*)$/iu;
const AFTER = /^(?:\s*,?\s*\d|\s+(?:report|update|figures|data|rota|audit|review|census|summary|meeting|returns?)\b)/iu;

/** The months a text names, as numbers 1–12. */
export function monthsIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const match of text.matchAll(MONTH)) {
    const name = match[1]!.toLowerCase().replace(/\s+/gu, " ");
    const month = NUMBER.get(name);
    if (!month) continue;
    if (AMBIGUOUS.has(name) && !BEFORE.test(text.slice(0, match.index)) && !AFTER.test(text.slice(match.index + match[0].length))) continue;
    found.add(month);
  }
  return found;
}

const YEAR = /(?<![\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])/gu;
// A year the question limits itself to: after a month ("November 2025"), or after in, for, during, from, fiscal year and
// the like in English, Spanish or Arabic. "Since 2020" or a policy number is not a reporting period.
const DATED_YEAR = new RegExp(
  `(?:(?<![\\p{L}])(?:${NAME})\\s*,?\\s*|(?<![\\p{L}])(?:in|for|during|from|fiscal\\s+year|calendar\\s+year|fy|en|del|durante|año|عام|سنة|لعام|لسنة|في)\\s+)((?:19|20)\\d{2})(?![\\p{L}\\p{N}])`,
  "giu",
);

/** The years a question limits itself to. */
export function askedYears(question: string): Set<string> {
  return new Set([...question.matchAll(DATED_YEAR)].map((match) => match[1]!));
}

/** False when the question asks about exactly one month (or one year) and the quote, or failing that its passage, or
 * failing that its file's name, names months (or years) but not that one. A question naming none, or several, is not
 * limited: the October report does not answer November, and 2025's figures do not answer 2026. */
export function matchesQuestionMonth(asked: string, quote: string, passage: string, fileName = ""): boolean {
  // "٢٠٢٥" in an Arabic question is the year 2025 of an English report.
  const question = asciiDigits(asked);
  const months = monthsIn(question);
  if (months.size === 1) {
    const [wanted] = months;
    for (const text of [quote, passage, fileName]) {
      const named = monthsIn(text);
      if (named.size) {
        if (!named.has(wanted!)) return false;
        break;
      }
    }
  }
  const years = askedYears(question);
  if (years.size === 1) {
    const [wanted] = years;
    for (const text of [quote, passage, fileName]) {
      const named = new Set(text.match(YEAR) ?? []);
      if (named.size) return named.has(wanted!);
    }
  }
  return true;
}
