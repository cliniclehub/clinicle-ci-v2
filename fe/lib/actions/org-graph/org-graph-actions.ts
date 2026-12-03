"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/org-graph"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function getOrgGraph<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/`, READ_AUTH)
}

export async function createOrgGraphNode<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/nodes`, data, WRITE_AUTH)
}

export async function deleteOrgGraphNode(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/nodes/${id}`, WRITE_AUTH)
}

export async function createOrgGraphEdge<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/edges`, data, WRITE_AUTH)
}
