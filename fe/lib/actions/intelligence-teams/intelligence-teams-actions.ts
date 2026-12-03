"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import { ORG_INTELLIGENCE_READ, ORG_INTELLIGENCE_WRITE } from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/intelligence-teams"
const COLLECTION_URL = `${BASE_URL}/`
const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const

export async function listTeams<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(COLLECTION_URL, READ_AUTH)
}

export async function createTeam<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function deleteTeam(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function updateTeam<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function listTeamMembers<T = any>(teamId: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/${teamId}/members`, READ_AUTH)
}

export async function addTeamMember<T = any>(
  teamId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${teamId}/members`, data, WRITE_AUTH)
}

export async function removeTeamMember(teamId: string, memberId: number): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${teamId}/members/${memberId}`, WRITE_AUTH)
}

export async function getTeamMap<T = any>(): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/map`, READ_AUTH)
}

export async function composeTeamMap<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/map/compose`, data, WRITE_AUTH)
}

export async function assignTeamAgent<T = any>(
  teamId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${teamId}/agents`, data, WRITE_AUTH)
}

export async function updateTeamAgent<T = any>(
  teamId: string,
  agentId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${teamId}/agents/${agentId}`, data, WRITE_AUTH)
}

export async function removeTeamAgent(teamId: string, agentId: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${teamId}/agents/${agentId}`, WRITE_AUTH)
}

export async function getTeamInstructions<T = any>(teamId: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${teamId}/instructions`, READ_AUTH)
}

export async function putTeamInstructions<T = any>(
  teamId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.put<T>(`${BASE_URL}/${teamId}/instructions`, data, WRITE_AUTH)
}
