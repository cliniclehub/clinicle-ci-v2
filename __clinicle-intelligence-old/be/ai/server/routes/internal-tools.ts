// The agents tools' internal calls that need only the capability's bot and conversation, its body and its folders: research,
// the helper models' decide and extract, MausBot's notifications, the usage limits, publishing an app, and the Data Room and
// the agent's own Knowledge Base. Runs inside index.ts's /api/internal/ block, after the
// capability bearer is checked; each route answers its own paths and passes the rest on.
import type { AppPublisher } from "../host/app-publisher.ts";
import { createAppHostingInternalRoutes } from "./app-hosting.ts";
import { createKnowledgeBaseChatRoutes, type KnowledgeBaseChatDeps, type KnowledgeRecipient } from "./knowledge-base-chat.ts";
import { createKnowledgeSearchRoutes, type KnowledgeSearchDeps } from "./knowledge-search.ts";
import { createEngineLimitsRoutes, type EngineLimitsDeps } from "./engine-limits.ts";
import { createHelperToolRoutes, type HelperToolContext, type HelperToolDeps } from "./helper-tools.ts";
import { createMausBotNotificationRoutes, type LiveNotificationsDeps } from "./mausbot-notifications.ts";
import { PASS } from "./table.ts";
import { createXResearchInternalRoutes, type XResearchDeps } from "./x-research.ts";

export function createInternalToolRoutes(deps: { helpers: HelperToolDeps; xResearch: XResearchDeps; notifications: LiveNotificationsDeps; engineLimits: EngineLimitsDeps; appPublisher: AppPublisher; publishRefusal?: (botId: string) => string | null; knowledgeSearch: KnowledgeSearchDeps; knowledgeBase: KnowledgeBaseChatDeps }) {
  const routes = [createXResearchInternalRoutes(deps.xResearch), createHelperToolRoutes(deps.helpers), createMausBotNotificationRoutes(deps.notifications), createEngineLimitsRoutes(deps.engineLimits), createAppHostingInternalRoutes(deps.appPublisher, deps.publishRefusal), createKnowledgeSearchRoutes(deps.knowledgeSearch), createKnowledgeBaseChatRoutes(deps.knowledgeBase)];
  return async (ctx: HelperToolContext & { threadId: string; generation?: string; handedOver: () => boolean; handedFrom: () => KnowledgeRecipient[] | null; active: () => boolean; question: () => string | undefined }): Promise<typeof PASS | void> => {
    for (const route of routes) if (await route(ctx) !== PASS) return;
    return PASS;
  };
}
