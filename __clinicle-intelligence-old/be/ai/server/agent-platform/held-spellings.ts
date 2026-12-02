// The scrubbers mask a held value's exact text. A value respelled before it was held (words lower-cased, whitespace
// collapsed, spaces trimmed by a request) is looked for here, by the forms the scrubbers list
// (HeldSecretsState.forms) respelled the same way. A scrubber that lists none is left to its exact masking; the server's
// three all list theirs. Each check is of what is held when it is built, so it is built after the last await.
import { HELD_CUT_MIN, heldLastingForms, heldSecretForms, heldSecretsGeneration, scrubHeldSecretsAnd, type Stretch } from "../../shared/redact.ts";
import { contentStems, normalize } from "./analytics/resolver.ts";

/** A respelled form with fewer characters than this names too much ordinary text to be looked for. */
const SHORTEST = 4;
const forms = (): readonly string[] => heldSecretForms() ?? [];

/** What `build` makes of the held forms, made again only once the held secrets' generation changes. */
function ofHeld<Made>(build: (held: readonly string[]) => Made): () => Made {
  let kept: { generation: string; made: Made } | undefined;
  return () => {
    const generation = heldSecretsGeneration();
    if (generation !== null && kept?.generation === generation) return kept.made;
    const made = build(forms());
    if (generation !== null) kept = { generation, made };
    return made;
  };
}

/** Words as resolver.ts writes those of a question, an alias or an id, a hyphen parting them too. */
const words = (text: string) => normalize(text.replace(/-/gu, " "));

/** Whether a text writes a held value as words: in any capitals and without its accents, whole or parted where the
 * value parts itself (its spaces and punctuation, a capital after a lower-case letter). Whole words only. It cannot tell
 * the platform's lower case from a person's, so an ordinary word held as a password is found wherever words are
 * compared (DECISIONS 102). A text costs one pass over its words, trying the held values that begin with each. */
export const heldWords: () => (text: string) => boolean = ofHeld((held) => {
  const byFirst = new Map<string, Set<string>>();
  for (const form of held) {
    for (const spelled of [words(form), words(form.toLowerCase())]) {
      if (spelled.replaceAll(" ", "").length < SHORTEST) continue;
      const first = spelled.split(" ", 1)[0]!;
      byFirst.set(first, (byFirst.get(first) ?? new Set()).add(` ${spelled} `));
    }
  }
  if (!byFirst.size) return () => false;
  return (text: string) => {
    const said = ` ${words(text)} `;
    for (let at = 0, end = said.indexOf(" ", 1); end > 0; at = end, end = said.indexOf(" ", at + 1)) {
      for (const spelled of byFirst.get(said.slice(at + 1, end)) ?? []) if (said.startsWith(spelled, at)) return true;
    }
    return false;
  };
});

/** An id's letters as semantic/registry.ts `asId` spells a text's, its separators out. */
const slugged = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/gu, "");

/** The length semantic/registry.ts `asId` and the metadata agent cut an id made from a text to. */
const ID_CUT = 60;

/** Whether an id spells a held value, parted anywhere: a run of its whole words, joined, is the value's words joined, or
 * the value as the platform spells an id (which drops an accented letter's mark, and a letter it cannot spell). An id
 * cut to ID_CUT also when, its separators out, it ends with the first HELD_CUT_MIN or more letters of a held value so
 * spelled (one-time codes aside: DECISIONS 108). */
export const heldInId: () => (id: string) => boolean = ofHeld((held) => {
  const spell = (form: string) => [words(form.toLowerCase()).replaceAll(" ", ""), slugged(form)];
  const spelled = new Set(held.flatMap(spell).filter((one) => one.length >= SHORTEST));
  const longest = [...spelled].reduce((most, one) => Math.max(most, one.length), 0);
  const cut = [...new Set((heldLastingForms() ?? []).flatMap(spell))].filter((one) => one.length > HELD_CUT_MIN);
  return (id: string) => {
    if (id.length >= ID_CUT && cut.length) {
      const letters = slugged(id);
      if (cut.some((one) => Array.from({ length: one.length - HELD_CUT_MIN }, (_, more) => one.slice(0, HELD_CUT_MIN + more)).some((start) => letters.endsWith(start)))) return true;
    }
    const parts = words(id).split(" ");
    return parts.some((_, from) => {
      for (let at = from, run = ""; at < parts.length && run.length < longest; at++) if (spelled.has(run += parts[at]!)) return true;
      return false;
    });
  };
});

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Whether a passage, its whitespace collapsed and its ends trimmed, writes a held value otherwise than masking finds it:
 * with other whitespace inside it, or, where the passage begins or ends, without the whitespace the value begins or ends
 * with. There it counts only as a whole word, so a passage ending "delegate" does not hold "gate ". */
export const heldCollapsed: () => (passage: string) => boolean = ofHeld((held) => {
  const respelled = held.flatMap((form) => {
    const one = form.replace(/\s+/gu, " ");
    const core = one.trim();
    return core.length < SHORTEST || (one === form && one === core) ? [] : [{ one, core, collapsed: one !== form }];
  });
  if (!respelled.length) return () => false;
  return (passage: string) => {
    const text = passage.replace(/\s+/gu, " ").trim();
    return respelled.some(({ one, core, collapsed }) => (collapsed && text.includes(one))
      || (one.startsWith(" ") && text.startsWith(core) && !LETTER_OR_DIGIT.test(text.charAt(core.length)))
      || (one.endsWith(" ") && text.endsWith(core) && !LETTER_OR_DIGIT.test(text.charAt(text.length - core.length - 1))));
  };
});

/** Whether a question's pattern (resolver.ts content stems) holds every content stem of a held value. */
export const heldStems: () => (pattern: string) => boolean = ofHeld((held) => {
  const stemmed = held.flatMap((form) => [contentStems(form), contentStems(form.toLowerCase())]).filter((stems) => stems.join("").length >= SHORTEST);
  return (pattern: string) => {
    const kept = new Set(pattern.split(" "));
    return stemmed.some((stems) => stems.every((stem) => kept.has(stem)));
  };
});

/** Where a text writes a held value that has whitespace inside it with other whitespace there. Where the whitespace
 * inside is the value's own, the exact masking and the trimmed edges below decide. */
const heldSpacedOtherwise: () => (text: string) => Stretch[] = ofHeld((held) => {
  const spaced = held.flatMap((form) => {
    const core = form.trim();
    const parts = core.split(/\s+/u);
    if (parts.length < 2 || parts.join("").length < SHORTEST) return [];
    return [{ core, pattern: new RegExp(parts.map((part) => part.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")).join("\\s+"), "gu") }];
  });
  return (text: string) => spaced.flatMap(({ core, pattern }) =>
    Array.from(text.matchAll(pattern)).flatMap(({ 0: found, index }): Stretch[] => found === core ? [] : [[index, index + found.length]]));
});

/** Typed texts read together, joined by a space, and masked, also where a request trimmed the spaces a held value
 * begins or ends with (what is left of the value is then at the start or the end of a typed text), and where a person
 * spaced a value otherwise than it is held. Security invariant: those places are masked as one with every value held,
 * found in the joined text as given, so neither hides the rest of the other. Nothing held: the texts joined, as they
 * are. */
export function scrubTypedTogether(typed: readonly string[]): string {
  const text = typed.join(" ");
  const edges: Stretch[] = [];
  let from = 0;
  for (const part of typed) {
    const to = from + part.length;
    for (const form of forms()) {
      const core = form.trim();
      if (core === form || core.length < SHORTEST) continue;
      const opening = form.trimStart();
      const closing = form.trimEnd();
      if (part === core) edges.push([from, to]);
      if (opening !== form && part.startsWith(opening)) edges.push([from, from + opening.length]);
      if (closing !== form && part.endsWith(closing)) edges.push([to - closing.length, to]);
    }
    from = to + 1;
  }
  return scrubHeldSecretsAnd(text, [...edges, ...heldSpacedOtherwise()(text)]);
}

/** scrubTypedTogether of one typed text. */
export const scrubTyped = (text: string): string => scrubTypedTogether([text]);
