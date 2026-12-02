// The held-secret checks the Ask bridge and the shadows run over a library on every question: nothing is folded or
// scrubbed while no scrubber holds anything, a document's verdict is kept while it and what is held stay the same, and
// longestRun reads every UTF-16 unit as RUN_BREAK does.
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK, heldSecretsGeneration } from "../../shared/redact.ts";
import { HOSTED_MASKING, heldInLabelledPassages, heldInRanking, heldInReply, heldInText, LOCAL_MASKING, longestRun } from "./answer.ts";

const removals: Array<() => void> = [];
afterEach(() => { for (const remove of removals.splice(0)) remove(); });

/** A scrubber that masks `held` (none while empty), says what it holds as the real ones do (another generation
 * whenever `held` changes), and counts its scrubs. */
function holding(...held: string[]) {
  let seen = JSON.stringify(held);
  let generation = 0;
  const scrubber = {
    held,
    scrubs: 0,
    scrub(text: string) {
      scrubber.scrubs += 1;
      return scrubber.held.reduce((out, value) => out.split(value).join(HELD_SECRET_MASK), text);
    },
    state() {
      const now = JSON.stringify(scrubber.held);
      if (now !== seen) [seen, generation] = [now, generation + 1];
      return { generation, holds: scrubber.held.length > 0 };
    },
  };
  removals.push(addHeldSecretScrubber((text) => scrubber.scrub(text), () => scrubber.state()));
  return scrubber;
}

const library = (count: number, text = "Vacation requests need five days of notice.") =>
  Array.from({ length: count }, (_, index) => ({ id: `${index}`.padStart(64, "0"), name: `Policy ${index}.txt`, passages: [`${text} Section ${index}.`] }));

describe("the held secrets' generation", () => {
  it("is empty while every scrubber holds nothing, changes with what one holds, and is unknown beside a bare scrubber", () => {
    expect(heldSecretsGeneration()).toBe("");
    const first = holding();
    const second = holding();
    expect(heldSecretsGeneration()).toBe("");
    first.held.push("hunter2pass");
    const one = heldSecretsGeneration();
    expect(one).not.toBe("");
    expect(one).not.toContain("hunter2pass");
    first.held.push("other-value");
    const two = heldSecretsGeneration();
    expect(two).not.toBe(one);
    // A value let go is another generation too.
    first.held.pop();
    expect(heldSecretsGeneration()).not.toBe(two);
    // The same value held by another scrubber is another generation: scrubbers mask in their own ways.
    const firstOnly = heldSecretsGeneration();
    first.held.length = 0;
    second.held.push("hunter2pass");
    expect(heldSecretsGeneration()).not.toBe(firstOnly);
    removals.push(addHeldSecretScrubber((text) => text));
    expect(heldSecretsGeneration()).toBeNull();
  });
});

describe("the held-secret checks over a library", () => {
  it("fold and scrub nothing while nothing is held, yet still find the mask itself", () => {
    const scrubber = holding();
    const documents = library(40);
    expect(heldInRanking("How much notice?", documents, HOSTED_MASKING)).toBe(false);
    // Past the masking's own scrub (the question, and each passage once prepared), the checks scrub nothing.
    scrubber.scrubs = 0;
    expect(heldInRanking("How much notice?", documents, HOSTED_MASKING)).toBe(false);
    expect(scrubber.scrubs).toBe(1);
    scrubber.scrubs = 0;
    expect(heldInLabelledPassages(documents)).toBe(false);
    expect([heldInText("hunter2pass"), heldInReply("{\"quote\":\"hunter2pass\"}")]).toEqual([false, false]);
    expect(scrubber.scrubs).toBe(0);
    // A file holding the mask, or a question whose masking would, counts as ever.
    expect(heldInRanking("How much notice?", [...documents, { id: "f".repeat(64), name: "Wifi.txt", passages: [`The password is ${HELD_SECRET_MASK}.`] }], LOCAL_MASKING)).toBe(true);
    expect(heldInRanking(`Is it ${HELD_SECRET_MASK}?`, documents, LOCAL_MASKING)).toBe(true);
  });

  it("answer as before once something is held, and keep each document's verdict until it or what is held changes", () => {
    const scrubber = holding("unrelated-value");
    const documents = library(30);
    expect(heldInRanking("How much notice?", documents, LOCAL_MASKING)).toBe(false);
    const first = scrubber.scrubs;
    expect(first).toBeGreaterThan(documents.length);
    // The same library, read again for the next question: only the question is checked.
    expect(heldInRanking("How many days?", documents, LOCAL_MASKING)).toBe(false);
    const again = scrubber.scrubs - first;
    expect(again).toBeLessThan(40);
    // A value held since: every document is read again, and the one holding it is found.
    scrubber.held.push("Section 7");
    expect(heldInRanking("How many days?", documents, LOCAL_MASKING)).toBe(true);
    expect(heldInLabelledPassages(documents)).toBe(true);
    // A document changed under the same id is read again too.
    scrubber.held.splice(1);
    const changed = documents.map((document, index) => (index === 3 ? { ...document, passages: ["The code is unrelated-value."] } : document));
    expect(heldInRanking("How many days?", changed, LOCAL_MASKING)).toBe(true);
    expect(heldInRanking("How many days?", documents, LOCAL_MASKING)).toBe(false);
  });

  it("read a sheet's name as stored text, under the same id once it changes", () => {
    holding("zebra-unicorn-7731");
    const rota = { id: "d".repeat(64), name: "Rota.xlsx", passages: ["Ward B: Grace."], pages: [2], labels: ["March", "April"] };
    expect(heldInLabelledPassages([rota])).toBe(false);
    expect(heldInRanking("Who is on ward B?", [rota], HOSTED_MASKING)).toBe(false);
    const renamed = { ...rota, labels: ["March", "Zebra-Unicorn-7731"] };
    expect(heldInLabelledPassages([renamed])).toBe(true);
    expect(heldInRanking("Who is on ward B?", [renamed], HOSTED_MASKING)).toBe(true);
    expect(heldInLabelledPassages([rota])).toBe(false);
  });

  it("count a check cut short while it reads the passages as prepared as finding one, though the passages before the cut hold none (verification)", () => {
    // "zebracity" shows only once ranking prepares the last file (terms() turns "zebracities" into it): the stored
    // passages hide it, so only the read of the prepared passages, which the cut stops short of it, would find it.
    holding("zebracity");
    const documents = [...library(4), { id: "c".repeat(64), name: "Cities.txt", passages: ["The zebracities are listed in the annex."] }];
    expect(heldInLabelledPassages(documents)).toBe(false);
    let checks = 0;
    // One check before each stored file, then one before each prepared file: the cut comes before the last of them.
    const until = () => ++checks > 2 * documents.length - 1;
    expect(heldInRanking("How much notice?", documents, LOCAL_MASKING, { until })).toBe(true);
    expect(checks).toBe(2 * documents.length);
    // Read to its end, the check finds the value there; with no value past the cut, a check that ends in time finds none.
    expect(heldInRanking("How much notice?", documents, LOCAL_MASKING)).toBe(true);
    expect(heldInRanking("How much notice?", documents.slice(0, -1), LOCAL_MASKING, { until: () => false })).toBe(false);
  });

  it("remember nothing beside a scrubber that cannot say what it holds", () => {
    let held = "";
    removals.push(addHeldSecretScrubber((text) => (held ? text.split(held).join(HELD_SECRET_MASK) : text)));
    const documents = library(5);
    expect(heldInRanking("How much notice?", documents, LOCAL_MASKING)).toBe(false);
    held = "Section 2";
    expect(heldInRanking("How much notice?", documents, LOCAL_MASKING)).toBe(true);
  });
});

describe("longestRun", () => {
  const RUN_BREAK = /[\s"\\{}[\]:,]/u;
  const slow = (text: string) => {
    let longest = 0;
    let run = 0;
    for (let index = 0; index < text.length; index += 1) {
      run = RUN_BREAK.test(text[index]!) ? 0 : run + 1;
      longest = Math.max(longest, run);
    }
    return longest;
  };

  it("breaks a run at exactly the UTF-16 units RUN_BREAK matches, every one of them", () => {
    for (let unit = 0; unit < 0x10000; unit += 1) {
      const text = `ab${String.fromCharCode(unit)}cd`;
      expect(longestRun(text), unit.toString(16)).toBe(slow(text));
    }
    for (const text of ["", "x".repeat(5_000), `${"y".repeat(3)}\u{1F600}${"y".repeat(3)}`, "\uD800\uDC00\uD800", "a b\u3000c\uFEFFd\u2028e"]) {
      expect(longestRun(text), text.slice(0, 10)).toBe(slow(text));
    }
  });
});
