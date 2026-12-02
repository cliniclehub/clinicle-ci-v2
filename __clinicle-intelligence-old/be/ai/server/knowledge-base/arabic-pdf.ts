// Arabic as pdf.js reads it from many PDFs (Chrome, Word, most report tools): each glyph is a presentation form
// (U+FB50–U+FDFF, U+FE70–U+FEFF) and a line comes out in visual order, right to left reversed, so "ساعات العمل" arrives
// as "لﻣﻌﻟا تﺎﻋﺎﺳ". Neither a person, a model nor the search can read that. A line holding presentation forms is turned
// back into reading order, and the forms into ordinary letters; a line without them (logical Arabic, or any other
// language) is left exactly as it is. pdf.js has already put each run of ordinary Arabic letters inside such a line into
// reading order ("الفروع" arrives as "روعﻔﻟا": رو ع logical, the forms visual), so those runs are turned back first and the
// whole line is then reversed once.

const PRESENTATION_FORM = /[ﭐ-﷿ﹰ-﻿]/u;
/** Two or more ordinary Arabic letters: pdf.js leaves marks (tanwin) and punctuation (،) where they are. */
const ORDINARY_ARABIC_RUN = /(?:(?=\p{L})[؀-ۿݐ-ݿ]){2,}/gu;
/** A left-to-right stretch inside a right-to-left line: Latin words and numbers, with the spaces and signs between them. */
const LEFT_TO_RIGHT = /[A-Za-z0-9À-ɏ](?:[A-Za-z0-9À-ɏ .,:/%+-]*[A-Za-z0-9À-ɏ%])?/gu;
const MIRRORED: Record<string, string> = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<", "«": "»", "»": "«" };

function mirror(text: string): string {
  return text.replace(/[()[\]{}<>«»]/gu, (char) => MIRRORED[char]!);
}

function reorderLine(line: string): string {
  if (!PRESENTATION_FORM.test(line)) return line;
  const visual = line.replace(ORDINARY_ARABIC_RUN, (run) => [...run].reverse().join(""));
  const reversed = [...visual].reverse().join("");
  let out = "";
  let last = 0;
  for (const match of reversed.matchAll(LEFT_TO_RIGHT)) {
    out += mirror(reversed.slice(last, match.index)) + [...match[0]].reverse().join("");
    last = match.index + match[0].length;
  }
  return (out + mirror(reversed.slice(last))).normalize("NFKC");
}

/** A PDF page's text with every visual-order Arabic line in reading order and in ordinary letters. */
export function arabicReadingOrder(text: string): string {
  return PRESENTATION_FORM.test(text) ? text.split("\n").map(reorderLine).join("\n") : text;
}
