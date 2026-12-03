"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

const BASE_URL = "/bot-builder"
const COLLECTION_URL = "/bot-builder/"

function withQuery(path: string, params?: Record<string, string | number | boolean | undefined | null>) {
  if (!params) return path
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&")
  return query ? `${path}?${query}` : path
}

//#region Generic artifacts (legacy JSON building blocks)
export async function listArtifacts<T = any>(kind?: string): Promise<ApiResponse<T[]>> {
  const url = kind ? `${COLLECTION_URL}?kind=${encodeURIComponent(kind)}` : COLLECTION_URL
  return apiCaller.get<T[]>(url, READ_AUTH)
}

export async function createArtifact<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function updateArtifact<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteArtifact(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}
//#endregion

//#region Overview, policy, runs, audit, teams
export async function getBuilderOverview<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/overview`, READ_AUTH)
}

export async function getBuilderPolicy<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/policy`, READ_AUTH)
}

export async function saveBuilderPolicy<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.put<T>(`${BASE_URL}/policy`, data, WRITE_AUTH)
}

export async function listBuilderRuns<T = any>(params?: { runKind?: string; status?: string; limit?: number; before?: number }): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/runs`, params), READ_AUTH)
}

export async function listBuilderAudit<T = any>(params?: { targetKind?: string; targetId?: string; action?: string; limit?: number; before?: number }): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/audit`, params), READ_AUTH)
}

export async function listBuilderTeams<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/teams`, READ_AUTH)
}
//#endregion

//#region SQL connectors and mapping sets
export async function listSqlConnectors<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/sql/connectors`, READ_AUTH)
}

export async function createSqlConnector<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/connectors`, data, WRITE_AUTH)
}

export async function updateSqlConnector<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/sql/connectors/${id}`, data, WRITE_AUTH)
}

export async function deleteSqlConnector(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/sql/connectors/${id}`, WRITE_AUTH)
}

export async function testSqlConnector<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/connectors/${id}/test`, {}, WRITE_AUTH)
}

export async function introspectSqlConnector<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/connectors/${id}/introspect`, {}, WRITE_AUTH)
}

export async function querySqlConnector<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/connectors/${id}/query`, data, WRITE_AUTH)
}

export async function listMappingSets<T = any>(params?: { connectorId?: string; status?: string; includeHistory?: boolean }): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/sql/mapping-sets`, params), READ_AUTH)
}

export async function createMappingSet<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/mapping-sets`, data, WRITE_AUTH)
}

export async function updateMappingSet<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/sql/mapping-sets/${id}`, data, WRITE_AUTH)
}

export async function approveMappingSet<T = any>(id: string, note = ""): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/mapping-sets/${id}/approve`, { note }, WRITE_AUTH)
}

export async function retireMappingSet<T = any>(id: string, note = ""): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sql/mapping-sets/${id}/retire`, { note }, WRITE_AUTH)
}

export async function listMappingApprovals<T = any>(id: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/sql/mapping-sets/${id}/approvals`, READ_AUTH)
}
//#endregion

//#region Catalog
export async function listCatalogSnapshots<T = any>(connectorId?: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/catalog/snapshots`, { connectorId }), READ_AUTH)
}

export async function createCatalogSnapshot<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/catalog/snapshots`, data, WRITE_AUTH)
}

export async function createLiveCatalogSnapshot<T = any>(connectorId: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/catalog/snapshots/live`, { connectorId }, WRITE_AUTH)
}

export async function listCatalogProposals<T = any>(params?: { status?: string; snapshotId?: string; connectorId?: string }): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/catalog/proposals`, params), READ_AUTH)
}

export async function acceptCatalogProposal<T = any>(id: string, data: Record<string, unknown> = {}): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/catalog/proposals/${id}/accept`, data, WRITE_AUTH)
}

export async function rejectCatalogProposal<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/catalog/proposals/${id}/reject`, {}, WRITE_AUTH)
}
//#endregion

//#region Meaning (semantic definitions)
export async function listMeaning<T = any>(params?: { kind?: string; status?: string; includeHistory?: boolean }): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/meaning`, params), READ_AUTH)
}

export async function createMeaning<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/meaning`, data, WRITE_AUTH)
}

export async function updateMeaning<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/meaning/${id}`, data, WRITE_AUTH)
}

export async function approveMeaning<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/meaning/${id}/approve`, {}, WRITE_AUTH)
}

export async function retireMeaning<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/meaning/${id}/retire`, {}, WRITE_AUTH)
}
//#endregion

//#region Tools registry
export async function listBuilderTools<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/tools`, READ_AUTH)
}

export async function createBuilderTool<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/tools`, data, WRITE_AUTH)
}

export async function updateBuilderTool<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/tools/${id}`, data, WRITE_AUTH)
}

export async function deleteBuilderTool(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/tools/${id}`, WRITE_AUTH)
}

export async function executeBuilderTool<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/tools/${id}/execute`, data, WRITE_AUTH)
}
//#endregion

//#region Templates
export async function listBuilderTemplates<T = any>(includeArchived = false): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(withQuery(`${BASE_URL}/templates`, { includeArchived: includeArchived || undefined }), READ_AUTH)
}

export async function createBuilderTemplate<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/templates`, data, WRITE_AUTH)
}

export async function updateBuilderTemplate<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/templates/${id}`, data, WRITE_AUTH)
}

export async function deleteBuilderTemplate(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/templates/${id}`, WRITE_AUTH)
}
//#endregion

//#region Bots (types, capability configs, publication)
export async function getBotTypes<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/bot-types`, READ_AUTH)
}

export async function listBuilderBots<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/bots`, READ_AUTH)
}

export async function getBuilderBot<T = any>(agentId: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/bots/${agentId}`, READ_AUTH)
}

export async function saveBotDraft<T = any>(agentId: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.put<T>(`${BASE_URL}/bots/${agentId}/draft`, data, WRITE_AUTH)
}

export async function discardBotDraft(agentId: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/bots/${agentId}/draft`, WRITE_AUTH)
}

export async function validateBot<T = any>(agentId: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/bots/${agentId}/validate`, {}, WRITE_AUTH)
}

export async function publishBot<T = any>(agentId: string, data: Record<string, unknown> = {}): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/bots/${agentId}/publish`, data, WRITE_AUTH)
}

export async function rollbackBot<T = any>(agentId: string, version: number): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/bots/${agentId}/rollback`, { version }, WRITE_AUTH)
}

export async function setBotState<T = any>(agentId: string, state: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/bots/${agentId}/state`, { state }, WRITE_AUTH)
}
//#endregion
