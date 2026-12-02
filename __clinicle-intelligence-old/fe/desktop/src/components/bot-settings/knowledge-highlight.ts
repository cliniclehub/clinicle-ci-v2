// Finds a quoted excerpt inside the text items of a PDF page (or inside one passage) and returns where it sits, so it can
// be highlighted. Adapted from Clinicle Intelligence V1 (Apache-2.0, same owner), without its OCR word boxes.
export interface EvidenceRange {
  item: number;
  start: number;
  end: number;
}

function searchableItems(items: readonly string[], loose: boolean, lineEnds?: readonly boolean[]) {
  const locations: EvidenceRange[] = [];
  let text = "";
  const append = (character: string, location: EvidenceRange) => {
    const normalized = normalize(character, loose);
    for (const letter of normalized) {
      if (letter === " " && (!text || text.endsWith(" "))) continue;
      text += letter;
      for (let i = 0; i < letter.length; i++) locations.push(location);
    }
  };
  for (const [item, value] of items.entries()) {
    if (item && (!lineEnds || lineEnds[item - 1])) append(" ", { item, start: 0, end: 0 });
    let offset = 0;
    for (const character of value) {
      const end = offset + character.length;
      append(character, { item, start: offset, end });
      offset = end;
    }
  }
  return { text, locations };
}

function normalize(text: string, loose: boolean) {
  const normalized = text.normalize("NFKD").replace(/\p{M}/gu, "");
  return loose ? normalized.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "") : normalized.replace(/\s+/gu, " ");
}

function locate(items: readonly string[], quote: string, anchor: string | undefined, loose: boolean, lineEnds?: readonly boolean[]): EvidenceRange[] | null {
  const wanted = normalize(quote, loose).trim();
  if (!wanted) return [];
  const { text, locations } = searchableItems(items, loose, lineEnds);
  const word = (character: string | undefined) => /[\p{L}\p{N}]/u.test(character ?? "");
  const find = (value: string, limit: number) => {
    const matches: number[] = [];
    let from = 0;
    while (matches.length < limit) {
      const at = text.indexOf(value, from);
      if (at < 0) break;
      from = at + 1;
      const end = at + value.length;
      const first = locations[at]!;
      const last = locations[end - 1]!;
      const before = locations[at - 1];
      const after = locations[end];
      const startsInside = word(text[at - 1]) && word(text[at]) && (!loose || before?.item === first.item && before.end === first.start);
      const endsInside = word(text[end - 1]) && word(text[end]) && (!loose || after?.item === last.item && after.start === last.end);
      if (!startsInside && !endsInside) matches.push(at);
    }
    return matches;
  };
  const matches = find(wanted, 2);
  if (!matches.length) return [];
  let at = matches[0]!;
  if (matches.length > 1) {
    const context = normalize(anchor ?? "", loose).trim();
    const offset = context.indexOf(wanted);
    if (offset < 0 || offset !== context.lastIndexOf(wanted)) return null;
    const contexts = find(context, 2);
    if (contexts.length !== 1) return null;
    at = contexts[0]! + offset;
  }
  const ranges: EvidenceRange[] = [];
  for (const range of locations.slice(at, at + wanted.length)) {
    if (range.start === range.end) continue;
    const previous = ranges.at(-1);
    if (previous?.item === range.item) previous.end = range.end;
    else ranges.push({ ...range });
  }
  return ranges;
}

export function evidenceRanges(items: readonly string[], quote: string, anchor?: string, lineEnds?: readonly boolean[]): EvidenceRange[] {
  const exact = locate(items, quote, anchor, false, lineEnds);
  if (exact === null || exact.length) return exact ?? [];
  if (/\p{N}/u.test(quote)) return [];
  return locate(items, quote, anchor, true) ?? [];
}
