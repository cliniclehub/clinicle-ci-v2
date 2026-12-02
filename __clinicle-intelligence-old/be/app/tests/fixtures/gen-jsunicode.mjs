// Node writes the character classes its own regular expressions use, so the Python ports match on exactly the same
// characters: Python's `re` has no \p{...}, and Python's Unicode tables are a version behind Node's.
//   node be/app/tests/fixtures/gen-jsunicode.mjs            print src/clinicle_app/core/jsunicode.py
//   node be/app/tests/fixtures/gen-jsunicode.mjs --write    rewrite it
// The file is the one of this Node's Unicode version: jsunicode.py under 18.0, jsunicode17.py under 17.0
// (core/nodetables.py picks between them). Its header names ICU and Unicode only: a Node with that data writes it.
// tests/crosslang/test_jsunicode.py checks the file is what this Node writes.
import { writeFileSync } from "node:fs";

const SUFFIX = { "18.0": "", "17.0": "17" }[process.versions.unicode];
if (SUFFIX === undefined) throw new Error(`no table set for Unicode ${process.versions.unicode}: see be/app/README.md, "how to add a Node"`);

const MAX = 0x10ffff;
const hex = (code) => (code > 0xffff ? `\\U${code.toString(16).padStart(8, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`);

/** The code points one regular expression matches, as a class body of ranges. Surrogates are left out. */
function body(source, flags) {
  const test = new RegExp(`^(?:${source})$`, flags);
  const ranges = [];
  let start = -1;
  for (let code = 0; code <= MAX + 1; code += 1) {
    const hit = code <= MAX && (code < 0xd800 || code > 0xdfff) && test.test(String.fromCodePoint(code));
    if (hit && start < 0) start = code;
    if (!hit && start >= 0) {
      ranges.push(start === code - 1 ? hex(start) : `${hex(start)}-${hex(code - 1)}`);
      start = -1;
    }
  }
  return ranges.join("");
}

// Each property under the u flag, and under i and u, where it also takes what case-folds into it (U+0345 into \p{L}).
const PROPERTIES = [
  ["LETTER", "L", "a letter of any script"],
  ["UPPER", "Lu", "an upper-case letter"],
  ["NUMBER", "N", "a digit, letter-like number or other number"],
  ["DECIMAL", "Nd", "a decimal digit"],
  ["MARK", "M", "a combining mark"],
  ["ARABIC", "Script=Arabic", "the Arabic script"],
  ["HAN", "Script=Han", "the Han script"],
  ["HIRAGANA", "Script=Hiragana", "the Hiragana script"],
  ["KATAKANA", "Script=Katakana", "the Katakana script"],
  ["LATIN", "Script=Latin", "the Latin script"],
  ["CYRILLIC", "Script=Cyrillic", "the Cyrillic script"],
  ["GREEK", "Script=Greek", "the Greek script"],
  ["HEBREW", "Script=Hebrew", "the Hebrew script"],
  ["HANGUL", "Script=Hangul", "the Hangul script"],
  ["DEVANAGARI", "Script=Devanagari", "the Devanagari script"],
  ["THAI", "Script=Thai", "the Thai script"],
  ["CONTROL", "Cc", "a control character"],
  ["FORMAT", "Cf", "a format character"],
  ["PRIVATE_USE", "Co", "a private-use character"],
  ["PUNCTUATION", "P", "a punctuation character"],
  ["SYMBOL", "S", "a symbol: math, currency, modifier or other"],
];
const CLASSES = [
  ...PROPERTIES.flatMap(([name, property, what]) => [
    [name, `\\p{${property}}`, "u", `\\p{${property}}: ${what}`],
    [`${name}_IU`, `\\p{${property}}`, "iu", `\\p{${property}} under the i and u flags`],
  ]),
  ["WORD_IU", String.raw`\w`, "iu", "\\w under the i and u flags: ASCII word characters and what case-folds to one"],
];

// Every character a case-insensitive (`iu`) literal in a ported pattern may hold, with what matches it there: each
// lower-case letter of Basic Latin to Latin Extended-B, and the micro sign.
const FOLDED = [];
for (let code = 0x41; code <= 0x24f; code += 1) {
  const char = String.fromCodePoint(code);
  if (char.toLowerCase() === char && char.toUpperCase() !== char) FOLDED.push(char);
}
FOLDED.push("µ");
const cased = [];
for (let code = 0; code <= MAX; code += 1) {
  if (code >= 0xd800 && code <= 0xdfff) continue;
  const char = String.fromCodePoint(code);
  if (char.toLowerCase() !== char || char.toUpperCase() !== char) cased.push(char);
}
const escape = (char) => char.replace(/[\\^$.*+?()[\]{}|/-]/gu, "\\$&");
const fold = Object.fromEntries(FOLDED.map((char) => {
  const test = new RegExp(`^${escape(char)}$`, "iu");
  const matches = [...new Set([char, ...cased.filter((other) => test.test(other))])].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  return [char, matches.map((other) => hex(other.codePointAt(0))).join("")];
}));

const lines = [
  '"""Character classes as Node\'s own regular expressions define them, written by tests/fixtures/gen-jsunicode.mjs',
  `under ICU ${process.versions.icu} (Unicode ${process.versions.unicode}). Do not edit by hand: rerun the generator.`,
  "",
  "Each is the body of a character class (ranges of escapes, no brackets) for a raw pattern string. FOLDED gives, for a",
  "letter a case-insensitive (`iu`) literal holds, every character that literal matches.",
  '"""',
  "",
  "from __future__ import annotations",
  "",
  "from typing import Final",
  "",
  `UNICODE_VERSION: Final = ${JSON.stringify(process.versions.unicode)}`,
];
for (const [name, source, flags, what] of CLASSES) {
  lines.push("", `# ${what}`, `${name}: Final = r"${body(source, flags)}"`);
}
lines.push("", "FOLDED: Final = {");
for (const [char, matches] of Object.entries(fold)) lines.push(`    ${JSON.stringify(char).replace(/[^\x20-\x7e]/gu, (c) => hex(c.codePointAt(0)))}: r"${matches}",`);
lines.push("}", "");

const text = lines.join("\n");
const target = new URL(`../../src/clinicle_app/core/jsunicode${SUFFIX}.py`, import.meta.url);
if (process.argv.includes("--write")) writeFileSync(target, text);
else process.stdout.write(text);
