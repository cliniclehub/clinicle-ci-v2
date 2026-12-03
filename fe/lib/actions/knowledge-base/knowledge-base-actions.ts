"use server"

import { ApiResponse } from "@/lib/types/api-response-schema"
import type {
  KnowledgeBase,
  KnowledgeBaseCreate,
  KnowledgeBaseUpdate,
  KnowledgeDocument,
  KnowledgeDocumentCreate,
  KnowledgeSearchResponse,
} from "@/lib/types/knowledge-base-schema"
import {
  ORG_KNOWLEDGE_BASE_READ,
  ORG_KNOWLEDGE_BASE_WRITE,
} from "@/lib/types/permission-schema"
import { apiCaller } from "@/lib/utils/api-caller-helper"

/** Resource paths under `/knowledge-base/{id}`. */
const BASE_URL = "/knowledge-base"
/**
 * Collection list/create must use a trailing slash. The API uses `redirect_slashes=False`, so
 * `/knowledge-base` and `/knowledge-base/` are different routes.
 */
const COLLECTION_URL = `${BASE_URL}/`

const KB_READ_AUTH = {
  requireAuth: true,
  requirePermission: ORG_KNOWLEDGE_BASE_READ,
} as const

const KB_WRITE_AUTH = {
  requireAuth: true,
  requirePermission: ORG_KNOWLEDGE_BASE_WRITE,
} as const

export async function listKnowledgeBases(): Promise<ApiResponse<KnowledgeBase[]>> {
  return apiCaller.get<KnowledgeBase[]>(COLLECTION_URL, KB_READ_AUTH)
}

export async function createKnowledgeBase(
  data: KnowledgeBaseCreate
): Promise<ApiResponse<KnowledgeBase>> {
  return apiCaller.post<KnowledgeBase>(COLLECTION_URL, data, KB_WRITE_AUTH)
}

export async function getKnowledgeBase(
  knowledgeBaseId: string
): Promise<ApiResponse<KnowledgeBase>> {
  return apiCaller.get<KnowledgeBase>(`${BASE_URL}/${knowledgeBaseId}`, KB_READ_AUTH)
}

export async function updateKnowledgeBase(
  knowledgeBaseId: string,
  data: KnowledgeBaseUpdate
): Promise<ApiResponse<KnowledgeBase>> {
  return apiCaller.patch<KnowledgeBase>(
    `${BASE_URL}/${knowledgeBaseId}`,
    data,
    KB_WRITE_AUTH
  )
}

export async function deleteKnowledgeBase(
  knowledgeBaseId: string
): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(`${BASE_URL}/${knowledgeBaseId}`, KB_WRITE_AUTH)
}

export async function listKnowledgeDocuments(
  knowledgeBaseId: string
): Promise<ApiResponse<KnowledgeDocument[]>> {
  return apiCaller.get<KnowledgeDocument[]>(
    `${BASE_URL}/${knowledgeBaseId}/documents`,
    KB_READ_AUTH
  )
}

export async function createKnowledgeDocument(
  knowledgeBaseId: string,
  data: KnowledgeDocumentCreate
): Promise<ApiResponse<KnowledgeDocument>> {
  return apiCaller.post<KnowledgeDocument>(
    `${BASE_URL}/${knowledgeBaseId}/documents`,
    data,
    KB_WRITE_AUTH
  )
}

export async function getKnowledgeDocument(
  knowledgeBaseId: string,
  documentId: string
): Promise<ApiResponse<KnowledgeDocument>> {
  return apiCaller.get<KnowledgeDocument>(
    `${BASE_URL}/${knowledgeBaseId}/documents/${documentId}`,
    KB_READ_AUTH
  )
}

export async function deleteKnowledgeDocument(
  knowledgeBaseId: string,
  documentId: string
): Promise<ApiResponse<null>> {
  return apiCaller.delete<null>(
    `${BASE_URL}/${knowledgeBaseId}/documents/${documentId}`,
    KB_WRITE_AUTH
  )
}

export async function searchKnowledgeBase(
  knowledgeBaseId: string,
  query: string,
  limit: number = 20,
  mode: string = "lexical"
): Promise<ApiResponse<KnowledgeSearchResponse>> {
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
    mode,
  })
  return apiCaller.get<KnowledgeSearchResponse>(
    `${BASE_URL}/${knowledgeBaseId}/search?${params.toString()}`,
    KB_READ_AUTH
  )
}

export async function reindexKnowledgeDocument(
  knowledgeBaseId: string,
  documentId: string
): Promise<ApiResponse<KnowledgeDocument>> {
  return apiCaller.post<KnowledgeDocument>(
    `${BASE_URL}/${knowledgeBaseId}/documents/${documentId}/reindex`,
    {},
    KB_WRITE_AUTH
  )
}

export async function syncDataRoom(
  knowledgeBaseId: string,
  data: Record<string, unknown>
): Promise<ApiResponse<any>> {
  return apiCaller.post<any>(
    `${BASE_URL}/${knowledgeBaseId}/data-room/sync`,
    data,
    KB_WRITE_AUTH
  )
}

export async function askKnowledgeBase(
  knowledgeBaseId: string,
  question: string,
  limit: number = 5
): Promise<ApiResponse<any>> {
  return apiCaller.post<any>(
    `${BASE_URL}/${knowledgeBaseId}/ask`,
    { question, limit },
    KB_READ_AUTH
  )
}
