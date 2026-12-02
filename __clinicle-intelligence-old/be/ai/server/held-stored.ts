// Search data stored before a value was held (DECISIONS 107): the vectors and vector texts the Knowledge Base and the
// agent platform keep, made from a text that holds a value saved since. Each store's `purge` reads its stored rows,
// finds here which hold a value (exactly as the scrubbers mask it), and deletes only those rows of derived search
// data; the normal indexing then builds them again with the value hidden. Original documents and records are never
// touched.
//
// Security invariants:
// - Nothing held (no form listed), nothing runs: no store is read, no request is sent.
// - One-time codes are not looked for: a short string of digits would delete ordinary data.
// - A store runs again only when a value is held that it has not purged since that value was last held, and again
//   after a restart (this is memory only, so nothing made from a held value is written down): letting a value go
//   runs nothing. One that fails (its database is down) is tried again on the next tick, and search keeps working by
//   words meanwhile.
import { heldLastingForms } from "../shared/redact.ts";

/** Whether a text, or any string of a JSON value (its keys aside), holds one of `forms`. */
export const holdsAny = (forms: readonly string[]) => {
  const holds = (value: unknown): boolean => typeof value === "string" ? forms.some((form) => value.includes(form))
    : Boolean(value) && typeof value === "object" && Object.values(value as object).some(holds);
  return holds;
};

export type HeldPurge = (holds: (value: unknown) => boolean) => Promise<unknown>;

/** A tick that runs each store's purge once for each value newly held. */
export function heldStoredPurge(stores: Record<string, HeldPurge>): () => Promise<void> {
  /** Per store, the values held now that it has purged since they were held. */
  const done = new Map<string, Set<string>>();
  let running = false;
  return async () => {
    const forms = heldLastingForms()?.filter(Boolean);
    if (running) return;
    if (!forms?.length) { done.clear(); return; }
    const held = new Set(forms);
    running = true;
    try {
      for (const [name, purge] of Object.entries(stores)) {
        const purged = done.get(name) ?? new Set<string>();
        // A value let go is purged again once it is held again.
        for (const form of purged) if (!held.has(form)) purged.delete(form);
        done.set(name, purged);
        if ([...held].every((form) => purged.has(form))) continue;
        try {
          await purge(holdsAny(forms));
          for (const form of held) purged.add(form);
        } catch {
          // Tried again next tick. The error is not kept: it may quote a stored text.
        }
      }
    } finally {
      running = false;
    }
  };
}
