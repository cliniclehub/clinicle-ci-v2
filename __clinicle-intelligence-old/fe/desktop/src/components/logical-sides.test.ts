// Arabic lays the page out right to left (<html dir="rtl">), so sides in classes, styles and CSS are logical: ms/me,
// ps/pe, inset-s/inset-e, border-s/border-e, rounded-s*/rounded-e*, text-start/text-end, margin-inline-start and so
// on. They compute to the same physical side left to right, and mirror right to left. A physical side stays only
// where it must never mirror: centring (left-1/2 with a half translate), a rotated shape (rotate-45), a token sized
// by the native rail or the device edge (--rail-beside, safe-area), an rtl:/ltr: twin, or an entry of
// logical-sides.keep.json, each with its why. What has no logical utility (a sideways translate, an origin on a side,
// a gradient toward a side) carries its rtl: twin in the same literal. The grammar is lib/logical-sides.ts. The one-off codemod that renamed
// the classes with it was .omb-scratch/arabic-rtl/rtl-logical-classes.ts; a failure here names the logical class.
// The CSS check reads one declaration at a time: four-value shorthands (margin: 0 8px 0 0) are not parsed.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { isCentring, isRotated, logicalFor, parseClassToken, sourceLiterals, type SideKind } from "../lib/logical-sides";

type Keep = { file: string; snippet: string; why: string; icon?: boolean };

const SRC = fileURLToPath(new URL("..", import.meta.url));
const keep: Keep[] = JSON.parse(readFileSync(join(SRC, "components/logical-sides.keep.json"), "utf8"));

// Dev previews (src/*-preview.tsx and their CSS) are not built into the app. The grammar's own tables name the
// physical classes on purpose.
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((name) => name.split("\\").join("/"))
  .filter((name) => !/\.test\.tsx?$/.test(name) && !/^[^/]*-preview\.(tsx|css)$/.test(name) && name !== "lib/logical-sides.ts");
const sources = files.filter((name) => /\.tsx?$/.test(name));
const stylesheets = files.filter((name) => name.endsWith(".css"));

/** The keep entry for `text` in `file`, recorded as used. A class `token` is kept only when the entry names it and
 * every class of the entry is a whole class of the literal, so "pl-2" keeps neither pl-20 nor an ml-2 beside it. */
function kept(file: string, text: string, used: Set<Keep>, token?: string): boolean {
  const classes = text.split(/\s+/);
  const entry = keep.find((candidate) => candidate.file === file && !candidate.icon && (token === undefined
    ? text.includes(candidate.snippet)
    : candidate.snippet.split(/\s+/).includes(token) && candidate.snippet.split(/\s+/).every((part) => classes.includes(part))));
  if (entry) used.add(entry);
  return entry !== undefined;
}

const lineAt = (source: string, index: number) => source.slice(0, index).split("\n").length;

// Icons that point along the line mirror right to left (assertion 7). Disclosure chevrons turn with
// disclosureChevron(open) instead, and menu rows' trailing chevrons take MENU_TRAILING.
const ALONG_THE_LINE = /<(ChevronLeft|ChevronRight|ArrowLeft|ArrowRight|Send|Reply|Undo2|CornerUpLeft|CornerDownRight|LogIn|LogOut|WrapText)(?=[\s/>])/g;
const MIRRORED = /rtl:-scale-x-100|rtl:rotate-180|disclosureChevron\(|MENU_TRAILING/;

/** Each JSX icon that points along the line and is neither mirrored nor kept (an icon keep entry names its tag). */
function iconFindings(file: string, source: string, used: Set<Keep>): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(ALONG_THE_LINE)) {
    let depth = 0;
    let end = match.index;
    for (; end < source.length; end++) {
      if (source[end] === "{") depth++;
      else if (source[end] === "}") depth--;
      else if (source[end] === ">" && depth === 0) break;
    }
    const tag = source.slice(match.index, end + 1);
    if (MIRRORED.test(tag)) continue;
    const entry = keep.find((candidate) => candidate.icon && candidate.file === file && tag.includes(candidate.snippet));
    if (entry) used.add(entry);
    else found.push(`${file}:${lineAt(source, match.index)} ${match[1]}`);
  }
  return found;
}

const DIRECTION_VARIANT = /(^|:)(rtl|ltr):/;
// No logical utility exists for these, so right to left needs an rtl: twin of the same kind (assertion 2).
const TWINNED: SideKind[] = ["transform", "origin", "gradient"];
const PHYSICAL_KEY = /\b(marginLeft|marginRight|paddingLeft|paddingRight|borderLeft\w*|borderRight\w*|scrollMarginLeft|scrollMarginRight|scrollPaddingLeft|scrollPaddingRight)\b|\btextAlign:\s*["'](left|right)["']/;

/** Class tokens (assertions 1, 2, 3, 6) and inline styles (assertion 4) in one TS/TSX source. */
function sourceFindings(file: string, source: string, used: Set<Keep>): { classes: string[]; twins: string[]; arbitrary: string[]; reverse: string[]; styles: string[] } {
  const found = { classes: [] as string[], twins: [] as string[], arbitrary: [] as string[], reverse: [] as string[], styles: [] as string[] };
  for (const { index, text } of sourceLiterals(source)) {
    const tokens = text.split(/\s+/).filter(Boolean);
    const twinned = new Set(tokens.filter((token) => /(^|:)rtl:/.test(token)).map((token) => parseClassToken(token)?.kind));
    // A half translate that centres on a centring left-1/2, and a zero translate, are the same both ways.
    const symmetric = (side: { kind: SideKind; value: string }) => side.kind === "transform"
      && (side.value === "0" || (side.value === "1/2" && tokens.some((other) => isCentring(text, other))));
    for (const token of tokens) {
      const at = `${file}:${lineAt(source, index)}`;
      if (/(^|:)rtl:(.*:)?(space|divide)-x-reverse$/.test(token)) found.reverse.push(`${at} ${token}`);
      const side = parseClassToken(token);
      if (!side) continue;
      const logical = logicalFor(token);
      if (logical && !isCentring(text, token) && !isRotated(text) && !kept(file, text, used, token)) found.classes.push(`${at} ${token} → ${logical}`);
      if (TWINNED.includes(side.kind) && !DIRECTION_VARIANT.test(token) && !symmetric(side) && !twinned.has(side.kind) && !kept(file, text, used, token)) {
        found.twins.push(`${at} ${token}`);
      }
      if ((side.kind === "arbitrary" || side.kind === "transition") && !kept(file, text, used, token)) found.arbitrary.push(`${at} ${token}`);
    }
  }
  const lines = source.split("\n");
  const flag = (line: number) => {
    const finding = `${file}:${line} ${lines[line - 1]!.trim()}`;
    if (!found.styles.includes(finding) && !kept(file, lines[line - 1]!, used)) found.styles.push(finding);
  };
  lines.forEach((text, index) => PHYSICAL_KEY.test(text) && flag(index + 1));
  for (const match of source.matchAll(/style=\{\{/g)) {
    let depth = 0;
    let end = match.index + "style=".length;
    for (; end < source.length; end++) {
      if (source[end] === "{") depth++;
      else if (source[end] === "}" && --depth === 0) break;
    }
    const start = match.index + "style={{".length;
    for (const key of source.slice(start, end).matchAll(/(^|[{,\s])(left|right)\s*:/g)) flag(lineAt(source, start + key.index + key[1]!.length));
  }
  return found;
}

const PHYSICAL_PROPERTY = /^((margin|padding|border|scroll-margin|scroll-padding)-(left|right)(-[a-z]+)*|left|right)$/;

/** Physical-side declarations in a stylesheet (assertion 5), each with the selectors and at-rules around it. */
function cssFindings(file: string, css: string, used: Set<Keep>): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const found: string[] = [];
  const around: string[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '"' || char === "'") {
      for (at++; at < text.length && text[at] !== char; at++) if (text[at] === "\\") at++;
    } else if (char === "(") {
      for (let depth = 1; depth > 0 && at + 1 < text.length;) {
        at++;
        if (text[at] === "(") depth++;
        else if (text[at] === ")") depth--;
      }
    } else if (char === "{") {
      around.push(text.slice(start, at).trim());
      start = at + 1;
    } else if (char === ";" || char === "}") {
      const declaration = text.slice(start, at);
      const match = /^\s*([\w-]+)\s*:\s*([\s\S]*)$/.exec(declaration);
      if (match) {
        const property = match[1]!.toLowerCase();
        const value = match[2]!.trim();
        const physical = PHYSICAL_PROPERTY.test(property)
          || ((property === "text-align" || property === "float") && /^(left|right)\b/.test(value));
        if (physical && !kept(file, [...around, declaration].join(" "), used)) {
          found.push(`${file}:${lineAt(text, start + declaration.search(/\S/))} ${property}: ${value}`);
        }
      }
      if (char === "}") around.pop();
      start = at + 1;
    }
  }
  return found;
}

const used = new Set<Keep>();
const scanned = sources.map((file) => sourceFindings(file, readFileSync(join(SRC, file), "utf8"), used));
const iconsScanned = sources.flatMap((file) => iconFindings(file, readFileSync(join(SRC, file), "utf8"), used));
const cssScanned = stylesheets.flatMap((file) => cssFindings(file, readFileSync(join(SRC, file), "utf8"), used));

// Their content is a left-to-right box (dir="ltr"). Tailwind's rtl: matches every element under <html dir="rtl">,
// inside such a box too, so neither rtl: nor ltr: belongs in these files.
const LTR_BOXES = ["components/WindowFrameBar.tsx", "components/CodeBlock.tsx", "components/data/SqlEditor.tsx"];

describe("logical sides", () => {
  it("1. class strings use logical sides", () => {
    expect(scanned.flatMap(({ classes }) => classes)).toEqual([]);
  });

  it("2. a sideways translate, an origin on a side and a gradient toward a side each carry an rtl: twin", () => {
    expect(scanned.flatMap(({ twins }) => twins)).toEqual([]);
  });

  it("3. no arbitrary physical-side property and no transition of left or right", () => {
    expect(scanned.flatMap(({ arbitrary }) => arbitrary)).toEqual([]);
  });

  it("4. inline styles use logical sides, and set no left or right", () => {
    expect(scanned.flatMap(({ styles }) => styles)).toEqual([]);
  });

  it("5. stylesheets use logical sides", () => {
    expect(cssScanned).toEqual([]);
  });

  it("6. no rtl:space-x-reverse or rtl:divide-x-reverse: space-x and divide-x already follow the direction", () => {
    expect(scanned.flatMap(({ reverse }) => reverse)).toEqual([]);
  });

  it("7. icons that point along the line mirror right to left, or are kept", () => {
    expect(iconsScanned).toEqual([]);
  });

  it("8. every keep entry is still needed and says why", () => {
    expect(keep.filter((entry) => !used.has(entry))).toEqual([]);
    expect(keep.filter((entry) => !entry.why.trim())).toEqual([]);
  });

  it("9. the grammar tells physical sides from words, logical sides, twins and centring", () => {
    for (const token of ["left-0", "-ml-2", "max-md:pr-9", "rounded-l-full", "border-l-[3px]", "text-left", "start-0"]) {
      expect(logicalFor(token), token).not.toBeNull();
    }
    for (const token of ["left-behind", "right-click", "rounded-lg", "inset-s-0", "rtl:left-0", "inset-x-4"]) {
      expect(logicalFor(token), token).toBeNull();
    }
    expect(isCentring("left-1/2 -translate-x-1/2", "left-1/2")).toBe(true);
    expect(isRotated("rotate-45 border-l")).toBe(true);
  });

  it("10. files whose content is a left-to-right box hold no rtl: or ltr: utility", () => {
    const found = LTR_BOXES.filter((file) => existsSync(join(SRC, file))).flatMap((file) => {
      const source = readFileSync(join(SRC, file), "utf8");
      return sourceLiterals(source).flatMap(({ index, text }) => text.split(/\s+/)
        .filter((token) => DIRECTION_VARIANT.test(token))
        .map((token) => `${file}:${lineAt(source, index)} ${token}`));
    });
    expect(found).toEqual([]);
  });

  it("names the file, the line and the logical class of a planted physical side", () => {
    const planted = sourceFindings("components/Planted.tsx", `export const a = <div className="flex ml-2" />;\n`, new Set());
    expect(planted.classes).toEqual(["components/Planted.tsx:1 ml-2 → ms-2"]);
    const style = sourceFindings("components/Planted.tsx", `<div style={{ top: 0,\n  left: x }} />`, new Set());
    expect(style.styles).toEqual(["components/Planted.tsx:2 left: x }} />"]);
    expect(cssFindings("x.css", "/* left: 0 */\n.a {\n  margin-right: 4px;\n}\n", new Set())).toEqual(["x.css:3 margin-right: 4px"]);
  });

  it("names a sideways translate, origin or gradient with no rtl: twin, and passes twins, centring and zero", () => {
    const planted = sourceFindings("components/Planted.tsx", [
      `<div className="origin-top-left -translate-x-2" />`,
      `<div className="origin-left rtl:origin-right max-md:-translate-x-full max-md:rtl:translate-x-full" />`,
      `<div className="bg-linear-to-r rtl:-translate-x-1" />`,
      `<div className="left-1/2 -translate-x-1/2 translate-x-0" />`,
      `<div className="absolute -translate-x-1/2" />`,
    ].join("\n"), new Set());
    expect(planted.twins).toEqual([
      "components/Planted.tsx:1 origin-top-left", "components/Planted.tsx:1 -translate-x-2",
      "components/Planted.tsx:3 bg-linear-to-r", "components/Planted.tsx:5 -translate-x-1/2",
    ]);
  });

  it("names an icon that points along the line without its mirror, and passes the mirrored, turned and kept ones", () => {
    const used = new Set<Keep>();
    const planted = iconFindings("components/CodeBlock.tsx", [
      `<ArrowRight size={13} />`,
      `<ChevronRight size={13}`,
      `  className={cn("shrink-0", open && "x")} />`,
      `<ChevronLeft size={16} className="rtl:-scale-x-100" /><Send className={cn("a", disclosureChevron(open))} />`,
      `<ChevronRight className={MENU_TRAILING} /><Reply className="rtl:rotate-180" /><ChevronDown /><LogOutline />`,
      `<WrapText size={14} aria-hidden="true" />`,
    ].join("\n"), used);
    expect(planted).toEqual(["components/CodeBlock.tsx:1 ArrowRight", "components/CodeBlock.tsx:2 ChevronRight"]);
    expect([...used].map((entry) => entry.snippet)).toEqual(['<WrapText size={14} aria-hidden="true" />']);
  });

  it("PluginsPanel and PeopleStack no longer reverse their space-x", () => {
    for (const file of ["components/PluginsPanel.tsx", "components/bot-access/PeopleStack.tsx"]) {
      expect(readFileSync(join(SRC, file), "utf8"), file).not.toContain("space-x-reverse");
    }
  });

  it("a keep entry exempts only the classes it names, as whole tokens", () => {
    const file = "components/usage/TraceWaterfall.tsx";
    expect(sourceFindings(file, `cn("text-[12px]", index === 0 && "pl-2")`, new Set()).classes).toEqual([]);
    const planted = sourceFindings(file, `<span className="ml-2 pl-20 rounded-md" />\n<span className="sm:pl-2 pl-2" />`, new Set());
    expect(planted.classes).toEqual([`${file}:1 ml-2 → ms-2`, `${file}:1 pl-20 → ps-20`, `${file}:2 sm:pl-2 → sm:ps-2`]);
  });

  it("the Diwali keep entry exempts the fireworks only, not other rules naming the skin", () => {
    const shared = `:is([data-skin="midnight"], [data-skin="diwali"]) .sidebar-row { padding-left: 12px; text-align: left; }`;
    expect(cssFindings("styles.css", shared, new Set())).toEqual(["styles.css:1 padding-left: 12px", "styles.css:1 text-align: left"]);
    const tokens = `[data-skin="diwali"] {\n  margin-left: 4px;\n}`;
    expect(cssFindings("styles.css", tokens, new Set())).toEqual(["styles.css:2 margin-left: 4px"]);
  });
});
