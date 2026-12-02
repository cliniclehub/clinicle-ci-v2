/** Shared sources an agent may be granted besides its own Knowledge Base. */
export const KNOWLEDGE_SOURCES = ["drive"] as const;
export type KnowledgeSourceId = (typeof KNOWLEDGE_SOURCES)[number];

/** Fails closed: only a real list holding the id grants it; absent, [] or a hand-edited value reads as none. */
export const hasKnowledgeSource = (bot: { knowledgeSources?: unknown } | null | undefined, id: KnowledgeSourceId): boolean =>
  Array.isArray(bot?.knowledgeSources) && bot.knowledgeSources.includes(id);

/** null → undefined (back to none); otherwise a deduped list of known ids, or null when the value is invalid. */
export function parseKnowledgeSources(value: unknown): KnowledgeSourceId[] | undefined | null {
  if (value === null) return undefined;
  if (!Array.isArray(value) || value.some((id) => !(KNOWLEDGE_SOURCES as readonly unknown[]).includes(id))) return null;
  return [...new Set(value as KnowledgeSourceId[])];
}
