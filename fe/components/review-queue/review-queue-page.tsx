"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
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
import { Textarea } from "@/components/ui/textarea"
import {
  createItem,
  deleteItem,
  listItems,
  syncReviewApprovals,
  updateItem,
} from "@/lib/actions/review-queue/review-queue-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Check, Loader2, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("ReviewQueuePage")

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type ReviewRow = {
  id: string
  title: string
  summary?: string | null
  status: "pending" | "approved" | "rejected" | string
  agentId?: string | null
}

function statusVariant(status: string): "default" | "secondary" | "destructive" {
  if (status === "approved") return "default"
  if (status === "rejected") return "destructive"
  return "secondary"
}

export function ReviewQueuePage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<ReviewRow>(
    () => listItems<ReviewRow>(),
    "review queue"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [summary, setSummary] = useState("")
  const [agentId, setAgentId] = useState("")
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)

  async function onSyncApprovals() {
    setSyncing(true)
    try {
      const response = await syncReviewApprovals<{ created: number; scanned: number }>()
      if (handleApiErrorResponse(response, "Failed to sync approvals")) return
      toast.success(
        `Synced approvals (created ${response.data?.created ?? 0} of ${response.data?.scanned ?? 0})`
      )
      await refresh()
    } catch (error) {
      logger.forMethod("onSyncApprovals").error("failed", error as Error)
      toast.error("Failed to sync approvals")
    } finally {
      setSyncing(false)
    }
  }

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setSummary("")
    setAgentId("")
    setOpen(true)
  }

  function openEdit(row: ReviewRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setSummary(row.summary ?? "")
    setAgentId(row.agentId ?? "")
    setOpen(true)
  }

  const agentValid = !agentId.trim() || UUID_PATTERN.test(agentId.trim())
  const isValid = Boolean(title.trim()) && agentValid

  async function onSave() {
    if (!isValid) {
      toast.error("Title is required; agent ID must be a valid UUID if provided")
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the summary.
        summary: editingId ? summary.trim() : summary.trim() || null,
      }
      if (agentId.trim()) payload.agentId = agentId.trim()
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save review item")) return
      toast.success(editingId ? "Review item updated" : "Review item created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDecide(row: ReviewRow, status: "approved" | "rejected") {
    setDecidingId(row.id)
    try {
      const response = await updateItem(row.id, { status })
      if (handleApiErrorResponse(response, `Failed to ${status} item`)) return
      toast.success(status === "approved" ? "Approved" : "Rejected")
      await refresh()
    } catch (error) {
      logger.forMethod("onDecide").error("Decision failed", error as Error)
      toast.error("Failed to update review item")
    } finally {
      setDecidingId(null)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteItem(id)
      if (handleApiErrorResponse(response, "Failed to delete review item")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Review queue</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Manual review items plus synced pending tool approvals.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canWrite ? (
            <Button variant="outline" onClick={() => void onSyncApprovals()} disabled={syncing}>
              {syncing ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-2 h-4 w-4" />
              )}
              Sync approvals
            </Button>
          ) : null}
          {canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New item
            </Button>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing awaiting review.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.title}</span>
                  <Badge variant={statusVariant(row.status)}>{row.status}</Badge>
                </div>
                {row.summary ? (
                  <div className="text-sm text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                    {row.summary}
                  </div>
                ) : null}
                {row.agentId ? (
                  <div className="text-xs text-muted-foreground">
                    Agent: <span className="font-mono">{row.agentId}</span>
                  </div>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  {row.status !== "approved" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={decidingId === row.id}
                      onClick={() => void onDecide(row, "approved")}
                    >
                      <Check className="mr-1 h-4 w-4" />
                      Approve
                    </Button>
                  ) : null}
                  {row.status !== "rejected" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={decidingId === row.id}
                      onClick={() => void onDecide(row, "rejected")}
                    >
                      <X className="mr-1 h-4 w-4" />
                      Reject
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit ${row.title}`}
                    onClick={() => openEdit(row)}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${row.title}`}
                    onClick={() => void onDelete(row.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit review item" : "New review item"}</DialogTitle>
            <DialogDescription>
              Approve or reject from the list once the item is created.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="review-title">Title</Label>
              <Input
                id="review-title"
                value={title}
                maxLength={255}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="review-summary">Summary</Label>
              <Textarea
                id="review-summary"
                rows={5}
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="review-agent">Agent ID (optional)</Label>
              <Input
                id="review-agent"
                value={agentId}
                placeholder="00000000-0000-0000-0000-000000000000"
                onChange={(event) => setAgentId(event.target.value)}
              />
              {!agentValid ? (
                <p className="text-xs text-destructive">Must be a valid UUID.</p>
              ) : null}
            </div>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editingId ? "Save" : "Create"}
              isSaving={saving}
              isDirty={isValid}
              isValid={isValid}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
