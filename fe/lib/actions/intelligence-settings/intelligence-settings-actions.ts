"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

const COLLECTION_URL = "/intelligence-settings/"
const BASE_URL = "/intelligence-settings"

export async function getIntelligenceSettings<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(COLLECTION_URL, READ_AUTH)
}

export async function updateIntelligenceSettings<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function getIntelligenceSettingsCatalog<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/catalog`, READ_AUTH)
}

export async function getIntelligenceUsageSummary<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/usage-summary`, READ_AUTH)
}

export async function exportIntelligenceSettings<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/export`, READ_AUTH)
}

export async function importIntelligenceSettings<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/import`, data, WRITE_AUTH)
}

export async function deliverUsageWebhook<T = any>(dryRun = false): Promise<ApiResponse<T>> {
  const path = dryRun
    ? `${BASE_URL}/usage-hooks/deliver?dryRun=true`
    : `${BASE_URL}/usage-hooks/deliver`
  return apiCaller.post<T>(path, {}, WRITE_AUTH)
}
