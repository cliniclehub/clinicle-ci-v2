"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/orchestrator"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const

export async function getMyOrchestrator<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE}/me`, READ_AUTH)
}

export async function getOrchestratorRoster<T = any>(
  person?: string
): Promise<ApiResponse<T>> {
  const q = person ? `?person=${encodeURIComponent(person)}` : ""
  return apiCaller.get<T>(`${BASE}/roster${q}`, READ_AUTH)
}
