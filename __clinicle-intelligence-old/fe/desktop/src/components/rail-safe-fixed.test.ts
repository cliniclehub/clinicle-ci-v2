// The desktop rail of places is its own view over the window's left 36px. The page makes room with `padding-left` on
// <html> (the host bridge sets it and `--rail-beside`), which fixed elements ignore. So a card or toast pinned to
// the window's left edge must add the rail itself, or the rail covers its left side. Left to right that edge is the
// inline start (`--rail-start`), right to left the inline end (`--rail-end`): styles.css swaps the two.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (name.endsWith(".tsx") && !/\.test\./.test(name)) yield path;
  }
}

const fixed = (classes: string) => /(^|\s)fixed(\s|$)/.test(classes);

/** A fixed element pinned to the inline start: `left-<n>`, `left-[…]`, `inset-s-<n>`, `inset-s-[…]` or `inset-x-<n>`,
 * but not centred (`left-1/2`). */
const pinnedStart = (classes: string) => fixed(classes)
  && /(^|\s)(left-(\d|\[)|inset-s-(\d|\[)|inset-x-\d|start-\d)/.test(classes) && !/(^|\s)left-1\/2(\s|$)/.test(classes);

/** A fixed element pinned to the inline end: `right-<n>`, `right-[…]`, `inset-e-<n>` or `inset-e-[…]`. */
const pinnedEnd = (classes: string) => fixed(classes) && /(^|\s)(right|inset-e)-(\d|\[)/.test(classes) && !/(^|\s)right-1\/2(\s|$)/.test(classes);

/** What is wrong with a fixed element's classes, or null. */
function railProblem(classes: string): string | null {
  if (pinnedStart(classes) && !classes.includes("--rail-beside") && !classes.includes("--rail-start")) return "pinned to the start without --rail-start";
  if (pinnedEnd(classes) && !classes.includes("--rail-end")) return "pinned to the end without --rail-end";
  return null;
}

describe("fixed elements and the desktop rail", () => {
  it("make room for the rail when they are pinned to the window's left edge, in either direction", () => {
    const offending: string[] = [];
    for (const path of sources(SRC)) {
      for (const [, classes] of readFileSync(path, "utf8").matchAll(/"([^"\n]*\bfixed\b[^"\n]*)"/g)) {
        const problem = railProblem(classes!);
        if (problem) offending.push(`${relative(SRC, path)}: ${problem}: ${classes!.slice(0, 80)}`);
      }
    }
    expect(offending).toEqual([]);
  });

  it("knows a card that makes room from one that does not", () => {
    expect(railProblem("fixed bottom-4 inset-s-[calc(var(--rail-start)_+_1rem)] z-40")).toBeNull();
    expect(railProblem("fixed top-14 inset-s-[calc(var(--rail-start)_+_0.75rem)] inset-e-[calc(var(--rail-end)_+_0.75rem)]")).toBeNull();
    expect(railProblem("fixed bottom-4 left-1/2 -translate-x-1/2")).toBeNull();
    expect(railProblem("fixed bottom-4 inset-s-4")).toBe("pinned to the start without --rail-start");
    expect(railProblem("fixed bottom-4 inset-e-4")).toBe("pinned to the end without --rail-end");
    expect(railProblem("fixed bottom-4 inset-s-[calc(var(--rail-start)_+_1rem)] inset-e-4")).toBe("pinned to the end without --rail-end");
  });
});
