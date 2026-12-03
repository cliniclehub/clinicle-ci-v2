"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/org-graph/access-map"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function getAccessMap<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(BASE, READ_AUTH)
}

export async function applyAccessMap<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/apply`, data, WRITE_AUTH)
}

export async function saveAccessMapLayout<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.put<T>(`${BASE}/layout`, data, WRITE_AUTH)
}

export async function publishDepartmentAcl<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/department-acl`, data, WRITE_AUTH)
}
