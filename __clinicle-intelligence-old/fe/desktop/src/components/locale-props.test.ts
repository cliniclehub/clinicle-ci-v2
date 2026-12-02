// A memoised view that shows words redraws on a language change only when it is handed the shown locale (i18n.ts's
// activeLocale): t() reads a module variable React cannot see. These views take it as an optional prop, so the typecheck
// does not catch a call site that leaves it out; this does. Dev previews (src/*-preview.tsx) and test harnesses
// (src/testing/) are not the app.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const MEMOISED = ["Sidebar", "ChatView", "GroupListItem", "ComputerNode", "TeamPicture", "ChatMarkdown"];

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((name) => name.split("\\").join("/"))
  .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx") && !/^[^/]*-preview\.tsx$/.test(name) && !name.startsWith("testing/"));

/** The opening tag at `start`: up to the first `>` outside braces, so `() => x` inside a prop does not end it. */
function openingTag(source: string, start: number): string {
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === ">" && depth === 0) return source.slice(start, index + 1);
  }
  return source.slice(start);
}

it("every memoised view that shows words is handed the shown locale wherever the app draws it", () => {
  const missing: string[] = [];
  let seen = 0;
  for (const file of sources) {
    const source = readFileSync(join(SRC, file), "utf8");
    for (const match of source.matchAll(new RegExp(`<(${MEMOISED.join("|")})[\\s/>]`, "g"))) {
      seen++;
      const tag = openingTag(source, match.index);
      if (!/\slocale=\{/.test(tag)) missing.push(`${file}:${source.slice(0, match.index).split("\n").length} <${match[1]}>`);
    }
  }
  expect(seen, "the scan found the call sites").toBeGreaterThan(10);
  expect(missing).toEqual([]);
});

it("App hands the sidebar and the chat the shown locale", () => {
  const app = readFileSync(join(SRC, "App.tsx"), "utf8");
  for (const name of ["Sidebar", "ChatView"]) {
    const start = app.search(new RegExp(`<${name}\\s`));
    expect(start, `App draws <${name}>`).toBeGreaterThan(-1);
    expect(openingTag(app, start)).toContain("locale={formatLocale()}");
  }
});
