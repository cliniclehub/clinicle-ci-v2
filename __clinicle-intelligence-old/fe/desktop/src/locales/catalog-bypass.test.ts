import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "@typescript/typescript6";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SRC = join(ROOT, "fe/desktop/src");
// Test fixtures are not copy anyone reads.
const SKIPPED_DIRS = new Set(["node_modules", "testing"]);
// Tests, and the *-preview.tsx developer pages that show a screen with made-up data.
const isScanned = (name: string) => /\.tsx?$/.test(name) && !/\.test\.|\.d\.ts$|-preview\.tsx$/.test(name);
const COPY_ATTRIBUTES = new Set(["aria-label", "title", "placeholder", "alt", "label"]);
// A word is letters only, perhaps with an apostrophe or a hyphen, once quotes and punctuation around it are set aside;
// addresses, paths, ids, numbers and @handles are not words.
const ENGLISH_WORD = /^[A-Za-z]+(?:['’-][A-Za-z]+)*$/;
const words = (text: string) => text.split(/\s+/).map((token) => token.replace(/^[("'“‘«]+|[)"'”’».,:;!?…]+$/g, "")).filter((token) => ENGLISH_WORD.test(token));

/** Two or more English words read as a phrase someone sees, which belongs in en.json and is read with t(). */
const isEnglishCopy = (text: string) => words(text).length >= 2;

/** Each entry keeps the literals of `file` that contain `snippet`; the text is not copy, so no language pack translates it. */
const ALLOWED: ReadonlyArray<{ file: string; snippet: string; why: string }> = [
  { file: "fe/desktop/src/components/RemoteComputerSection.tsx", snippet: "npx openmausbot pair", why: "a command to copy and run, with and without --client" },
  { file: "fe/desktop/src/pair/PairForms.tsx", snippet: "npx openmausbot pair", why: "a command to copy and run" },
  { file: "fe/desktop/src/components/keys/KeyPanels.tsx", snippet: "opencode auth login", why: "a command to copy and run" },
  { file: "fe/desktop/src/components/VoiceSettings.tsx", snippet: "Gemini 3.8 Flash", why: "Google's names for its two voice models" },
];

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (isScanned(name)) yield path;
  }
}

const literalText = (node: ts.Node): string | undefined => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
  return undefined;
};

/** The literals an expression shows as it is: itself, or a branch of `?:`, `&&`, `||` or `??`, never a call's argument. */
function shownLiterals(node: ts.Expression): ts.Node[] {
  if (ts.isParenthesizedExpression(node)) return shownLiterals(node.expression);
  if (ts.isConditionalExpression(node)) return [...shownLiterals(node.whenTrue), ...shownLiterals(node.whenFalse)];
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
    return [...shownLiterals(node.left), ...shownLiterals(node.right)];
  }
  return literalText(node) === undefined ? [] : [node];
}

type Finding = { file: string; line: number; text: string };

function findingsIn(name: string, source: string): Finding[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: Finding[] = [];
  const add = (node: ts.Node, text: string) => {
    const shown = text.replace(/\s+/g, " ").trim();
    if (isEnglishCopy(shown)) found.push({ file: name, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, text: shown });
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) add(node, node.text);
    else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      for (const literal of shownLiterals(node.expression)) add(literal, literalText(literal)!);
    } else if (ts.isJsxAttribute(node) && COPY_ATTRIBUTES.has(node.name.getText(file)) && node.initializer) {
      const value = node.initializer;
      if (ts.isStringLiteral(value)) add(value, value.text);
      else if (ts.isJsxExpression(value) && value.expression) for (const literal of shownLiterals(value.expression)) add(literal, literalText(literal)!);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const allows = (entry: (typeof ALLOWED)[number], finding: Finding) => entry.file === finding.file && finding.text.includes(entry.snippet);

describe("copy goes through the language packs", () => {
  const findings = [...sources(SRC)].flatMap((path) => findingsIn(relative(ROOT, path).split("\\").join("/"), readFileSync(path, "utf8")));

  it("no JSX text or literal aria-label, title, placeholder, alt or label shows two or more English words outside the allowlist", () => {
    const offending = findings.filter((finding) => !ALLOWED.some((entry) => allows(entry, finding)))
      .map(({ file, line, text }) => `${file}:${line}: ${JSON.stringify(text.slice(0, 120))}`);
    expect(offending).toEqual([]);
  });

  it("has no stale allowlist entry, and says why each one is not copy", () => {
    expect(ALLOWED.filter((entry) => !findings.some((finding) => allows(entry, finding))).map(({ file, snippet }) => `${file} (${snippet})`)).toEqual([]);
    expect(ALLOWED.filter(({ why }) => why.trim().length === 0)).toEqual([]);
  });

  it("catches JSX text, a shown branch and a copy attribute, and lets keys, class names and single words through", () => {
    const source = [
      `const a = <p>Browser sandbox setup steps</p>;`,
      `const b = <p>{ready ? t("x.ready") : "Waiting for the installation"}</p>;`,
      `const c = <input placeholder="Search your files" alt="us-east-1 my-vps" />;`,
      `const d = <p className="text-ink rounded-lg" title={t("x.title")}>{t("x.body")} · {cn("a b", "c d")}</p>;`,
      `const e = <button aria-label="Close" title={busy && \`Saving \${name} now\`}>Save</button>;`,
    ].join("\n");
    const texts = findingsIn("sample.tsx", source).map(({ text }) => text);
    expect(texts).toEqual(["Browser sandbox setup steps", "Waiting for the installation", "Search your files", "Saving now"]);
  });
});
