// Knowledge Base chunking in shadow (Slice 3c-1 of the Python migration): the passages are the same with the shadow on,
// the shadow sees a file's input and passages once, and a PDF's pages once for the whole file.
import { afterEach, describe, expect, it } from "vitest";

import { setShadowHook, type ShadowHook } from "../shadow-hook.ts";
import { pagePassages } from "./pdf.ts";
import { chunk } from "./store.ts";

afterEach(() => setShadowHook(null));

function watching(libraries: string[] = ["chunk"]) {
  const seen: { library: string; input: unknown; output: unknown }[] = [];
  const hook: ShadowHook = (library, input, output) => {
    if (libraries.includes(library)) seen.push({ library, input: structuredClone(input), output: structuredClone(output) });
  };
  hook.wants = (library) => libraries.includes(library);
  setShadowHook(hook);
  return seen;
}

const prose = `${"The ward opens at eight. Visitors sign the book at reception. ".repeat(40)}\n\nLast line.`;
const csv = "name,dose\nibuprofen,400 mg\nparacetamol,500 mg\n";
const topics = ["Fasting rules apply before surgery.", "Visitors sign in at reception.", "Dressings are changed daily.", "Pain is scored hourly."];
// The first line repeats on every page, so it is a running line and left out; each page's own text stays.
const pages = topics.map((topic, index) => `Clinic handbook, edition two\n${topic} ${`Page ${index + 1} notes: ${topic} `.repeat(25)}`);

describe("Knowledge Base chunking in shadow", () => {
  it("cuts the same passages and shows the shadow each file's input and passages", () => {
    const alone = [chunk("guide.md", prose), chunk("doses.csv", csv), chunk("page.txt", prose, { balanced: true })];
    const seen = watching();
    expect([chunk("guide.md", prose), chunk("doses.csv", csv), chunk("page.txt", prose, { balanced: true })]).toEqual(alone);
    expect(seen.map(({ input }) => input)).toEqual([
      { kind: "text", name: "guide.md", text: prose, balanced: false },
      { kind: "text", name: "doses.csv", text: csv, balanced: false },
      { kind: "text", name: "page.txt", text: prose, balanced: true },
    ]);
    expect(seen.map(({ output }) => output)).toEqual(alone.map((passages) => ({ passages })));
  });

  it("shows a PDF's pages once, not each page's chunk", () => {
    const alone = pagePassages("handbook.pdf", pages);
    const seen = watching();
    expect(pagePassages("handbook.pdf", pages)).toEqual(alone);
    expect(seen).toEqual([{ library: "chunk", input: { kind: "pages", name: "handbook.pdf", texts: pages }, output: alone }]);
    expect(alone.pages.length).toBe(alone.passages.length);
    expect(new Set(alone.pages)).toEqual(new Set([1, 2, 3, 4]));
    expect(alone.passages.join(" ")).not.toContain("Clinic handbook");
  });

  it("shows nothing to a shadow that does not compare chunks, and a throwing hook changes nothing", () => {
    const alone = chunk("guide.md", prose);
    const alonePages = pagePassages("handbook.pdf", pages);
    const other = watching(["redact"]);
    expect(chunk("guide.md", prose)).toEqual(alone);
    expect(other.filter(({ library }) => library === "chunk")).toEqual([]);
    const broken: ShadowHook = () => { throw new Error("the shadow broke"); };
    setShadowHook(broken);
    expect(chunk("guide.md", prose)).toEqual(alone);
    expect(pagePassages("handbook.pdf", pages)).toEqual(alonePages);
  });
});
