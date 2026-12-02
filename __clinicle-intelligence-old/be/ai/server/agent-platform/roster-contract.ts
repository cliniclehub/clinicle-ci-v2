import type { LibraryDocument as KnowledgeStoreDocument } from "./knowledge-spaces.ts";
import type { Principal } from "./principal.ts";

export interface ResolvedSpecialist {
  botId: string;
  name: string;
  description: string;
  /** Only what this person may search on this bot: granted knowledge spaces, collection audiences and page ranges. */
  documents: KnowledgeStoreDocument[];
}

export interface ResolvedRoster {
  orchestrator: { botId: string; name: string } | null;
  specialists: ResolvedSpecialist[];
}

/** Computed from live grants on every call; callers resolve again to check that nothing changed mid-answer. */
export interface RosterResolver {
  resolve(principal: Principal): ResolvedRoster;
}
