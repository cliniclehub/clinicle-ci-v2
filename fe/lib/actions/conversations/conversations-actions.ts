"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import {
  ORG_CONVERSATIONS_READ,
  ORG_CONVERSATIONS_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/conversations"
const COLLECTION_URL = `${BASE_URL}/`
const READ_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_WRITE } as const

export async function listConversations<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(COLLECTION_URL, READ_AUTH)
}

export async function createConversation<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function updateConversation<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function getConversation<T = any>(
  id: string,
  options?: { afterId?: number; pinnedOnly?: boolean }
): Promise<ApiResponse<T>> {
  const params = new URLSearchParams()
  if (options?.afterId != null) params.set("after_id", String(options.afterId))
  if (options?.pinnedOnly) params.set("pinned_only", "true")
  const qs = params.toString() ? `?${params.toString()}` : ""
  return apiCaller.get<T>(`${BASE_URL}/${id}${qs}`, READ_AUTH)
}

export async function searchConversationMessages<T = any>(
  id: string,
  query: string,
  limit = 50
): Promise<ApiResponse<T>> {
  const qs = `?q=${encodeURIComponent(query)}&limit=${limit}`
  return apiCaller.get<T>(`${BASE_URL}/${id}/search${qs}`, READ_AUTH)
}

export async function pinConversationMessage<T = any>(
  conversationId: string,
  messageId: number,
  pinned: boolean
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(
    `${BASE_URL}/${conversationId}/messages/${messageId}/pin`,
    { pinned },
    WRITE_AUTH
  )
}

export async function postConversationMessage<T = any>(
  id: string,
  content: string,
  extras?: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/messages`, { content, ...extras }, WRITE_AUTH)
}

export async function deleteConversation(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}
