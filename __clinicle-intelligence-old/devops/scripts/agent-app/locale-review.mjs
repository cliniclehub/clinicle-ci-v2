// The list a native speaker reviews before a machine-drafted pack is used:
// strings whose meaning decides what the AI may do or what leaves the
// computer, then who may use and see what, then the words that stop a saved
// step. Prints Markdown to stdout.
//
//   node devops/scripts/agent-app/locale-review.mjs ar > review.md
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { FINAL_ACTIONS, SECRET_FIELDS } from "../../../be/ai/server/saved-steps/screen-words.ts";
import { normalizeLocaleCode } from "./generate-locale.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const LOCALES_DIR = join(dirname(SCRIPT_PATH), "..", "..", "..", "fe", "desktop", "src", "locales");

/** Tier 1, must be reviewed before the pack is used. */
export const SAFETY_PREFIXES = ["approval.", "approvalMode.", "computerAsk.", "permissions.", "commandAllowlist.",
  "policy.", "secretCard.", "vault."];
/** Tier 2, should be reviewed. */
export const ACCESS_PREFIXES = ["botAccess.", "departmentPeople.", "lending.", "conversationShare.", "teamShare."];
export const SAFETY_PATTERN = /data[- ]protection|patient|permanently|cannot be undone|can['’]t be undone|full (?:computer )?access|elevated risk|external AI|shell access|\bsent to\b|leaves? this computer|not allowed|isn['’]t allowed|\brefused\b|\bdenied\b/i;

const under = (key, prefixes) => prefixes.some((prefix) => key.startsWith(prefix));

/** Tier 1 keys in English order. */
export function safetyCriticalKeys(source) {
  return Object.keys(source).filter((key) => under(key, SAFETY_PREFIXES) || SAFETY_PATTERN.test(source[key]));
}

/** Tier 2 keys in English order, without any tier-1 key. */
export function accessKeys(source) {
  const safety = new Set(safetyCriticalKeys(source));
  return Object.keys(source).filter((key) => under(key, ACCESS_PREFIXES) && !safety.has(key));
}

const cell = (text) => String(text).replaceAll("|", "\\|").replace(/\r?\n/g, "<br>");
const MISSING = "(missing)";

function table(keys, source, pack, language) {
  return [
    `| Key | English | ${language} |`,
    "|---|---|---|",
    ...keys.map((key) => `| ${cell(key)} | ${cell(source[key])} | ${Object.hasOwn(pack, key) ? cell(pack[key]) : MISSING} |`),
  ];
}

/** `words` holds the pack's language's `finalActions` and `secretFields` from saved-steps/screen-words.ts. */
export function reviewMarkdown(source, pack, code, words) {
  const language = new Intl.DisplayNames(["en"], { type: "language" }).of(code);
  const mustReview = safetyCriticalKeys(source);
  const shouldReview = accessKeys(source);
  const list = (values) => (values?.length ? values.join(", ") : MISSING);
  return [
    `# ${language} (${code}): strings for native review`,
    "",
    `Tier 1, must be reviewed before the pack is used: ${mustReview.length} strings. Tier 2, should be reviewed: ${shouldReview.length} strings.`,
    "",
    "## Tier 1: approvals, permissions, secrets, refusals, data protection and patients",
    "",
    ...table(mustReview, source, pack, language),
    "",
    "## Tier 2: bot access, department people, lending and sharing",
    "",
    ...table(shouldReview, source, pack, language),
    "",
    "## Words that stop a saved step",
    "",
    `- Final actions (FINAL_ACTIONS.${code}): ${list(words.finalActions)}`,
    `- Secret fields (SECRET_FIELDS.${code}): ${list(words.secretFields)}`,
    "",
  ].join("\n");
}

export function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1) throw new Error("usage: node devops/scripts/agent-app/locale-review.mjs <locale>");
  const code = normalizeLocaleCode(argv[0]);
  const file = join(LOCALES_DIR, `${code}.json`);
  if (!existsSync(file)) throw new Error(`${code}.json does not exist`);
  const source = JSON.parse(readFileSync(join(LOCALES_DIR, "en.json"), "utf8"));
  const pack = JSON.parse(readFileSync(file, "utf8"));
  process.stdout.write(reviewMarkdown(source, pack, code, {
    finalActions: FINAL_ACTIONS[code]?.words,
    secretFields: SECRET_FIELDS[code]?.words,
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
