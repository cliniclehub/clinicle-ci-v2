"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/calendar-calls"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function listCalendarCalls<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE}/`, READ_AUTH)
}

export async function createCalendarCall<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/`, data, WRITE_AUTH)
}

export async function updateCalendarCall<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE}/${id}`, data, WRITE_AUTH)
}

export async function deleteCalendarCall(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE}/${id}`, WRITE_AUTH)
}

export async function joinCalendarCallRoom<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/${id}/room`, {}, WRITE_AUTH)
}
