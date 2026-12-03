"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/memory"
const COLLECTION_URL = `/memory/`

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export type MemoryListFilters = {
  agentId?: string
  kind?: string
  topic?: string
  q?: string
}

export async function listItems<T = any>(filters: MemoryListFilters = {}): Promise<ApiResponse<T[]>> {
  const params = new URLSearchParams()
  if (filters.agentId) params.set("agentId", filters.agentId)
  if (filters.kind) params.set("kind", filters.kind)
  if (filters.topic) params.set("topic", filters.topic)
  if (filters.q) params.set("q", filters.q)
  const query = params.toString()
  return apiCaller.get<T[]>(query ? `${COLLECTION_URL}?${query}` : COLLECTION_URL, READ_AUTH)
}

export async function listTopics<T = any>(agentId?: string): Promise<ApiResponse<T[]>> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ""
  return apiCaller.get<T[]>(`${BASE_URL}/topics${query}`, READ_AUTH)
}

export async function appendJournal<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/journal`, data, WRITE_AUTH)
}

export async function runUpkeep<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/upkeep`, data, WRITE_AUTH)
}

export async function getMemoryTree<T = any>(agentId?: string): Promise<ApiResponse<T>> {
  const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : ""
  return apiCaller.get<T>(`${BASE_URL}/tree${query}`, READ_AUTH)
}

export async function listRevisions<T = any>(entryId: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${entryId}/revisions`, READ_AUTH)
}

export async function revertRevision<T = any>(
  entryId: string,
  revisionId: number
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(
    `${BASE_URL}/${entryId}/revisions/${revisionId}/revert`,
    {},
    WRITE_AUTH
  )
}

export async function createItem<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function updateItem<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteItem(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}
