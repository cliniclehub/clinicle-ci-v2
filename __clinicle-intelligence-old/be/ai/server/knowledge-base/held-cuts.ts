// A held secret the chunker cut across passages (store.ts `segments` cuts a file at a paragraph break, a line break, a
// space, or inside a word longer than a passage), or one whose layout it or the labelling rewrote. No one passage holds
// the value as the scrubbers match it, so masking each passage alone sends every piece of it: to a model, to the
// embeddings and into the vector store. Security review of the Knowledge Base (BLOCKERS M-1; CONTINUE C1).
import { createHash } from "node:crypto";

import { HELD_CUT_MIN, heldLastingForms, heldSecretForms, heldSecretsGeneration, maskHeld } from "../../shared/redact.ts";

/** A text as held forms are matched across cuts: without whitespace, which the chunker cuts at and drops (a cut inside
 * a word leaves no joiner, and each passage is read on into the next with none) or rewrites (pack joins units with
 * one space), and with each run of quotes as one (a CSV cell doubles a quote). A form that is a substring of the text
 * the chunker cut is a substring of it read so, whatever kind each cut is; the converse only over-reports. */
const bare = (text: string) => text.replace(/\s+/gu, "").replace(/"+/gu, '"');

/** A text as held forms are matched inside one text: a table's escaped bar as the bar (labelling cuts a cell there) and
 * each run of whitespace as one space, which the chunker (`normalizedLines`: a tab, several spaces, a line's end) and the
 * labelling (a CSV cell's line breaks, a CRLF) rewrite or collapse. Whitespace stays a word break, so text that holds
 * no held value keeps one. */
const spaced = (text: string) => text.replace(/\\\|/gu, "|").replace(/\s+/gu, " ");

/** The fewest characters a held form has besides whitespace to be looked for in another layout: the Vault holds no
 * shorter value (vault-store.ts MIN_SECRET). */
const LAYOUT_MIN = 4;
/** Lines a page may end or start with between the halves of a value split across a page break: a page number, a date,
 * a title (pdf.ts drops only running lines of 12 characters or more on most pages). Up to this many on each side, so up
 * to twice as many between the halves. */
const PAGE_LINES = 2;

/** How much of `next`'s start repeats `previous`'s whole lines: the header every passage of a CSV or a table starts with. */
function repeatedHeader(previous: string, next: string): number {
  const limit = Math.min(previous.length, next.length);
  let same = 0;
  while (same < limit && previous.charCodeAt(same) === next.charCodeAt(same)) same++;
  return same ? next.lastIndexOf("\n", same - 1) + 1 : 0;
}

/** The index of the span `position` falls in, of spans ending (exclusive) at `ends`. */
function spanAt(ends: readonly number[], position: number): number {
  let low = 0;
  let high = ends.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ends[middle]! > position) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Each hit of each of `forms` in `texts` joined: `hit(start, end)` with the hit's place (end exclusive) in `ends`'s terms. */
function eachHit(texts: readonly string[], forms: Iterable<string>, hit: (start: number, end: number, ends: readonly number[], form: string) => void, separator = ""): void {
  const ends: number[] = [];
  let length = 0;
  for (const text of texts) {
    length += text.length;
    ends.push(length);
    length += separator.length;
  }
  const joined = texts.join(separator);
  for (const form of forms) {
    for (let at = joined.indexOf(form); at !== -1; at = joined.indexOf(form, at + 1)) hit(at, at + form.length, ends, form);
  }
}

/** Adds to `left` every index of `texts` a held form (bare) runs into from a neighbour: each hit in the texts read on
 * into one another that starts in one text and ends in another, and every text between. */
function crossed(texts: readonly string[], forms: ReadonlySet<string>, left: Set<number>): void {
  let quoted = false;
  const pieces = texts.map((text) => {
    let piece = bare(text);
    if (quoted && piece.startsWith('"')) piece = piece.slice(1);
    if (piece) quoted = piece.endsWith('"');
    return piece;
  });
  eachHit(pieces, forms, (start, end, ends) => {
    const first = spanAt(ends, start);
    const last = spanAt(ends, end - 1);
    for (let index = first; index <= last && first < last; index++) left.add(index);
  });
}

/** Adds to `left` both texts of each neighbouring pair a held form (bare) runs across from one into the other once up
 * to `lines` lines (blank ones aside) are taken off the end of the first, the start of the second, or both: other
 * text, such as a page number, between the halves of a value split across two pages; with `direct`, also as they are.
 * Lines are taken off only at a page break: where `pages` (each text's page) changes, or at every cut without `pages`.
 * Each pair is read only as far as the forms it is searched for reach, so a value is found over two texts at most. */
function acrossCuts(texts: readonly string[], forms: ReadonlySet<string>, left: Set<number>, lines: number, direct: boolean, pages?: readonly number[]): void {
  // Forms by the power of two their length is under: each is searched for in windows only as wide as it needs.
  const byReach = new Map<number, string[]>();
  for (const form of forms) {
    if (form.length < 2) continue;
    const reach = 2 ** Math.ceil(Math.log2(form.length));
    const group = byReach.get(reach);
    if (group) group.push(form);
    else byReach.set(reach, [form]);
  }
  if (!byReach.size || texts.length < 2) return;
  // Each text bare, with where each of its lines (blank ones aside) ends in it.
  const read = texts.map((text) => {
    const ends: number[] = [];
    let full = "";
    for (const line of text.split("\n")) {
      const piece = bare(line);
      if (!piece) continue;
      full += piece;
      ends.push(full.length);
    }
    return { full, ends };
  });
  /** The last `size` characters of `text` without its last `skip` lines, or the first ones without its first. */
  const tail = ({ full, ends }: (typeof read)[number], skip: number, size: number) => full.slice(Math.max(0, ends[ends.length - 1 - skip]! - size), ends[ends.length - 1 - skip]);
  const head = ({ full, ends }: (typeof read)[number], skip: number, size: number) => full.slice(skip ? ends[skip - 1]! : 0, (skip ? ends[skip - 1]! : 0) + size);
  for (const [reach, group] of byReach) {
    const windows: string[] = [];
    const pairs: Array<{ index: number; split: number }> = [];
    for (let index = 0; index + 1 < texts.length; index++) {
      const before = read[index]!;
      const after = read[index + 1]!;
      const most = pages === undefined || pages[index] !== pages[index + 1] ? lines : 0;
      for (let end = 0; end <= most && end < before.ends.length; end++) {
        const ending = tail(before, end, reach - 1);
        for (let skip = end || direct ? 0 : 1; skip <= most && skip < after.ends.length; skip++) {
          const opening = head(after, skip, reach - 1);
          windows.push(ending + (ending.endsWith('"') && opening.startsWith('"') ? opening.slice(1) : opening));
          pairs.push({ index, split: ending.length });
        }
      }
    }
    eachHit(windows, group, (start, end, ends) => {
      const at = spanAt(ends, start);
      const offset = at ? ends[at - 1]! + 1 : 0;
      if (end > ends[at]! || start - offset >= pairs[at]!.split || end - offset <= pairs[at]!.split) return;
      left.add(pairs[at]!.index).add(pairs[at]!.index + 1);
    }, "\0");
  }
}

/** Each held form's layout as `rewritten` looks for it (spaced, trimmed). Only a form with whitespace or a bar can be
 * in another layout (spaced changes nothing else). */
function layoutsOf(forms: readonly string[]): ReadonlySet<string> {
  const layouts = new Set<string>();
  for (const form of forms) {
    if (!/[\s|]/u.test(form)) continue;
    const layout = spaced(form).trim();
    if (layout.replace(/\s+/gu, "").length >= LAYOUT_MIN) layouts.add(layout);
  }
  return layouts;
}

/** Whether `layout` is somewhere in `text` (as spaced reads it) that `masked`, the text with each character the held
 * forms mask "\0" in its place, leaves a character of; also where it cannot be placed (fails closed). */
function showing(text: string, masked: string, layout: string): boolean {
  const pattern = new RegExp(layout.replace(/[.*+?^${}()[\]\\]/gu, "\\$&").replace(/ /gu, "\\s+").replace(/\|/gu, "\\\\?\\|"), "g");
  let placed = false;
  for (let match = pattern.exec(text); match; pattern.lastIndex = match.index + 1, match = pattern.exec(text)) {
    placed = true;
    if (/[^\0]/u.test(masked.slice(match.index, match.index + match[0].length))) return true;
  }
  return !placed;
}

/** Adds to `left` every index of `texts` that holds a held form in another layout than the scrubbers match (`layouts`,
 * layoutsOf), where masking every held form (`forms`, overlapping ones as one) does not cover it: the chunker or the
 * labelling rewrote its whitespace, or a table escaped its bar. Read in a text not yet masked, a held value inside it
 * or overlapping it is masked here only where the scrubbers mask it, so its mask cannot hide the layout. */
function rewritten(texts: readonly string[], layouts: ReadonlySet<string>, forms: readonly string[], left: Set<number>): void {
  if (!layouts.size) return;
  const found = new Map<number, Set<string>>();
  eachHit(texts.map(spaced), layouts, (start, _end, ends, layout) => {
    const index = spanAt(ends, start);
    if (left.has(index)) return;
    const hits = found.get(index);
    if (hits) hits.add(layout);
    else found.set(index, new Set([layout]));
  }, "\0");
  for (const [index, hits] of found) {
    const text = texts[index]!;
    const masked = maskHeld(text, [{ forms }], [], (length) => "\0".repeat(length));
    for (const layout of hits) {
      if (!showing(text, masked, layout)) continue;
      left.add(index);
      break;
    }
  }
}

const NONE: ReadonlySet<number> = new Set();
const FOUND_MAX = 256;
/** heldCutPassages's answers by the held secrets' generation and the passages' digest (and their pages'). */
const found = new Map<string, ReadonlySet<number>>();
/** The held forms as the searches read them, while the held secrets' generation is `generation`. */
interface Read { generation: string | null; bare: ReadonlySet<string>; layouts: ReadonlySet<string>; barLayouts: ReadonlySet<string> }
let lastRead: Read | undefined;

function read(generation: string | null, forms: readonly string[]): Read {
  if (generation !== null && lastRead?.generation === generation) return lastRead;
  // A form of whitespace and quotes alone (bare: one quote or none) runs across no cut: no held value is one.
  const next = { generation, bare: new Set(forms.map(bare).filter(Boolean)), layouts: layoutsOf(forms), barLayouts: layoutsOf(forms.filter((form) => form.includes("|"))) };
  if (generation !== null) lastRead = next;
  return next;
}

/** heldCutPassages ("stored", with `pages`), heldInPreparedTexts ("prepared", with `unmasked`), heldInWrittenTexts
 * ("written") and heldJoinedAcrossCuts ("joined"). One text is not remembered (the shadow asks of each string it sends,
 * which would crowd out the files). */
function search(texts: readonly string[], kind: "stored" | "prepared" | "written" | "joined", pages?: readonly number[], unmasked?: readonly string[]): ReadonlySet<number> {
  const generation = heldSecretsGeneration();
  if (generation === "" || !texts.length) return NONE;
  let key: string | undefined;
  if (generation !== null && texts.length > 1) {
    const digest = createHash("sha256");
    for (const text of texts) digest.update(`${text.length}:`).update(text);
    if (kind === "stored") digest.update(pages ? `\0${pages.join(",")}` : "\0*");
    if (unmasked) for (const text of unmasked) digest.update(`\0${text.length}:`).update(text);
    key = `${kind}\0${generation}\0${digest.digest("base64")}`;
    const before = found.get(key);
    if (before) return before;
  }
  const forms = heldSecretForms();
  const left = new Set<number>();
  if (forms === null) {
    if (texts.length > 1) texts.forEach((_, index) => left.add(index));
  } else {
    const held = read(generation, forms);
    if (kind === "stored") {
      crossed(texts, held.bare, left);
      const bodies = texts.map((text, index) => (index ? text.slice(repeatedHeader(texts[index - 1]!, text)) : text));
      if (bodies.some((text, index) => text !== texts[index])) crossed(bodies, held.bare, left);
      acrossCuts(texts, held.bare, left, PAGE_LINES, false, pages);
      // As stored, only a table's escaped bar: the masking reads whitespace as prepared, which heldInPreparedTexts reads.
      rewritten(texts.map((text) => (text.includes("\\|") ? text : "")), held.barLayouts, forms, left);
    } else if (kind === "written") {
      rewritten(texts, held.layouts, forms, left);
    } else {
      acrossCuts(texts, held.bare, left, 0, true);
      if (kind === "prepared") rewritten(texts, held.layouts, forms, left);
      // Before the masking too: there a held value inside or overlapping one in another layout is not yet masked.
      if (unmasked) rewritten(unmasked, held.layouts, forms, left);
    }
  }
  if (key === undefined) return left;
  if (found.size >= FOUND_MAX) found.delete(found.keys().next().value!);
  found.set(key, left);
  return left;
}

/** The indexes of a file's `passages` (as stored, in reading order) that a held value the chunker cut runs into from
 * a neighbour, however many passages it runs over and whatever kind each cut is (a CSV's or a table's passages are read
 * also without the header each repeats), or across up to PAGE_LINES lines either side of a page break (a page number
 * between a value's halves on two pages: where `pages`, each passage's page, changes; at every cut without `pages`, so
 * a file with none passes `[]`); and those holding one whole only with a table's bar escaped. Security invariant:
 * leaving these out, and those heldInPreparedTexts finds once they are prepared, no piece of such a value is sent.
 * Every index of two or more when a scrubber holding a value cannot list what it masks (fails closed); none when
 * nothing is held. One search of the file per held secrets' generation: as long as masking it once. */
export const heldCutPassages = (passages: readonly string[], pages?: readonly number[]): ReadonlySet<number> => search(passages, "stored", pages);

/** The indexes of a file's passages as they were prepared (labelled and masked, in reading order; "" for one left out)
 * that hold a held value in another layout than the scrubbers match (rewritten: a tab, several spaces, a line break or
 * a CRLF where it has one space, a CSV cell's quotes undoubled beside its collapsed whitespace), or that the labelling
 * or the masking joined across a cut between two of them (a dropped instruction sentence joins the text either side).
 * `unmasked`, each text as it was just before the masking, is read for the layouts too: in a masked text, the mask of a
 * held value inside or overlapping one in another layout breaks that layout (CONTINUE C1). A caller that has the texts
 * only masked gives none, and is told only of what the masks left whole. Fails closed and caches as heldCutPassages. */
export const heldInPreparedTexts = (texts: readonly string[], unmasked?: readonly string[]): ReadonlySet<number> => search(texts, "prepared", undefined, unmasked);

/** The indexes of `texts` ("" for one not to read) that hold a held value in another layout than the scrubbers match
 * where the held forms, found in the text as given and overlapping ones as one, do not cover it: heldInPreparedTexts's
 * layout search alone, for texts as a step of the masking is given them. Fails closed and caches as heldCutPassages. */
export const heldInWrittenTexts = (texts: readonly string[]): ReadonlySet<number> => search(texts, "written");

/** The indexes of texts read on from one into the next that a held form (without whitespace) runs across a cut
 * between two of them into: heldInPreparedTexts's cut search alone. Fails closed and caches as heldCutPassages. */
export const heldJoinedAcrossCuts = (texts: readonly string[]): ReadonlySet<number> => search(texts, "joined");

/** Each held form as the labelling (tables.ts labelledRow) writes it where its `,` or `|` parted cells: each part
 * trimmed, its whitespace one space, the next part after "; <that cell's label>: ", a table's escaped bar leaving its
 * backslash. Only a form of two parts or more, with LAYOUT_MIN characters besides whitespace. */
const labelledOf = (forms: readonly string[]) => forms.flatMap((form) => {
  const parts = form.split(/[,|]/u).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.join("").replace(/\s+/gu, "").length < LAYOUT_MIN) return [];
  return [new RegExp(parts.map((part) => part.replace(/[.*+?^${}()[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+")).join("\\\\?; [^;\\n]*: "), "u")];
});

/** The indexes of `texts`, passages as the Knowledge Base stored them (labelled and masked) before a value was held and
 * read alone, that a fresh preparation now leaves out for it: holding it in another layout (heldInWrittenTexts's
 * search), at a cut (ending with its first HELD_CUT_MIN or more characters, or starting with its last ones, whitespace
 * read as one space), or labelled across cells (labelledOf). Not cached: a purge reads each page once. Every index
 * when a scrubber cannot list what it masks (fails closed); none when nothing is held. */
export function heldInStoredRows(texts: readonly string[]): ReadonlySet<number> {
  const generation = heldSecretsGeneration();
  if (generation === "" || !texts.length) return NONE;
  const forms = heldSecretForms();
  const lasting = heldLastingForms();
  if (forms === null || lasting === null) return new Set(texts.keys());
  const left = new Set<number>();
  rewritten(texts, read(generation, forms).layouts, forms, left);
  const one = (text: string) => text.replace(/\s+/gu, " ");
  const edges = lasting.map(one).filter((form) => form.length > HELD_CUT_MIN);
  const labelled = labelledOf(forms);
  texts.forEach((text, index) => {
    const spacedText = one(text);
    const atCut = edges.some((form) => {
      for (let size = Math.min(form.length - 1, spacedText.length); size >= HELD_CUT_MIN; size--) if (spacedText.endsWith(form.slice(0, size)) || spacedText.startsWith(form.slice(-size))) return true;
      return false;
    });
    if (atCut || labelled.some((pattern) => pattern.test(text))) left.add(index);
  });
  return left;
}
