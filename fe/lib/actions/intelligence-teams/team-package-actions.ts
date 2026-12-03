"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/intelligence-teams"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function exportTeamPackage<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/export`, data, READ_AUTH)
}

export async function importTeamPackage<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/import`, data, WRITE_AUTH)
}
