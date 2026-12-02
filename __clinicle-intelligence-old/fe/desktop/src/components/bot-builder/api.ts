import type {
  AccessTeam, ActionView, AnalyticsAnswer, AnalyticsQueryRecord, AnalyticsSettings, AuditRow, BotCapabilityConfig, BotType, BuilderPolicy, BuilderPolicyView, Classification, ColumnProfile,
  ConnectionCheck, DriftImpact, EffectiveAccess, KnowledgeSpace, PlatformBotDetail, PlatformBotSummary, PlatformPerson, ProposalView, SchemaSnapshot,
  SnapshotSummary, SnapshotTaken, SqlConnector, SqlMappingSet, TaskTool, ValidationIssue, WorkflowRunView,
} from "../../../../../be/ai/shared/agent-platform";
import type { AliasSuggestion, CatalogIndexStatus } from "../../../../../be/ai/shared/catalog-search";
import type { AnswerInput, ClarificationRequest, IndexStatus, IndexSyncResult, SemanticDefinition, SemanticOverview, SemanticRoles, SemanticRun } from "../../../../../be/ai/shared/semantic";
import { api, ApiError } from "@/state/api";

export interface PlatformOverview {
  workspaceId: string;
  builderPolicy?: BuilderPolicyView;
  bots: PlatformBotSummary[];
  spaces: KnowledgeSpace[];
  connectors: SqlConnector[];
  mappingSets: SqlMappingSet[];
  tools: TaskTool[];
  teams: AccessTeam[];
  people: PlatformPerson[];
  libraries: Array<{ botId: string; name: string; documents: number }>;
}

const BASE = "/api/agent-platform";
const send = <T>(path: string, method: string, body?: unknown) =>
  api<T>(`${BASE}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const platformApi = {
  overview: () => api<PlatformOverview>(`${BASE}/overview`),
  saveBuilderPolicy: (policy: BuilderPolicy) => send<BuilderPolicyView>("/builder-policy", "PUT", policy),
  saveBuilderTemplates: (revision: number, sqlAgentTemplate: boolean) =>
    send<BuilderPolicyView>("/builder-templates", "PUT", { revision, sqlAgentTemplate }),
  bot: (id: string) => api<PlatformBotDetail>(`${BASE}/bots/${encodeURIComponent(id)}`),
  versions: (id: string) => api<{ versions: PlatformBotDetail["draft"][] }>(`${BASE}/bots/${encodeURIComponent(id)}/versions`),
  saveDraft: (id: string, config: BotCapabilityConfig, note?: string, baseVersion?: number | null) =>
    send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/draft`, "PUT", { config, ...(note ? { note } : {}), ...(baseVersion === undefined ? {} : { baseVersion }) }),
  discardDraft: (id: string) => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/draft`, "DELETE"),
  fromCurrent: (id: string) => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/from-current`, "POST", {}),
  validate: (id: string) => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/validate`, "POST", {}),
  publish: (id: string, baseVersion?: number | null) => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/publish`, "POST", baseVersion === undefined ? {} : { baseVersion }),
  rollback: (id: string, version: number) => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/rollback`, "POST", { version }),
  setState: (id: string, state: "active" | "disabled" | "archived") => send<PlatformBotDetail>(`/bots/${encodeURIComponent(id)}/state`, "POST", { state }),
  simulate: (id: string, person: string) => send<EffectiveAccess>(`/bots/${encodeURIComponent(id)}/simulate`, "POST", { person }),
  createBot: (name: string, description: string) => api<{ bot: { id: string } }>("/api/bots", { method: "POST", body: JSON.stringify({ name, description }) }),
  createSqlAgentDraft: (name: string, description: string) => api<{ bot: { id: string } }>("/api/bots", {
    method: "POST", body: JSON.stringify({ name, description, builderTemplate: "sql-agent" }),
  }),
  /** The departments and clinic roles a row filter maps (RowFilterEditor): GET /api/sidebar-sections, GET /api/access/roles. */
  sections: () => api<{ sections: string[] }>("/api/sidebar-sections"),
  clinicRoles: () => api<{ roles: Array<{ id: string; name: string; kind: "app" | "clinic" }> }>("/api/access/roles"),
  libraryOutline: (botId: string) => api<{ documents: Array<{ id: string; name: string; passages: number; pages?: number }> }>(`${BASE}/libraries/${encodeURIComponent(botId)}`),
  saveSpace: (input: unknown, id?: string) => send<KnowledgeSpace>(`/knowledge-spaces${id ? `/${id}` : ""}`, id ? "PUT" : "POST", input),
  archiveSpace: (id: string) => send(`/knowledge-spaces/${id}`, "DELETE"),
  saveConnector: (input: unknown, id?: string) => send<SqlConnector>(`/sql/connectors${id ? `/${id}` : ""}`, id ? "PUT" : "POST", input),
  testConnector: (id: string) => send<{ serverVersion: string }>(`/sql/connectors/${id}/test`, "POST", {}),
  discover: (id: string) => send<{ objects: Array<{ name: string; type: string; columns: Array<{ name: string; type: string }> }> }>(`/sql/connectors/${id}/discover`, "POST", {}),
  setConnectorDisabled: (id: string, disabled: boolean) => send<SqlConnector>(`/sql/connectors/${id}/${disabled ? "disable" : "enable"}`, "POST", {}),
  saveMappingSet: (input: unknown, id?: string) => send<SqlMappingSet>(`/sql/mapping-sets${id ? `/${id}` : ""}`, id ? "PUT" : "POST", input),
  approveMappingSet: (id: string, note: string) => send<SqlMappingSet>(`/sql/mapping-sets/${id}/approve`, "POST", { note }),
  retireMappingSet: (id: string) => send<SqlMappingSet>(`/sql/mapping-sets/${id}/retire`, "POST", {}),
  saveTool: (input: unknown, id?: string) => send<TaskTool>(`/tools${id ? `/${id}` : ""}`, id ? "PUT" : "POST", input),
  setToolDisabled: (id: string, disabled: boolean) => send<TaskTool>(`/tools/${id}/${disabled ? "disable" : "enable"}`, "POST", {}),
  saveTeam: (input: unknown, id?: string) => send<AccessTeam>(`/teams${id ? `/${id}` : ""}`, id ? "PUT" : "POST", input),
  archiveTeam: (id: string) => send(`/teams/${id}`, "DELETE"),
  checkConnection: (id: string) => send<{ checks: ConnectionCheck[] }>(`/sql/connectors/${id}/check`, "POST", {}),
  takeSnapshot: (connectorId: string) => send<SnapshotTaken>(`/sql/connectors/${connectorId}/snapshots`, "POST", {}),
  snapshots: (connectorId: string) => api<{ snapshots: SnapshotSummary[] }>(`${BASE}/sql/connectors/${connectorId}/snapshots`),
  snapshot: (id: string) => api<{ snapshot: SchemaSnapshot; impact: DriftImpact[] }>(`${BASE}/sql/snapshots/${id}`),
  profile: (snapshotId: string, object: string, options: { sampleRows: number; topValues: number; classifications?: Record<string, Classification>; rowFilter?: { column: string; source: "workspace" | "person_email" } }) =>
    send<{ profiles: ColumnProfile[] }>(`/sql/snapshots/${snapshotId}/profile`, "POST", { object, ...options }),
  profiles: (snapshotId: string, object: string) => api<{ profiles: ColumnProfile[] }>(`${BASE}/sql/snapshots/${snapshotId}/profiles/${encodeURIComponent(object)}`),
  propose: (snapshotId: string, object: string) => send<ProposalView>(`/sql/snapshots/${snapshotId}/propose`, "POST", { object }),
  proposals: () => api<{ proposals: ProposalView[] }>(`${BASE}/sql/proposals`),
  acceptProposal: (id: string, input: unknown) => send<SqlMappingSet>(`/sql/proposals/${id}/accept`, "POST", input),
  rejectProposal: (id: string) => send(`/sql/proposals/${id}/reject`, "POST", {}),
  analyticsSettings: () => api<AnalyticsSettings>(`${BASE}/analytics/settings`),
  saveAnalyticsSettings: (settings: AnalyticsSettings) => send<AnalyticsSettings>("/analytics/settings", "PUT", settings),
  analyticsHistory: () => api<{ queries: AnalyticsQueryRecord[] }>(`${BASE}/analytics/history`),
  aliasSuggestions: () => api<{ suggestions: AliasSuggestion[]; index: CatalogIndexStatus }>(`${BASE}/analytics/alias-suggestions`),
  decideAliasSuggestion: (suggestion: Pick<AliasSuggestion, "mappingSetId" | "kind" | "ref" | "phrase">, approve: boolean) =>
    send<{ status: AliasSuggestion["status"]; draftVersion?: number }>(`/analytics/alias-suggestions/${approve ? "approve" : "dismiss"}`, "POST",
      { mappingSetId: suggestion.mappingSetId, kind: suggestion.kind, ref: suggestion.ref, phrase: suggestion.phrase }),
  catalogIndex: (mappingSetId: string) => api<CatalogIndexStatus>(`${BASE}/sql/mapping-sets/${encodeURIComponent(mappingSetId)}/index`),
  buildCatalogIndex: (mappingSetId: string) => send<{ entries: number; embedded: number; model: string }>(`/sql/mapping-sets/${encodeURIComponent(mappingSetId)}/index`, "POST", {}),
  ask: (botId: string, question: string, conversationId: string, signal?: AbortSignal) =>
    api<AnalyticsAnswer>(`${BASE}/analytics/ask`, { method: "POST", body: JSON.stringify({ botId, question, conversationId }), signal }),
  // The governed semantic layer (Bot Builder → Meaning): questions, answers, approvals and the glossary.
  semanticOverview: () => api<SemanticOverview>(`${BASE}/semantic/overview`),
  saveSemanticRoles: (roles: SemanticRoles) => send<SemanticRoles>("/semantic/roles", "PUT", roles),
  startOnboarding: (input: { connectorId: string; objects: string[]; audience?: SemanticRoles["stewards"]; mappingSetId?: string }) => send<{ run: SemanticRun }>("/semantic/onboarding", "POST", input),
  retryOnboarding: (id: string) => send<{ run: SemanticRun }>(`/semantic/onboarding/${encodeURIComponent(id)}/retry`, "POST", {}),
  answerClarification: (id: string, input: AnswerInput) => send<{ clarification: ClarificationRequest }>(`/semantic/clarifications/${encodeURIComponent(id)}/answer`, "POST", input),
  decideClarification: (id: string, approve: boolean) => send<{ clarification: ClarificationRequest }>(`/semantic/clarifications/${encodeURIComponent(id)}/${approve ? "approve" : "reject"}`, "POST", {}),
  resolveClarificationConflict: (id: string, answerId: string) => send<{ clarification: ClarificationRequest }>(`/semantic/clarifications/${encodeURIComponent(id)}/resolve-conflict`, "POST", { answerId }),
  decideDefinition: (id: string, version: number, approve: boolean) => send<{ definition: SemanticDefinition }>(`/semantic/definitions/${encodeURIComponent(id)}/${approve ? "approve" : "reject"}`, "POST", { version }),
  revalidateDefinition: (id: string) => send<{ definition: SemanticDefinition }>(`/semantic/definitions/${encodeURIComponent(id)}/revalidate`, "POST", {}),
  deprecateDefinition: (id: string) => send<{ definition: SemanticDefinition }>(`/semantic/definitions/${encodeURIComponent(id)}/deprecate`, "POST", {}),
  /** The vector index of the glossary: run its queue, retry what failed, check it against the vector database, or rebuild it. */
  semanticIndexAction: (action: "sync" | "retry" | "repair" | "reindex") => send<{ result: IndexSyncResult; status: IndexStatus }>(`/semantic/index/${action}`, "POST", {}),
  resumeAsk: (runId: string) => send<AnalyticsAnswer>(`/semantic/runs/${encodeURIComponent(runId)}/resume`, "POST", {}),
  runs: () => api<{ runs: WorkflowRunView[] }>(`${BASE}/runs`),
  run: (id: string) => api<{ run: WorkflowRunView; checkpoints: Array<{ seq: number; step_id: string | null; state: string; detail: string; at: number }> }>(`${BASE}/runs/${id}`),
  cancelRun: (id: string) => send(`/runs/${id}/cancel`, "POST", {}),
  actions: () => api<{ actions: ActionView[] }>(`${BASE}/actions`),
  decide: (id: string, approve: boolean) => send<{ action: ActionView }>(`/actions/${id}/${approve ? "approve" : "reject"}`, "POST", {}),
  audit: (limit = 200) => api<{ events: AuditRow[] }>(`${BASE}/audit?limit=${limit}`),
};

export type { BotType };

/** The server's own words for a refusal, with the validation issues it sent, if any. */
export function problemOf(error: unknown): { message: string; issues: ValidationIssue[] } {
  if (error instanceof ApiError) {
    const issues = Array.isArray(error.body?.issues) ? error.body.issues as ValidationIssue[] : [];
    return { message: error.message, issues: issues.map((issue) => ({ level: issue.level ?? "error", path: issue.path ?? "", message: issue.message ?? "" })) };
  }
  return { message: error instanceof Error ? error.message : String(error), issues: [] };
}
