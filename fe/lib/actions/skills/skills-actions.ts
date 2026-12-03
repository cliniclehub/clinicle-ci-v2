"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import {
  ORG_AGENTS_READ,
  ORG_AGENTS_WRITE,
  ORG_INTELLIGENCE_READ,
  ORG_INTELLIGENCE_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

const BASE_URL = "/skills"
const COLLECTION_URL = `/skills/`

const READ_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_READ } as const
const WRITE_AUTH = { requireAuth: true, requirePermission: ORG_INTELLIGENCE_WRITE } as const
const AGENT_READ = { requireAuth: true, requirePermission: ORG_AGENTS_READ } as const
const AGENT_WRITE = { requireAuth: true, requirePermission: ORG_AGENTS_WRITE } as const

export async function listSkills<T = any>(status?: string): Promise<ApiResponse<T[]>> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : ""
  return apiCaller.get<T[]>(`${COLLECTION_URL}${qs}`, READ_AUTH)
}

export async function getSkill<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}`, READ_AUTH)
}

export async function createSkill<T = any>(data: Record<string, unknown>): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(COLLECTION_URL, data, WRITE_AUTH)
}

export async function importSkillMarkdown<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/import`, data, WRITE_AUTH)
}

export async function importSkillUrl<T = any>(
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/import-url`, data, WRITE_AUTH)
}

export async function listBuiltinSkills<T = any>(): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/builtins`, READ_AUTH)
}

export async function importBuiltinSkill<T = any>(slug: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/builtins/import`, { slug }, WRITE_AUTH)
}

export async function getSkillReviewFlags<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.get<T>(`${BASE_URL}/${id}/review`, READ_AUTH)
}

export async function updateSkill<T = any>(
  id: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.patch<T>(`${BASE_URL}/${id}`, data, WRITE_AUTH)
}

export async function deleteSkill(id: string): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${id}`, WRITE_AUTH)
}

export async function submitSkill<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/submit`, {}, WRITE_AUTH)
}

export async function approveSkill<T = any>(
  id: string,
  note?: string
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/approve`, { note }, AGENT_WRITE)
}

export async function rejectSkill<T = any>(
  id: string,
  note?: string
): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/reject`, { note }, AGENT_WRITE)
}

export async function archiveSkill<T = any>(id: string): Promise<ApiResponse<T>> {
  return apiCaller.post<T>(`${BASE_URL}/${id}/archive`, {}, AGENT_WRITE)
}

export async function listAgentSkills<T = any>(agentId: string): Promise<ApiResponse<T[]>> {
  return apiCaller.get<T[]>(`${BASE_URL}/agent/${agentId}`, AGENT_READ)
}

export async function assignAgentSkill<T = any>(
  agentId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return apiCaller.put<T>(`${BASE_URL}/agent/${agentId}`, data, AGENT_WRITE)
}

export async function unassignAgentSkill(
  agentId: string,
  skillId: string
): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/agent/${agentId}/${skillId}`, AGENT_WRITE)
}
