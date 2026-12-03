"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_WORKFLOWS_READ, ORG_WORKFLOWS_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/workflows"
const COLLECTION_URL = `/workflows/`

const READ_AUTH = { requireAuth: true, requirePermission: ORG_WORKFLOWS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_WORKFLOWS_WRITE } as const

export async function listItems<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(COLLECTION_URL, READ_AUTH)
}

export async function createItem<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function updateItem<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteItem(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function runWorkflow<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/runs`, undefined, WRITE_AUTH)
}

export async function listWorkflowRuns<T = any>(id: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${id}/runs`, READ_AUTH)
}
