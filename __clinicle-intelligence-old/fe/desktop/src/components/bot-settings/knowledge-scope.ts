// What Ask searches, kept for the next questions in this browser tab: it survives a reload but not a new tab, another
// device or a later session. "All source files" forgets it.
import type { KnowledgeScope } from "../../../../../be/ai/shared/knowledge-base";

const key = (botId: string) => `omb.knowledge.scope.${botId}`;

export function savedScope(botId: string): KnowledgeScope | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(key(botId)) ?? "null") as unknown;
    if (!raw || typeof raw !== "object") return null;
    const { mode, documentIds } = raw as { mode?: unknown; documentIds?: unknown };
    if ((mode !== "only" && mode !== "except") || !Array.isArray(documentIds)) return null;
    const ids = documentIds.filter((id): id is string => typeof id === "string" && /^[a-f\d]{64}$/u.test(id)).slice(0, 32);
    return { mode, documentIds: ids };
  } catch {
    return null;
  }
}

export function saveScope(botId: string, scope: KnowledgeScope | null): void {
  try {
    if (scope) sessionStorage.setItem(key(botId), JSON.stringify(scope));
    else sessionStorage.removeItem(key(botId));
  } catch {
    // Storage can be off (a private window): the choice then lasts as long as the page.
  }
}
