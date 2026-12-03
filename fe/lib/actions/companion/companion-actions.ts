"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

const BASE_URL = "/companion"

export async function listCompanionDevices<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/devices`, READ_AUTH)
}

export async function createCompanionPairing<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/pairings`, data, WRITE_AUTH)
}

export async function regenerateCompanionPairing<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/devices/${id}/pairing`, {}, WRITE_AUTH)
}

export async function renameCompanionDevice<T = any>(id: string, label: string): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/devices/${id}`, { label }, WRITE_AUTH)
}

export async function revokeCompanionDevice<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/devices/${id}/revoke`, {}, WRITE_AUTH)
}

export async function deleteCompanionDevice(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/devices/${id}`, WRITE_AUTH)
}

export async function enqueueCompanionCommand<T = any>(
  deviceId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/devices/${deviceId}/commands`, data, WRITE_AUTH)
}

export async function listCompanionCommands<T = any>(
  deviceId: string,
  status?: string
): Promise<ApiResponse<T[]>> {
  const query = status ? `?status=${encodeURIComponent(status)}` : ""
  return apiCaller.get<T[]>(`${BASE_URL}/devices/${deviceId}/commands${query}`, READ_AUTH)
}

/** Device-facing pair (no user JWT). Used by the hosted phone/setup page. */
export async function pairCompanionDevice<T = any>(data: {
  code: string
  deviceName?: string
  platform?: string
  appVersion?: string
}): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(
    `${BASE_URL}/pair`,
    {
      code: data.code,
      deviceName: data.deviceName,
      platform: data.platform,
      appVersion: data.appVersion,
    },
    { requireAuth: false }
  )
}
