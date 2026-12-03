"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_AGENTS_READ, ORG_AGENTS_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/agents"
const COLLECTION_URL = `/agents/`

const READ_AUTH = { requireAuth: true, requirePermission: ORG_AGENTS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_AGENTS_WRITE } as const

export async function listItems<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(COLLECTION_URL, READ_AUTH)
}

export async function getItem<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}`, READ_AUTH)
}

export async function createItem<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function updateItem<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteItem(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function getPromptPreview<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}/prompt-preview`, READ_AUTH)
}

export async function getUsage<T = any>(
  id: string,
  windowDays = 30
): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}/usage?window_days=${windowDays}`, READ_AUTH)
}

export async function listRevisions<T = any>(id: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${id}/revisions`, READ_AUTH)
}

export async function restoreRevision<T = any>(
  id: string,
  revisionId: number,
  target: "before" | "after" = "before"
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(
    `${BASE_URL}/${id}/revisions/${revisionId}/restore?target=${target}`,
    {},
    WRITE_AUTH
  )
}
