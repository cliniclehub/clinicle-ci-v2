// Node writes its own upper- and lower-casing, so the Python ports change case exactly as String.prototype.toUpperCase
// and toLowerCase do: Python's Unicode tables are a version behind Node's (15.1 against 18.0), and some letters gained
// a case pair since (U+019B, U+0264, U+A7CB, the Garay script among them).
//   node be/app/tests/fixtures/gen-jscase.mjs            print src/clinicle_app/core/jscasetable.py
//   node be/app/tests/fixtures/gen-jscase.mjs --write    rewrite it
// The file is the one of this Node's Unicode version: jscasetable.py under 18.0, jscasetable17.py under 17.0
// (core/nodetables.py picks between them). Its header names ICU and Unicode only: a Node with that data writes it.
// tests/crosslang/test_jscase.py checks the file is what this Node writes, and core/jscase.py against Node's own.
import { writeFileSync } from "node:fs";

const SUFFIX = { "18.0": "", "17.0": "17" }[process.versions.unicode];
if (SUFFIX === undefined) throw new Error(`no table set for Unicode ${process.versions.unicode}: see be/app/README.md, "how to add a Node"`);

const MAX = 0x10ffff;
const WIDTH = 110; // each line of a table, inside its quotes and indent, stays under ruff's 120
const hex = (code) => code.toString(16);
const codes = (text) => [...text].map((char) => hex(char.codePointAt(0))).join("+");

/** Every character `change` gives another text for, as `from:to` (hex code points, `+` between several). */
function mapping(change) {
  const entries = [];
  for (let code = 0; code <= MAX; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCodePoint(code);
    const changed = change(char);
    if (changed !== char) entries.push(`${hex(code)}:${codes(changed)}`);
  }
  return entries;
}

/** The code points one property escape matches, as `first-last` hex ranges (a single one alone). */
function ranges(property) {
  const test = new RegExp(`^\\p{${property}}$`, "u");
  const out = [];
  let start = -1;
  for (let code = 0; code <= MAX + 1; code += 1) {
    const hit = code <= MAX && (code < 0xd800 || code > 0xdfff) && test.test(String.fromCodePoint(code));
    if (hit && start < 0) start = code;
    if (!hit && start >= 0) {
      out.push(start === code - 1 ? hex(start) : `${hex(start)}-${hex(code - 1)}`);
      start = -1;
    }
  }
  return out;
}

/** `entries` joined by spaces, as one parenthesised string cut into lines of at most WIDTH characters. */
function table(name, what, entries) {
  const lines = [];
  let line = "";
  for (const entry of entries) {
    if (line && line.length + 1 + entry.length > WIDTH) {
      lines.push(line + " ");
      line = entry;
    } else {
      line = line ? `${line} ${entry}` : entry;
    }
  }
  if (line) lines.push(line);
  return ["", `# ${what}`, `${name}: Final = (`, ...lines.map((part) => `    "${part}"`), ")"];
}

const lines = [
  '"""Upper- and lower-casing as Node\'s own String.prototype.toUpperCase and toLowerCase do them, written by',
  `tests/fixtures/gen-jscase.mjs under ICU ${process.versions.icu} (Unicode ${process.versions.unicode}). Do not edit by hand: rerun the`,
  "generator.",
  "",
  "LOWER and UPPER hold each character Node changes, as `from:to` in hex code points (several characters joined by `+`),",
  "one character at a time. CASED and CASE_IGNORABLE are \\\\p{Cased} and \\\\p{Case_Ignorable}, as hex ranges: whether a",
  "capital sigma ends a word (core/jscase.py).",
  '"""',
  "",
  "from __future__ import annotations",
  "",
  "from typing import Final",
  "",
  `UNICODE_VERSION: Final = ${JSON.stringify(process.versions.unicode)}`,
  ...table("LOWER", "toLowerCase of each character it changes (a capital sigma's final form aside)", mapping((char) => char.toLowerCase())),
  ...table("UPPER", "toUpperCase of each character it changes", mapping((char) => char.toUpperCase())),
  ...table("CASED", "\\p{Cased}", ranges("Cased")),
  ...table("CASE_IGNORABLE", "\\p{Case_Ignorable}", ranges("Case_Ignorable")),
  "",
];

const text = lines.join("\n");
const target = new URL(`../../src/clinicle_app/core/jscasetable${SUFFIX}.py`, import.meta.url);
if (process.argv.includes("--write")) writeFileSync(target, text);
else process.stdout.write(text);
