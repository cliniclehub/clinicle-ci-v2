"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import {
  ORG_DATA_PROTECTION_READ,
  ORG_DATA_PROTECTION_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/data-protection"
const READ_AUTH = { requireAuth: true, requirePermission: ORG_DATA_PROTECTION_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_DATA_PROTECTION_WRITE } as const

export async function getDataProtectionPolicy<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/policy`, READ_AUTH)
}

export async function updateDataProtectionPolicy<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/policy`, data, WRITE_AUTH)
}

export async function listDataProtectionAudit<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/audit`, READ_AUTH)
}

export async function previewDeidentify<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/preview`, data, WRITE_AUTH)
}
