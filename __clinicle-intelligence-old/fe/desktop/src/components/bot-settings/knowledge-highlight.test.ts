import { expect, it } from "vitest";
import { evidenceRanges } from "./knowledge-highlight";

it("maps an excerpt to its precise positions across PDF text runs", () => {
  expect(evidenceRanges(["The cost was ", "€25", " per day."], "25 per day.")).toEqual([
    { item: 1, start: 1, end: 3 },
    { item: 2, start: 1, end: 9 },
  ]);
  expect(evidenceRanges(["Vacation", "requires", "five", "days."], "requires five days")).toEqual([
    { item: 1, start: 0, end: 8 },
    { item: 2, start: 0, end: 4 },
    { item: 3, start: 0, end: 4 },
  ]);
  expect(evidenceRanges(["Try 172 percent."], "72 percent")).toEqual([]);
});

it("uses the cited passage to disambiguate duplicate text on the same page", () => {
  const items = ["Before opening:", "Use code COBALT-42.", "At close:", "Use code COBALT-42."];
  expect(evidenceRanges(items, "COBALT-42")).toEqual([]);
  expect(evidenceRanges(items, "COBALT-42", "At close: Use code COBALT-42.")).toEqual([{ item: 3, start: 9, end: 18 }]);
});

it("keeps punctuation and digits significant for codes and measurements", () => {
  expect(evidenceRanges(["COBALT42", "COBALT-42"], "COBALT-42")).toEqual([{ item: 1, start: 0, end: 9 }]);
  expect(evidenceRanges(["COBALT42"], "COBALT-42")).toEqual([]);
  expect(evidenceRanges(["7.2 percent"], "72 percent")).toEqual([]);
});

it("uses PDF line breaks without inserting spaces between styled fragments of a figure label", () => {
  const items = ["See the results", "", " (fig. 4-16", "B", ")."];
  const lineEnds = [false, true, false, false, false];
  expect(evidenceRanges(items, "(fig. 4-16B).", undefined, lineEnds)).toEqual([
    { item: 2, start: 1, end: 11 }, { item: 3, start: 0, end: 1 }, { item: 4, start: 0, end: 2 },
  ]);
  expect(evidenceRanges(items, "4-16", undefined, lineEnds)).toEqual([]);
});

it("finds a word that a line break split with a hyphen", () => {
  expect(evidenceRanges(["The treat-", "ment plan"], "treatment plan", undefined, [true, false])).toEqual([
    { item: 0, start: 4, end: 9 },
    { item: 1, start: 0, end: 9 },
  ]);
});

it("finds Arabic text that has vowel marks when the quote has none, and the other way round", () => {
  const items = ["يَجِبُ تَقْدِيمُ الطَّلَبِ"];
  const [range] = evidenceRanges(items, "تقديم الطلب");
  expect(items[0]!.slice(range!.start, range!.end)).toBe("تَقْدِيمُ الطَّلَب");
  expect(evidenceRanges(["تقديم الطلب"], "تَقْدِيمُ الطَّلَبِ")).toEqual([{ item: 0, start: 0, end: 11 }]);
});
