"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INSIGHTS_READ, ORG_INSIGHTS_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/insights"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INSIGHTS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INSIGHTS_WRITE } as const

export async function getAnalyticsSummary<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/analytics`, READ_AUTH)
}

export async function listAlerts<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/alerts`, READ_AUTH)
}

export async function createAlert<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/alerts`, data, WRITE_AUTH)
}

export async function deleteAlert(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/alerts/${id}`, WRITE_AUTH)
}

export async function updateAlert<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/alerts/${id}`, data, WRITE_AUTH)
}

export async function evaluateAlerts<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/alerts/evaluate`, {}, WRITE_AUTH)
}

export async function listAlertFirings<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/alert-firings`, READ_AUTH)
}

export async function listTraces<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/traces`, READ_AUTH)
}

export async function getUsageGrouped<T = any>(
  groupBy: string = "event_type"
): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(
    `${BASE_URL}/usage/grouped?groupBy=${encodeURIComponent(groupBy)}`,
    READ_AUTH
  )
}
