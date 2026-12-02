// Where a streamed reply may be cut without showing part of a secret (openai-chat.ts).
import { heldPlaces, maskHeld, placesOf, shapePlaces } from "../redact.ts";

/** How much of the end of `text` could be the start of `form`, the rest of which is still to come. */
export function startedAtEnd(text: string, form: string): number {
  const first = form.charAt(0);
  for (let at = first ? text.indexOf(first, Math.max(0, text.length - form.length + 1)) : -1; at !== -1; at = text.indexOf(first, at + 1)) {
    if (form.startsWith(text.slice(at))) return text.length - at;
  }
  return 0;
}

/** `at`, or earlier where a held value, a configured credential or a key shape's whole match lies across it: the part
 * on either side would be shown unmasked. */
export function wholeCut(text: string, at: number, secrets: readonly string[]): number {
  if (at >= text.length) return at;
  const values = [...heldPlaces(text), ...placesOf(text, secrets)];
  // Shapes as given, and as those masks leave them (scrubHeldBeforeShapes).
  const shapes = [text, maskHeld(text, [], values, (length) => "\u2022".repeat(length))].flatMap((seen) => shapePlaces(seen, true));
  // Latest start first, so one pass also moves it past a place that begins before one it was just moved to.
  return [...values, ...shapes].sort((a, b) => b[0] - a[0])
    .reduce((cut, [from, to]) => (from < cut && to > cut ? from : cut), at);
}
