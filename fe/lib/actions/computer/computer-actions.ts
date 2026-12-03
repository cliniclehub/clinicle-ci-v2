"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

const BASE_URL = "/computer/sessions"

export async function listSessions<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(BASE_URL, READ_AUTH)
}

export async function createSession<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(BASE_URL, data, WRITE_AUTH)
}

export async function updateSession<T = any>(id: string, data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteSession(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function startSession<T = any>(
  id: string,
  data: Record<string, unknown> = {}
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/start`, data, WRITE_AUTH)
}

export async function stopSession<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/stop`, {}, WRITE_AUTH)
}

export async function getSessionStatus<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}/status`, READ_AUTH)
}

export async function runSessionAction<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/actions`, data, WRITE_AUTH)
}

export async function listSessionArtifacts<T = any>(id: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${id}/artifacts`, READ_AUTH)
}

/** Browser download URL (Next.js proxy with auth cookie → backend content). */
export function sessionArtifactDownloadUrl(sessionId: string, artifactId: string): string {
  return `/api/computer/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/content`
}
