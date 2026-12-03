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

export async function updateOrgGraphNode<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/nodes/${id}`, data, WRITE_AUTH)
}

export async function deleteOrgGraphEdge(id: number): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/edges/${id}`, WRITE_AUTH)
}

export async function applyOrgGraphAuth<T = any>(
  data: Record<string, unknown> = {}
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/apply-auth`, data, WRITE_AUTH)
}

export async function listOrgGraphAuthApplies<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/auth-applies`, READ_AUTH)
}

export async function previewOrgGraph<T = any>(params?: {
  personUserId?: string
  personNodeId?: string
}): Promise<ApiResponse<T>> {
  const query = new URLSearchParams()
  if (params?.personUserId) query.set("personUserId", params.personUserId)
  if (params?.personNodeId) query.set("personNodeId", params.personNodeId)
  const suffix = query.toString() ? `?${query.toString()}` : ""
  return apiCaller.get<T>(`${BASE_URL}/preview${suffix}`, READ_AUTH)
}
