// Wire contract of the catalog search index: the words people asked with that the published catalog has no alias or
// synonym for, and whether the index's vectors are in use. A suggestion resolves nothing until an administrator
// approves it into the catalog.

export type CatalogEntryKind = "value" | "metric" | "column";

export interface AliasSuggestion {
  mappingSetId: string;
  kind: CatalogEntryKind;
  /** The value id, the metric id, or `object|column`. */
  ref: string;
  /** The person's word, normalized. */
  phrase: string;
  /** The entry it was matched to, as the catalog names it. */
  label: string;
  /** Vector similarity, or null when only keywords matched. */
  score: number | null;
  /** `read`: used in an answer, which said so. `offered`: shown to the person as a choice. */
  how: string;
  timesSeen: number;
  status: "suggested" | "approved" | "dismissed";
  decidedBy: string | null;
  firstAt: number;
  lastAt: number;
}

export interface CatalogIndexStatus {
  /** The embedding model in use, or null when none is chosen. */
  model: string | null;
  available: boolean;
  problem: string | null;
  /** For one mapping set: its approved version's entries, and how many have a vector. */
  entries: number | null;
  indexed: number | null;
  /** The vector database the vectors are kept in, or null when there is none. */
  store?: string | null;
}
