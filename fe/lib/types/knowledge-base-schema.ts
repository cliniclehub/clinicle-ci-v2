import { z } from "zod"

export const KNOWLEDGE_CONTENT_TYPES = [
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/extracted",
] as const

export const MAX_KNOWLEDGE_DOCUMENT_BYTES = 256 * 1024

export const KnowledgeBaseCreateSchema = z.object({
  name: z.string().trim().min(1).max(255),
  description: z.string().max(4000).optional().nullable(),
})

export const KnowledgeBaseUpdateSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  description: z.string().max(4000).optional().nullable(),
})

export const KnowledgeBaseSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable().optional(),
  documentCount: z.number().int().nonnegative().default(0),
  createdBy: z.string().uuid().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const KnowledgeDocumentCreateSchema = z.object({
  title: z.string().trim().min(1).max(255),
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(KNOWLEDGE_CONTENT_TYPES),
  contentText: z
    .string()
    .min(1)
    .refine(
      (value) => new TextEncoder().encode(value).length <= MAX_KNOWLEDGE_DOCUMENT_BYTES,
      `Document exceeds ${MAX_KNOWLEDGE_DOCUMENT_BYTES} bytes`
    ),
})

export const KnowledgeDocumentSchema = z.object({
  id: z.string().uuid(),
  knowledgeBaseId: z.string().uuid(),
  organizationId: z.string().uuid(),
  title: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  contentText: z.string().nullable().optional(),
  createdBy: z.string().uuid().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const KnowledgeSearchHitSchema = z.object({
  documentId: z.string().uuid(),
  documentTitle: z.string(),
  chunkIndex: z.number().int().nonnegative(),
  content: z.string(),
  score: z.number().int(),
})

export const KnowledgeSearchResponseSchema = z.object({
  query: z.string(),
  hits: z.array(KnowledgeSearchHitSchema),
})

export type KnowledgeBaseCreate = z.infer<typeof KnowledgeBaseCreateSchema>
export type KnowledgeBaseUpdate = z.infer<typeof KnowledgeBaseUpdateSchema>
export type KnowledgeBase = z.infer<typeof KnowledgeBaseSchema>
export type KnowledgeDocumentCreate = z.infer<typeof KnowledgeDocumentCreateSchema>
export type KnowledgeDocument = z.infer<typeof KnowledgeDocumentSchema>
export type KnowledgeSearchHit = z.infer<typeof KnowledgeSearchHitSchema>
export type KnowledgeSearchResponse = z.infer<typeof KnowledgeSearchResponseSchema>
