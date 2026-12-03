"use client"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { FormFooter } from "@/components/ui/form-footer"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  askKnowledgeBase,
  createKnowledgeBase,
  createKnowledgeDocument,
  deleteKnowledgeBase,
  deleteKnowledgeDocument,
  getKnowledgeDocument,
  listKnowledgeBases,
  listKnowledgeDocuments,
  searchKnowledgeBase,
} from "@/lib/actions/knowledge-base/knowledge-base-actions"
import { useRoles } from "@/lib/contexts/role-context"
import type {
  KnowledgeBase,
  KnowledgeDocument,
  KnowledgeSearchHit,
} from "@/lib/types/knowledge-base-schema"
import {
  KNOWLEDGE_CONTENT_TYPES,
  MAX_KNOWLEDGE_DOCUMENT_BYTES,
} from "@/lib/types/knowledge-base-schema"
import {
  ORG_KNOWLEDGE_BASE_WRITE,
  hasPermission,
} from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { FileText, Loader2, Plus, Search, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("KnowledgeBasePage")

type ContentType = (typeof KNOWLEDGE_CONTENT_TYPES)[number]

function contentTypeLabel(value: string): string {
  switch (value) {
    case "text/markdown":
      return "Markdown"
    case "text/csv":
      return "CSV"
    default:
      return "Plain text"
  }
}

function defaultFilename(contentType: ContentType): string {
  if (contentType === "text/markdown") return "document.md"
  if (contentType === "text/csv") return "document.csv"
  return "document.txt"
}

export function KnowledgeBasePage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_KNOWLEDGE_BASE_WRITE)

  const [loading, setLoading] = useState(true)
  const [bases, setBases] = useState<KnowledgeBase[]>([])
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null)
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([])
  const [documentsLoading, setDocumentsLoading] = useState(false)

  const [createBaseOpen, setCreateBaseOpen] = useState(false)
  const [baseName, setBaseName] = useState("")
  const [baseDescription, setBaseDescription] = useState("")
  const [savingBase, setSavingBase] = useState(false)

  const [createDocOpen, setCreateDocOpen] = useState(false)
  const [docTitle, setDocTitle] = useState("")
  const [docFilename, setDocFilename] = useState("document.txt")
  const [docContentType, setDocContentType] = useState<ContentType>("text/plain")
  const [docContent, setDocContent] = useState("")
  const [savingDoc, setSavingDoc] = useState(false)

  const [deleteBaseId, setDeleteBaseId] = useState<string | null>(null)
  const [deleteDocId, setDeleteDocId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [viewDoc, setViewDoc] = useState<KnowledgeDocument | null>(null)
  const [viewLoading, setViewLoading] = useState(false)

  const [searchQuery, setSearchQuery] = useState("")
  const [searchHits, setSearchHits] = useState<KnowledgeSearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [asking, setAsking] = useState(false)
  const [askAnswer, setAskAnswer] = useState<string | null>(null)

  const selectedBase = useMemo(
    () => bases.find((base) => base.id === selectedBaseId) ?? null,
    [bases, selectedBaseId]
  )

  const loadBases = useCallback(async () => {
    const methodLogger = logger.forMethod("loadBases")
    setLoading(true)
    try {
      const response = await listKnowledgeBases()
      if (handleApiErrorResponse(response, "Failed to load knowledge bases")) return
      if (response.status === "success") {
        const rows = response.data || []
        setBases(rows)
        setSelectedBaseId((current) => {
          if (current && rows.some((row) => row.id === current)) return current
          return rows[0]?.id ?? null
        })
      }
    } catch (error) {
      methodLogger.error("Failed to load knowledge bases", error as Error)
      toast.error("Failed to load knowledge bases")
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDocuments = useCallback(async (knowledgeBaseId: string) => {
    const methodLogger = logger.forMethod("loadDocuments")
    setDocumentsLoading(true)
    try {
      const response = await listKnowledgeDocuments(knowledgeBaseId)
      if (handleApiErrorResponse(response, "Failed to load documents")) return
      if (response.status === "success") {
        setDocuments(response.data || [])
      }
    } catch (error) {
      methodLogger.error("Failed to load documents", error as Error)
      toast.error("Failed to load documents")
    } finally {
      setDocumentsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadBases()
  }, [loadBases])

  useEffect(() => {
    setDocuments([])
    setSearchHits([])
    setSearchQuery("")
    setAskAnswer(null)
    if (selectedBaseId) {
      void loadDocuments(selectedBaseId)
    }
  }, [selectedBaseId, loadDocuments])

  const resetBaseForm = () => {
    setBaseName("")
    setBaseDescription("")
  }

  const resetDocForm = () => {
    setDocTitle("")
    setDocContentType("text/plain")
    setDocFilename("document.txt")
    setDocContent("")
  }

  const handleCreateBase = async () => {
    const methodLogger = logger.forMethod("handleCreateBase")
    const name = baseName.trim()
    if (!name) {
      toast.error("Name is required")
      return
    }
    setSavingBase(true)
    try {
      const response = await createKnowledgeBase({
        name,
        description: baseDescription.trim() || null,
      })
      if (handleApiErrorResponse(response, "Failed to create knowledge base")) return
      toast.success("Knowledge base created")
      setCreateBaseOpen(false)
      resetBaseForm()
      await loadBases()
      if (response.data?.id) {
        setSelectedBaseId(response.data.id)
      }
    } catch (error) {
      methodLogger.error("Failed to create knowledge base", error as Error)
      toast.error("Failed to create knowledge base")
    } finally {
      setSavingBase(false)
    }
  }

  const handleCreateDocument = async () => {
    const methodLogger = logger.forMethod("handleCreateDocument")
    if (!selectedBaseId) return
    const title = docTitle.trim()
    const filename = docFilename.trim()
    if (!title || !filename || !docContent.trim()) {
      toast.error("Title, filename, and content are required")
      return
    }
    const size = new TextEncoder().encode(docContent).length
    if (size > MAX_KNOWLEDGE_DOCUMENT_BYTES) {
      toast.error(`Document exceeds ${MAX_KNOWLEDGE_DOCUMENT_BYTES} bytes`)
      return
    }
    setSavingDoc(true)
    try {
      const response = await createKnowledgeDocument(selectedBaseId, {
        title,
        filename,
        contentType: docContentType,
        contentText: docContent,
      })
      if (handleApiErrorResponse(response, "Failed to create document")) return
      toast.success("Document added")
      setCreateDocOpen(false)
      resetDocForm()
      await Promise.all([loadBases(), loadDocuments(selectedBaseId)])
    } catch (error) {
      methodLogger.error("Failed to create document", error as Error)
      toast.error("Failed to create document")
    } finally {
      setSavingDoc(false)
    }
  }

  const handleDeleteBase = async () => {
    const methodLogger = logger.forMethod("handleDeleteBase")
    if (!deleteBaseId) return
    setDeleting(true)
    try {
      const response = await deleteKnowledgeBase(deleteBaseId)
      if (handleApiErrorResponse(response, "Failed to delete knowledge base")) return
      toast.success("Knowledge base deleted")
      setDeleteBaseId(null)
      if (selectedBaseId === deleteBaseId) {
        setSelectedBaseId(null)
      }
      await loadBases()
    } catch (error) {
      methodLogger.error("Failed to delete knowledge base", error as Error)
      toast.error("Failed to delete knowledge base")
    } finally {
      setDeleting(false)
    }
  }

  const handleDeleteDocument = async () => {
    const methodLogger = logger.forMethod("handleDeleteDocument")
    if (!selectedBaseId || !deleteDocId) return
    setDeleting(true)
    try {
      const response = await deleteKnowledgeDocument(selectedBaseId, deleteDocId)
      if (handleApiErrorResponse(response, "Failed to delete document")) return
      toast.success("Document deleted")
      setDeleteDocId(null)
      await Promise.all([loadBases(), loadDocuments(selectedBaseId)])
    } catch (error) {
      methodLogger.error("Failed to delete document", error as Error)
      toast.error("Failed to delete document")
    } finally {
      setDeleting(false)
    }
  }

  const handleViewDocument = async (documentId: string) => {
    const methodLogger = logger.forMethod("handleViewDocument")
    if (!selectedBaseId) return
    setViewLoading(true)
    try {
      const response = await getKnowledgeDocument(selectedBaseId, documentId)
      if (handleApiErrorResponse(response, "Failed to load document")) return
      if (response.status === "success" && response.data) {
        setViewDoc(response.data)
      }
    } catch (error) {
      methodLogger.error("Failed to load document", error as Error)
      toast.error("Failed to load document")
    } finally {
      setViewLoading(false)
    }
  }

  const handleSearch = async () => {
    const methodLogger = logger.forMethod("handleSearch")
    if (!selectedBaseId) return
    const query = searchQuery.trim()
    if (!query) {
      toast.error("Enter a search query")
      return
    }
    setSearching(true)
    try {
      const response = await searchKnowledgeBase(selectedBaseId, query)
      if (handleApiErrorResponse(response, "Search failed")) return
      if (response.status === "success") {
        setSearchHits(response.data?.hits || [])
      }
    } catch (error) {
      methodLogger.error("Search failed", error as Error)
      toast.error("Search failed")
    } finally {
      setSearching(false)
    }
  }

  const handleAsk = async () => {
    const methodLogger = logger.forMethod("handleAsk")
    if (!selectedBaseId) return
    const question = searchQuery.trim()
    if (!question) {
      toast.error("Enter a question")
      return
    }
    setAsking(true)
    setAskAnswer(null)
    try {
      const response = await askKnowledgeBase(selectedBaseId, question)
      if (handleApiErrorResponse(response, "Ask failed")) return
      if (response.status === "success") {
        setAskAnswer(response.data?.answer || "")
        setSearchHits(
          (response.data?.citations || []).map((citation: any) => ({
            documentId: citation.documentId,
            documentTitle: citation.documentTitle,
            chunkIndex: citation.chunkIndex,
            content: citation.content,
            score: citation.score,
          }))
        )
      }
    } catch (error) {
      methodLogger.error("Ask failed", error as Error)
      toast.error("Ask failed")
    } finally {
      setAsking(false)
    }
  }

  return (
    <div className="flex h-full flex-col gap-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Knowledge Base</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Store organization documents and run lexical search. Content is loaded through the API only.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => setCreateBaseOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            New knowledge base
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Loader2 className="mr-2 h-5 w-5 animate-spin" />
          Loading knowledge bases…
        </div>
      ) : bases.length === 0 ? (
        <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">
          No knowledge bases yet.
          {canWrite ? " Create one to start adding documents." : ""}
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
          <aside className="space-y-2">
            {bases.map((base) => {
              const selected = base.id === selectedBaseId
              return (
                <div
                  key={base.id}
                  className={`rounded-lg border p-3 transition-colors ${
                    selected ? "border-primary bg-muted/40" : "hover:bg-muted/30"
                  }`}
                >
                  <button
                    type="button"
                    className="w-full text-left"
                    onClick={() => setSelectedBaseId(base.id)}
                  >
                    <div className="font-medium">{base.name}</div>
                    {base.description ? (
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                        {base.description}
                      </p>
                    ) : null}
                    <div className="mt-2 text-xs text-muted-foreground">
                      {base.documentCount} document{base.documentCount === 1 ? "" : "s"}
                    </div>
                  </button>
                  {canWrite ? (
                    <div className="mt-2 flex justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-destructive"
                        onClick={() => setDeleteBaseId(base.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </aside>

          <section className="min-w-0 space-y-6">
            {selectedBase ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-medium">{selectedBase.name}</h2>
                    {selectedBase.description ? (
                      <p className="text-sm text-muted-foreground">{selectedBase.description}</p>
                    ) : null}
                  </div>
                  {canWrite ? (
                    <Button variant="outline" onClick={() => setCreateDocOpen(true)}>
                      <Plus className="mr-2 h-4 w-4" />
                      Add document
                    </Button>
                  ) : null}
                </div>

                <div className="space-y-3 rounded-lg border p-4">
                  <Label htmlFor="kb-search">Lexical search</Label>
                  <div className="flex flex-wrap gap-2">
                    <Input
                      id="kb-search"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder="Search document chunks…"
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault()
                          void handleSearch()
                        }
                      }}
                    />
                    <Button type="button" onClick={() => void handleSearch()} disabled={searching}>
                      {searching ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : (
                        <Search className="mr-2 h-4 w-4" />
                      )}
                      Search
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => void handleAsk()}
                      disabled={asking}
                    >
                      {asking ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                      Ask
                    </Button>
                  </div>
                  {askAnswer ? (
                    <div className="rounded-md border bg-muted/20 p-3 text-sm whitespace-pre-wrap">
                      {askAnswer}
                    </div>
                  ) : null}
                  {searchHits.length > 0 ? (
                    <div className="space-y-2">
                      {searchHits.map((hit) => (
                        <div
                          key={`${hit.documentId}-${hit.chunkIndex}`}
                          className="rounded-md border bg-muted/20 p-3 text-sm"
                        >
                          <div className="mb-1 flex flex-wrap items-center gap-2">
                            <span className="font-medium">{hit.documentTitle}</span>
                            <Badge variant="secondary">score {hit.score}</Badge>
                            <Badge variant="outline">chunk {hit.chunkIndex}</Badge>
                          </div>
                          <p className="whitespace-pre-wrap text-muted-foreground">{hit.content}</p>
                        </div>
                      ))}
                    </div>
                  ) : searchQuery.trim() && !searching ? (
                    <p className="text-sm text-muted-foreground">No matching chunks.</p>
                  ) : null}
                </div>

                <div className="space-y-3">
                  <h3 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
                    Documents
                  </h3>
                  {documentsLoading ? (
                    <div className="flex items-center text-sm text-muted-foreground">
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Loading documents…
                    </div>
                  ) : documents.length === 0 ? (
                    <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
                      No documents in this knowledge base.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {documents.map((doc) => (
                        <div
                          key={doc.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
                        >
                          <button
                            type="button"
                            className="min-w-0 flex-1 text-left"
                            onClick={() => void handleViewDocument(doc.id)}
                          >
                            <div className="flex items-center gap-2">
                              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                              <span className="font-medium">{doc.title}</span>
                            </div>
                            <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                              <span>{doc.filename}</span>
                              <span>{contentTypeLabel(doc.contentType)}</span>
                              <span>{doc.sizeBytes} bytes</span>
                            </div>
                          </button>
                          {canWrite ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="text-destructive"
                              onClick={() => setDeleteDocId(doc.id)}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">
                Select a knowledge base.
              </div>
            )}
          </section>
        </div>
      )}

      <Dialog
        open={createBaseOpen}
        onOpenChange={(open) => {
          setCreateBaseOpen(open)
          if (!open) resetBaseForm()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create knowledge base</DialogTitle>
            <DialogDescription>
              Names must be unique within your organization.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="kb-name">Name</Label>
              <Input
                id="kb-name"
                value={baseName}
                onChange={(event) => setBaseName(event.target.value)}
                maxLength={255}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="kb-description">Description</Label>
              <Textarea
                id="kb-description"
                value={baseDescription}
                onChange={(event) => setBaseDescription(event.target.value)}
                rows={3}
              />
            </div>
          </div>
          <FormFooter
            onCancel={() => setCreateBaseOpen(false)}
            onSave={() => void handleCreateBase()}
            saveLabel="Create"
            isSaving={savingBase}
            isDirty={Boolean(baseName.trim())}
            isValid={Boolean(baseName.trim())}
            sticky={false}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={createDocOpen}
        onOpenChange={(open) => {
          setCreateDocOpen(open)
          if (!open) resetDocForm()
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Add document</DialogTitle>
            <DialogDescription>
              Text, Markdown, or CSV up to {MAX_KNOWLEDGE_DOCUMENT_BYTES} bytes. Content is chunked for search.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="doc-title">Title</Label>
              <Input
                id="doc-title"
                value={docTitle}
                onChange={(event) => setDocTitle(event.target.value)}
                maxLength={255}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="doc-filename">Filename</Label>
                <Input
                  id="doc-filename"
                  value={docFilename}
                  onChange={(event) => setDocFilename(event.target.value)}
                  maxLength={255}
                />
              </div>
              <div className="space-y-2">
                <Label>Content type</Label>
                <Select
                  value={docContentType}
                  onValueChange={(value: ContentType) => {
                    setDocContentType(value)
                    setDocFilename((current) => {
                      const trimmed = current.trim()
                      if (
                        !trimmed ||
                        trimmed === "document.txt" ||
                        trimmed === "document.md" ||
                        trimmed === "document.csv"
                      ) {
                        return defaultFilename(value)
                      }
                      return current
                    })
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {KNOWLEDGE_CONTENT_TYPES.map((type) => (
                      <SelectItem key={type} value={type}>
                        {contentTypeLabel(type)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="doc-content">Content</Label>
              <Textarea
                id="doc-content"
                value={docContent}
                onChange={(event) => setDocContent(event.target.value)}
                rows={12}
                className="font-mono text-sm"
              />
            </div>
          </div>
          <FormFooter
            onCancel={() => setCreateDocOpen(false)}
            onSave={() => void handleCreateDocument()}
            saveLabel="Add document"
            isSaving={savingDoc}
            isDirty={Boolean(docTitle.trim() && docFilename.trim() && docContent.trim())}
            isValid={Boolean(docTitle.trim() && docFilename.trim() && docContent.trim())}
            sticky={false}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(viewDoc) || viewLoading} onOpenChange={(open) => !open && setViewDoc(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{viewDoc?.title || "Document"}</DialogTitle>
            <DialogDescription>
              {viewDoc
                ? `${viewDoc.filename} · ${contentTypeLabel(viewDoc.contentType)} · ${viewDoc.sizeBytes} bytes`
                : "Loading…"}
            </DialogDescription>
          </DialogHeader>
          {viewLoading ? (
            <div className="flex items-center justify-center py-8 text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading document…
            </div>
          ) : (
            <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border bg-muted/20 p-3 text-sm">
              {viewDoc?.contentText || ""}
            </pre>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleteBaseId)} onOpenChange={(open) => !open && setDeleteBaseId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete knowledge base?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the knowledge base and all of its documents and search chunks.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault()
                void handleDeleteBase()
              }}
            >
              {deleting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={Boolean(deleteDocId)} onOpenChange={(open) => !open && setDeleteDocId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete document?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the document and its searchable chunks from the knowledge base.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault()
                void handleDeleteDocument()
              }}
            >
              {deleting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
