import { CAPABILITY_TYPES, type BotCapabilityConfig, type CapabilityKey } from "../../../../../be/ai/shared/agent-platform";

// V2 has no governed knowledge spaces: the server refuses to create one (be/ai/server/agent-platform/knowledge-spaces.ts,
// KNOWLEDGE_SPACES_UNAVAILABLE), so a draft that asks for document knowledge (RAG) could never validate. The builder
// leaves out the Knowledge tab and the RAG controls, and never starts a draft with RAG on.

/** Capabilities the builder never offers in this version. */
export const UNAVAILABLE_CAPABILITIES: ReadonlySet<CapabilityKey> = new Set<CapabilityKey>(["rag"]);

/** The capabilities the builder shows, in the platform's order. */
export const OFFERED_CAPABILITIES = CAPABILITY_TYPES.filter(({ key }) => !UNAVAILABLE_CAPABILITIES.has(key));

/** The same configuration with document knowledge off and no knowledge space granted. */
export function withoutDocumentKnowledge(config: BotCapabilityConfig): BotCapabilityConfig {
  config.capabilities.rag = { ...config.capabilities.rag, enabled: false, knowledgeSpaceIds: [] };
  return config;
}
