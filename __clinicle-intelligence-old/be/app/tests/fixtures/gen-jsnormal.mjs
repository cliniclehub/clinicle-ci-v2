// Node writes its own canonical decomposition and composition, so the Python ports normalise text exactly as
// String.prototype.normalize("NFD") and normalize("NFC") do: Python's Unicode tables are a version behind Node's (15.1
// against 18.0), and some characters decompose since.
//   node be/app/tests/fixtures/gen-jsnormal.mjs            print src/clinicle_app/core/jsnormaltable.py
//   node be/app/tests/fixtures/gen-jsnormal.mjs --write    rewrite it
// The file is the one of this Node's Unicode version: jsnormaltable.py under 18.0, jsnormaltable17.py under 17.0
// (core/nodetables.py picks between them). Its header names ICU and Unicode only: a Node with that data writes it.
// tests/crosslang/test_jsnormal.py checks the file is what this Node writes, and core/jsnormal.py against Node's own.
import { writeFileSync } from "node:fs";

const SUFFIX = { "18.0": "", "17.0": "17" }[process.versions.unicode];
if (SUFFIX === undefined) throw new Error(`no table set for Unicode ${process.versions.unicode}: see be/app/README.md, "how to add a Node"`);

const MAX = 0x10ffff;
const WIDTH = 110; // each line of a table, inside its quotes and indent, stays under ruff's 120
const HANGUL_FIRST = 0xac00;
const HANGUL_LAST = 0xd7a3;
const hex = (code) => code.toString(16);
const points = (text) => [...text].map((char) => char.codePointAt(0));
const codes = (text) => points(text).map(hex).join("+");
const surrogate = (code) => code >= 0xd800 && code <= 0xdfff;
const hangul = (code) => code >= HANGUL_FIRST && code <= HANGUL_LAST;

/** Each character NFD changes (the Hangul syllables aside, which decompose by Unicode's arithmetic), as `from:to`. */
const decompose = [];
/** The characters NFD leaves alone, which canonical ordering and composition then read. */
const atomic = [];
for (let code = 0; code <= MAX; code += 1) {
  if (surrogate(code)) continue;
  const char = String.fromCodePoint(code);
  const nfd = char.normalize("NFD");
  if (nfd === char) atomic.push(char);
  else if (!hangul(code)) decompose.push(`${hex(code)}:${codes(nfd)}`);
}

// A mark of class 240 (U+0345) and one of class 1 (U+0334): NFD puts a character of a lower nonzero class before the
// first, and one of a higher class before the second, so together they tell every nonzero class from 0.
const HIGH = String.fromCodePoint(0x345);
const LOW = String.fromCodePoint(0x334);
const combining = atomic.filter((char) => `a${HIGH}${char}`.normalize("NFD") === `a${char}${HIGH}` || `a${char}${LOW}`.normalize("NFD") === `a${LOW}${char}`);
/** Which of two combining characters canonical ordering puts first: by their classes, equal ones kept in order. */
const order = (left, right) => {
  if (`a${left}${right}`.normalize("NFD") === `a${right}${left}`) return 1;
  if (`a${right}${left}`.normalize("NFD") === `a${left}${right}`) return -1;
  return 0;
};
combining.sort((left, right) => order(left, right) || left.codePointAt(0) - right.codePointAt(0));
/** The combining characters grouped by class, lowest first: a group's place stands for its class. */
const classes = [];
for (const char of combining) {
  const last = classes.at(-1);
  if (last && order(last[0], char) === 0) last.push(char);
  else classes.push([char]);
}
for (let index = 1; index < classes.length; index += 1) {
  if (order(classes[index - 1][0], classes[index][0]) !== -1) throw new Error("the combining classes are not in order");
}

/** Each primary composite (its own NFC, decomposing into two or more), with the pair NFC composes it from. */
const compose = [];
const pairs = new Set();
for (let code = 0; code <= MAX; code += 1) {
  if (surrogate(code) || hangul(code)) continue;
  const char = String.fromCodePoint(code);
  if (char.normalize("NFC") !== char) continue;
  const parts = [...char.normalize("NFD")];
  if (parts.length < 2) continue;
  const second = parts.at(-1);
  const first = parts.slice(0, -1).join("").normalize("NFC");
  if ([...first].length !== 1 || `${first}${second}`.normalize("NFC") !== char) throw new Error(`no pair composes U+${hex(code)}`);
  const pair = `${codes(first)}+${codes(second)}`;
  if (pairs.has(pair)) throw new Error(`two characters compose from ${pair}`);
  pairs.add(pair);
  compose.push(`${pair}:${hex(code)}`);
}

/** Code points as `first-last` hex ranges (a single one alone). */
function ranges(chars) {
  const out = [];
  const sorted = chars.map((char) => char.codePointAt(0)).sort((a, b) => a - b);
  let start = sorted[0];
  let previous = start;
  for (const code of [...sorted.slice(1), -1]) {
    if (code === previous + 1) {
      previous = code;
      continue;
    }
    out.push(start === previous ? hex(start) : `${hex(start)}-${hex(previous)}`);
    start = previous = code;
  }
  return out;
}

/** `entries` joined by spaces, as one parenthesised string cut into lines of at most WIDTH characters. */
function lines(entries, indent) {
  const out = [];
  let line = "";
  for (const entry of entries) {
    if (line && line.length + 1 + entry.length > WIDTH) {
      out.push(line + " ");
      line = entry;
    } else {
      line = line ? `${line} ${entry}` : entry;
    }
  }
  if (line) out.push(line);
  return out.map((part) => `${indent}"${part}"`);
}

const table = (name, what, entries) => ["", `# ${what}`, `${name}: Final = (`, ...lines(entries, "    "), ")"];

const text = [
  '"""Canonical decomposition and composition as Node\'s own String.prototype.normalize does them, written by',
  `tests/fixtures/gen-jsnormal.mjs under ICU ${process.versions.icu} (Unicode ${process.versions.unicode}). Do not edit by hand: rerun the`,
  "generator.",
  "",
  "DECOMPOSE holds each character NFD changes, as `from:to` in hex code points (`+` between them), the Hangul syllables",
  "aside: they decompose by Unicode's own arithmetic. COMBINING holds the characters of a nonzero combining class, one",
  "string a class, lowest first, as hex ranges. COMPOSE holds each pair NFC composes, as `first+second:composite`, the",
  "Hangul syllables aside (core/jsnormal.py).",
  '"""',
  "",
  "from __future__ import annotations",
  "",
  "from typing import Final",
  "",
  `UNICODE_VERSION: Final = ${JSON.stringify(process.versions.unicode)}`,
  ...table("DECOMPOSE", "NFD of each character it changes, Hangul syllables aside", decompose),
  "",
  "# The characters of each nonzero combining class, lowest class first",
  "COMBINING: Final = (",
  ...classes.flatMap((group) => lines(ranges(group), "    ").map((line, index, all) => (index === all.length - 1 ? `${line},` : line))),
  ")",
  ...table("COMPOSE", "Each pair NFC composes into one character, Hangul syllables aside", compose),
  "",
].join("\n");

const target = new URL(`../../src/clinicle_app/core/jsnormaltable${SUFFIX}.py`, import.meta.url);
if (process.argv.includes("--write")) writeFileSync(target, text);
else process.stdout.write(text);
