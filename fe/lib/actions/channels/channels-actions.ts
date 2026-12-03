"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import {
  ORG_CONVERSATIONS_READ,
  ORG_CONVERSATIONS_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE = "/channels"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_CONVERSATIONS_WRITE } as const

export async function listChannelHooks<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE}/hooks`, READ_AUTH)
}

export async function createChannelHook<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/hooks`, data, WRITE_AUTH)
}

export async function updateChannelHook<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE}/hooks/${id}`, data, WRITE_AUTH)
}

export async function deleteChannelHook(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE}/hooks/${id}`, WRITE_AUTH)
}

export async function deliverChannelHook<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE}/hooks/${id}/deliver`, data, WRITE_AUTH)
}

export async function listChannelDeliveries<T = any>(
  hookId?: string
): Promise<ApiResponse<T[]>> {
  const qs = hookId ? `?hook_id=${encodeURIComponent(hookId)}` : ""
  return apiCaller.get<T[]>(`${BASE}/deliveries${qs}`, READ_AUTH)
}
