// The full-cover split of a glued role cell (docs/features/roles-and-access/SPEC-P34.md P5 §3.3, X5): the cell gives roles
// only when known names cover the whole of it, exactly one way. A cell with an unknown part, or two different covers,
// gives none, so a missing role never turns into a wrong one.
export type Split = { kind: "ok"; names: string[]; repeated: boolean } | { kind: "unsplit" } | { kind: "ambiguous" };

const fold = (text: string) => text.normalize("NFKC").toLowerCase();

/** `names`: the vocabulary's own spelling, each once, in the cell's order; `repeated`: a name covers twice. */
export function splitRoles(text: string, vocabulary: readonly string[]): Split {
  const entries = new Map<string, string>();
  for (const name of vocabulary) {
    const trimmed = name.trim();
    if (trimmed && !entries.has(fold(trimmed))) entries.set(fold(trimmed), trimmed);
  }
  const folded = fold(text.trim());
  // ways[i]: the covers of folded[i..], counted up to 2; pick[i]: the one cover's first name when there is exactly one.
  const ways = Array.from({ length: folded.length + 1 }, () => 0);
  const pick: string[] = [];
  ways[folded.length] = 1;
  for (let at = folded.length - 1; at >= 0; at -= 1) {
    for (const key of entries.keys()) {
      const next = at + key.length;
      if (ways[next]! === 0 || !folded.startsWith(key, at)) continue;
      ways[at] = Math.min(2, ways[at]! + ways[next]!);
      pick[at] = key;
    }
  }
  if (ways[0] === 0) return { kind: "unsplit" };
  if (ways[0]! > 1) return { kind: "ambiguous" };
  const names: string[] = [];
  let repeated = false;
  for (let at = 0; at < folded.length; at += pick[at]!.length) {
    const name = entries.get(pick[at]!)!;
    if (names.includes(name)) repeated = true;
    else names.push(name);
  }
  return { kind: "ok", names, repeated };
}
