// What each person holds, kept between requests (docs/features/roles-and-access/SPEC.md §B-3.4): one Resolved per
// people.id and one for unproven work, emptied whole on every people.db commit (the CLI's included), every team-roles
// change and every bot change. No per-key invalidation: a clinic's people rebuild in well under a millisecond each.
import type { Resolved } from "./resolve.ts";

export interface ResolvedCache {
  of(personId: string, build: () => Resolved): Resolved;
  /** Work no person is proven behind (S-5). */
  unproven(build: () => Resolved): Resolved;
  clear(): void;
}

export function createResolvedCache(): ResolvedCache {
  const people = new Map<string, Resolved>();
  let unproven: Resolved | null = null;
  return {
    of(personId, build) {
      let resolved = people.get(personId);
      if (!resolved) people.set(personId, resolved = build());
      return resolved;
    },
    unproven: (build) => (unproven ??= build()),
    clear() {
      people.clear();
      unproven = null;
    },
  };
}
