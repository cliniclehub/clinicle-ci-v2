// Ported from V1 (v1 be/ai/server/agent-platform/knowledge-spaces.ts) with one change: V2 has no V1 Knowledge Base
// retrieval (knowledge-base/retrieval.ts, rerank.ts), so `search` makes V1's access decision and writes its audit row but
// returns no passages. Spaces, their audiences and grants are V1's, so the authorizer and roster decide exactly as in V1.
// The HTTP routes refuse to create a space (KNOWLEDGE_SPACES_UNAVAILABLE) so nobody builds one that can never answer.
import { randomUUID } from "node:crypto";

import type { AccessTeam, Audience, Classification, KnowledgeSpace, KnowledgeSpaceSource } from "../../shared/agent-platform.ts";
import type { KnowledgeRanking } from "../knowledge-base/embeddings.ts";
import type { KnowledgeStore } from "../knowledge-base/store.ts";
import type { Audit } from "./audit.ts";
import type { PlatformDb } from "./db.ts";
import { audienceIncludes, higherClassification, PlatformError, type Principal } from "./principal.ts";
import { knowledgeSpaceInput } from "./schemas.ts";
import { liveAudience } from "./teams.ts";

export type LibraryDocument = ReturnType<KnowledgeStore["list"]>[number];

export const KNOWLEDGE_SPACES_UNAVAILABLE = "Knowledge spaces are not available in this version: governed document knowledge needs V1's Knowledge Base.";

interface SpaceRow {
  id: string; name: string; description: string; classification: Classification; sources_json: string; audience_json: string; archived_at: number | null;
}

export interface RetrievedPassage {
  spaceId: string;
  libraryBotId: string;
  documentId: string;
  name: string;
  passage: number;
  page?: number;
  revision?: string;
  quote: string;
}

export interface KnowledgeResult {
  passages: RetrievedPassage[];
  classification: Classification;
  spaces: string[];
  denied: string[];
}

export interface SpaceDocument {
  spaceId: string;
  libraryBotId: string;
  classification: Classification;
  document: LibraryDocument;
}

export type KnowledgeSpaces = ReturnType<typeof createKnowledgeSpaces>;

export function createKnowledgeSpaces(deps: {
  platform: PlatformDb;
  audit: Audit;
  knowledge: Pick<KnowledgeStore, "list">;
  teams: () => readonly AccessTeam[];
  /** The documents of a library this principal may read by the library's own collection rules (never an administrator bypass). */
  libraryDocuments: (libraryBotId: string, principal: Principal) => readonly LibraryDocument[];
  libraryExists: (libraryBotId: string) => boolean;
  /** A clinic role's grant of this space to this principal, beside its audience (SPEC-P34 P4 §3.2). */
  granted?: (principal: Principal, spaceId: string) => boolean;
  now?: () => number;
}) {
  const { platform, audit } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;

  function toView(row: SpaceRow): KnowledgeSpace {
    const sources = JSON.parse(row.sources_json) as KnowledgeSpaceSource[];
    let documentCount = 0;
    let passageCount = 0;
    for (const source of sources) {
      const documents = deps.knowledge.list(source.libraryBotId).filter(({ id }) => !source.documentIds.length || source.documentIds.includes(id));
      documentCount += documents.length;
      passageCount += documents.reduce((sum, { passages }) => sum + passages.length, 0);
    }
    return {
      id: row.id, name: row.name, description: row.description, classification: row.classification, sources,
      audience: JSON.parse(row.audience_json) as Audience, archived: row.archived_at !== null, documentCount, passageCount,
    };
  }

  const rowOf = (id: string) => platform.get<SpaceRow>("SELECT * FROM knowledge_spaces WHERE workspace_id = ? AND id = ?", ws, id);

  function inRange(source: KnowledgeSpaceSource, documentId: string, page: number | undefined) {
    const ranges = source.pages?.filter((range) => range.documentId === documentId) ?? [];
    if (!ranges.length) return true;
    return page !== undefined && ranges.some(({ from, to }) => page >= from && page <= to);
  }

  /** The documents of these spaces that `principal` may read: each space's grant (against `teams`), the library's own
   * collection rules, the space's chosen documents and its page ranges, with passages outside a range left empty. */
  function documentsFor(principal: Principal, spaceIds: readonly string[], teams: readonly AccessTeam[] = deps.teams()) {
    const denied: string[] = [];
    const found: SpaceDocument[] = [];
    for (const spaceId of spaceIds) {
      const row = rowOf(spaceId);
      if (!row || row.archived_at !== null || !(audienceIncludes(JSON.parse(row.audience_json) as Audience, principal, teams) || deps.granted?.(principal, spaceId) === true)) {
        denied.push(spaceId);
        continue;
      }
      for (const source of JSON.parse(row.sources_json) as KnowledgeSpaceSource[]) {
        const visible = deps.libraryDocuments(source.libraryBotId, principal)
          .filter(({ id }) => !source.documentIds.length || source.documentIds.includes(id));
        for (const document of visible) {
          const keep = document.passages.map((_, index) => inRange(source, document.id, document.pages?.[index]));
          if (!keep.some(Boolean)) continue;
          found.push({
            spaceId, libraryBotId: source.libraryBotId, classification: row.classification,
            document: { ...document, passages: document.passages.map((text, index) => keep[index] ? text : "") },
          });
        }
      }
    }
    return { found, denied };
  }

  return {
    list(includeArchived = false): KnowledgeSpace[] {
      return platform.all<SpaceRow>(`SELECT * FROM knowledge_spaces WHERE workspace_id = ?${includeArchived ? "" : " AND archived_at IS NULL"} ORDER BY name`, ws).map(toView);
    },
    get(id: string): KnowledgeSpace | null {
      const row = rowOf(id);
      return row ? toView(row) : null;
    },
    /** What the builder may show of a library: names, ids and counts, never passages. */
    libraryOutline(libraryBotId: string) {
      // V2 keeps each passage's page in `pages` (V1: `passagePages`) and no page count, so the count is the highest page.
      return deps.knowledge.list(libraryBotId).map(({ id, name, passages, pages }) => {
        const pageCount = pages?.length ? Math.max(...pages) : 0;
        return { id, name, passages: passages.length, ...(pageCount ? { pages: pageCount } : {}) };
      });
    },
    save(input: unknown, actor: Principal, id?: string): KnowledgeSpace {
      const parsed = knowledgeSpaceInput.safeParse(input);
      if (!parsed.success) throw new PlatformError(400, "Name the space, choose at least one library and say who may use it.", parsed.error.issues.slice(0, 10).map(({ path, message }) => ({ path: path.join("."), message })));
      const stored = id ? rowOf(id) : undefined;
      const audience = liveAudience(parsed.data.audience, stored ? JSON.parse(stored.audience_json) as Audience : null, deps.teams());
      for (const source of parsed.data.sources) {
        if (!deps.libraryExists(source.libraryBotId)) throw new PlatformError(400, `No agent with id ${source.libraryBotId} holds a Knowledge Base.`);
        const known = new Set(deps.knowledge.list(source.libraryBotId).map(({ id: documentId }) => documentId));
        const unknown = [...source.documentIds, ...(source.pages ?? []).map(({ documentId }) => documentId)].filter((documentId) => !known.has(documentId));
        if (unknown.length) throw new PlatformError(400, "A selected document is no longer in that Knowledge Base.");
      }
      const at = now();
      if (id) {
        const changed = platform.run("UPDATE knowledge_spaces SET name = ?, description = ?, classification = ?, sources_json = ?, audience_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND archived_at IS NULL",
          parsed.data.name, parsed.data.description, parsed.data.classification, JSON.stringify(parsed.data.sources), JSON.stringify(audience), at, ws, id);
        if (!Number(changed.changes)) throw new PlatformError(404, "No such knowledge space.");
      } else {
        id = `ks_${randomUUID().slice(0, 12)}`;
        platform.run(`INSERT INTO knowledge_spaces (id, workspace_id, name, description, classification, sources_json, audience_json, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, ws, parsed.data.name, parsed.data.description, parsed.data.classification,
        JSON.stringify(parsed.data.sources), JSON.stringify(audience), actor.email ?? actor.id, at, at);
      }
      audit.record({ actor, action: "knowledge_space.save", targetKind: "knowledge_space", targetId: id, outcome: "allowed",
        detail: { sources: parsed.data.sources.length, classification: parsed.data.classification } });
      return this.get(id)!;
    },
    archive(id: string, actor: Principal) {
      const changed = platform.run("UPDATE knowledge_spaces SET archived_at = ? WHERE workspace_id = ? AND id = ? AND archived_at IS NULL", now(), ws, id);
      if (!Number(changed.changes)) throw new PlatformError(404, "No such knowledge space.");
      audit.record({ actor, action: "knowledge_space.archive", targetKind: "knowledge_space", targetId: id, outcome: "allowed" });
    },
    documentsFor,
    /** Live: an archived space, a revoked grant or a removed document is gone from the very next call. */
    readable(id: string, principal: Principal): boolean {
      const row = rowOf(id);
      return Boolean(row && row.archived_at === null && (audienceIncludes(JSON.parse(row.audience_json) as Audience, principal, deps.teams()) || deps.granted?.(principal, id) === true));
    },
    async search(principal: Principal, spaceIds: readonly string[], query: string, options: {
      maxResults: number; botId: string; rank?: KnowledgeRanking; authorize?: () => void;
    }): Promise<KnowledgeResult> {
      const { found, denied } = documentsFor(principal, spaceIds);
      const used = new Set(found.map(({ spaceId }) => spaceId));
      const classification = found.reduce<Classification>((level, entry) => higherClassification(level, entry.classification), "internal");
      void query;
      options.authorize?.();
      // V2: no V1 retrieval to rank passages with (see the header), so nothing is returned.
      const passages: RetrievedPassage[] = [];
      const spaces = [...new Set(passages.map(({ spaceId }) => spaceId))];
      audit.record({ actor: principal, action: "knowledge.search", targetKind: "bot", targetId: options.botId, outcome: denied.length && !used.size ? "denied" : "allowed",
        detail: { spaces: [...used], denied, results: passages.length, documents: [...new Set(passages.map(({ documentId }) => documentId))] } });
      return { passages, classification: spaces.length ? classification : "internal", spaces, denied };
    },
  };
}
