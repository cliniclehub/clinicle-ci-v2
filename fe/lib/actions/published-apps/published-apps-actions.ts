"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/published-apps"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function listPublishedApps<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE}/`, READ_AUTH)
}

export async function createPublishedApp<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/`, data, WRITE_AUTH)
}

export async function deletePublishedApp<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/delete`, { id }, WRITE_AUTH)
}
