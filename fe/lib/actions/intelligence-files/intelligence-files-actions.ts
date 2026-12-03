"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/intelligence-files"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function browseFiles<T = any>(path = "/"): Promise<ApiResponse<T>> {
  const q = new URLSearchParams({ path })
  return apiCaller.get<T>(`${BASE}/?${q.toString()}`, READ_AUTH)
}

export async function createFileEntry<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/`, data, WRITE_AUTH)
}

export async function deleteFileEntry(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE}/${id}`, WRITE_AUTH)
}
