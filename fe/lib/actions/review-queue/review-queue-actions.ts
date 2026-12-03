"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/review-queue"
const COLLECTION_URL = `/review-queue/`

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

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

export async function getReviewInbox<T = any>(
  status: string = "pending"
): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(
    `${BASE_URL}/inbox?status=${encodeURIComponent(status)}`,
    READ_AUTH
  )
}

export async function syncReviewApprovals<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/sync-approvals`, {}, WRITE_AUTH)
}
