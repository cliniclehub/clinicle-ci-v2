// Which script and language a text is written in, so a question in one script (Arabic) can be searched in documents
// written in another (English). Words in different scripts never match, so such a question is translated first; a small
// local model translates reliably only when it is told the target language by name, so the language is found here.

const SCRIPT_LANGUAGES = {
  Arabic: "Arabic", Cyrillic: "Russian", Greek: "Greek", Hebrew: "Hebrew", Hangul: "Korean", Devanagari: "Hindi", Thai: "Thai",
} as const;
/** Chinese and Japanese share Han characters; Japanese is told apart by its kana. */
const CJK = "Han";
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const LATIN_LANGUAGES = {
  English: "the and of to is are for with that this from your be not or",
  French: "le la les des et est une pour dans que du avec sur pas vous",
  Spanish: "el la los las y es una para que del con por como se sus",
  German: "der die das und ist nicht mit für den von zu ein eine sie",
  Portuguese: "o a os as e é uma para que do da com não em por",
  Italian: "il la le gli e è una per che del della con non di sono",
} as const;
const LATIN_STOPWORDS = Object.entries(LATIN_LANGUAGES).map(([language, words]) => [language, new Set(words.split(" "))] as const);

export type Script = "Latin" | typeof CJK | keyof typeof SCRIPT_LANGUAGES;
const PATTERNS: Array<[Script, RegExp]> = [
  ["Latin", /\p{Script=Latin}/gu],
  [CJK, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu],
  ...Object.keys(SCRIPT_LANGUAGES).map((script) => [script as Script, new RegExp(`\\p{Script=${script}}`, "gu")] as [Script, RegExp]),
];

/** The script most of the text's letters are in; undefined when it has no letters in a known script. */
export function dominantScript(text: string): Script | undefined {
  let best: Script | undefined;
  let most = 0;
  for (const [script, pattern] of PATTERNS) {
    const count = text.match(pattern)?.length ?? 0;
    if (count > most) [best, most] = [script, count];
  }
  return best;
}

/** The language's English name ("English", "Arabic"), for telling a model what to translate into; undefined when it
 * cannot be told (too few words, or a Latin-script language not listed). */
export function textLanguage(text: string): string | undefined {
  const script = dominantScript(text);
  if (!script) return undefined;
  if (script === CJK) return (text.match(KANA)?.length ?? 0) * 5 >= (text.match(PATTERNS[1]![1])?.length ?? 0) ? "Japanese" : "Chinese";
  if (script !== "Latin") return SCRIPT_LANGUAGES[script];
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const [first, second] = LATIN_STOPWORDS.map(([language, stop]) => ({ language, hits: words.filter((word) => stop.has(word)).length }))
    .sort((left, right) => right.hits - left.hits);
  return first && first.hits >= 3 && first.hits > (second?.hits ?? 0) * 1.5 ? first.language : undefined;
}

/** Arabic-Indic and Persian digits (٤٠, ۴۰) and the Arabic decimal and thousands separators as ASCII, so "٤٠" in an
 * Arabic question is the 40 of an English document. */
export function asciiDigits(text: string): string {
  return text.replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) & 0xF))
    .replaceAll("٫", ".").replaceAll("٬", ",");
}
