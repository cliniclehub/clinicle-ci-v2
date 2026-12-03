"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_AUTOMATION_READ, ORG_AUTOMATION_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/automation/schedules"
const COLLECTION_URL = `${BASE_URL}/`
const READ_AUTH = { requireAuth: true, requirePermission: ORG_AUTOMATION_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_AUTOMATION_WRITE } as const

export async function listSchedules<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(COLLECTION_URL, READ_AUTH)
}

export async function createSchedule<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function deleteSchedule(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function updateSchedule<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function listScheduleRuns<T = any>(id: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${id}/runs`, READ_AUTH)
}

export async function runScheduleNow<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/run`, {}, WRITE_AUTH)
}
