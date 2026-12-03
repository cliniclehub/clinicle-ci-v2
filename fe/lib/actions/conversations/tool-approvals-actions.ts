"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import {
  ORG_CONVERSATIONS_READ,
  ORG_CONVERSATIONS_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/tool-approvals"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_WRITE } as const

export async function listToolApprovals<T = any>(params?: {
  conversationId?: string
  status?: "pending" | "approved" | "denied"
}): Promise<ApiResponse<T[]>> {
  const qs = new URLSearchParams()
  if (params?.conversationId) qs.set("conversation_id", params.conversationId)
  if (params?.status) qs.set("status", params.status)
  const suffix = qs.toString() ? `?${qs.toString()}` : ""
  return apiCaller.get<T[]>(`${BASE_URL}/${suffix}`, READ_AUTH)
}

export async function approveToolCall<T = any>(
  id: string,
  note?: string
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/approve`, { note: note ?? null }, WRITE_AUTH)
}

export async function denyToolCall<T = any>(
  id: string,
  note?: string
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/deny`, { note: note ?? null }, WRITE_AUTH)
}
