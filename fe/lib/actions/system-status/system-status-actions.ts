"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const

export async function getSystemStatus<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>("/system-status/", READ_AUTH)
}
