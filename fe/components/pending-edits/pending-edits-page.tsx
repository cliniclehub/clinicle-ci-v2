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
  applyItem,
  createItem,
  deleteItem,
  listItems,
  updateItem,
} from "@/lib/actions/pending-edits/pending-edits-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Check, Loader2, Pencil, Plus, Trash2, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("PendingEditsPage")

type PendingEditRow = {
  id: string
  title: string
  targetPath?: string | null
  proposedChange: string
  status: "pending" | "applied" | "dismissed" | string
}

function statusVariant(status: string): "default" | "secondary" | "outline" {
  if (status === "applied") return "default"
  if (status === "dismissed") return "outline"
  return "secondary"
}

export function PendingEditsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<PendingEditRow>(
    () => listItems<PendingEditRow>(),
    "pending edits"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [targetPath, setTargetPath] = useState("")
  const [proposedChange, setProposedChange] = useState("")
  const [decidingId, setDecidingId] = useState<string | null>(null)

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setTargetPath("")
    setProposedChange("")
    setOpen(true)
  }

  function openEdit(row: PendingEditRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setTargetPath(row.targetPath ?? "")
    setProposedChange(row.proposedChange)
    setOpen(true)
  }

  const isValid = Boolean(title.trim() && proposedChange.trim())

  async function onSave() {
    if (!isValid) {
      toast.error("Title and proposed change are required")
      return
    }
    setSaving(true)
    try {
      const payload = {
        title: title.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the target path.
        targetPath: editingId ? targetPath.trim() : targetPath.trim() || null,
        proposedChange: proposedChange.trim(),
      }
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save pending edit")) return
      toast.success(editingId ? "Pending edit updated" : "Pending edit created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDecide(row: PendingEditRow, status: "applied" | "dismissed") {
    setDecidingId(row.id)
    try {
      const response =
        status === "applied"
          ? await applyItem(row.id)
          : await updateItem(row.id, { status })
      if (handleApiErrorResponse(response, `Failed to mark edit ${status}`)) return
      toast.success(status === "applied" ? "Edit applied" : "Edit dismissed")
      await refresh()
    } catch (error) {
      logger.forMethod("onDecide").error("Decision failed", error as Error)
      toast.error("Failed to update pending edit")
    } finally {
      setDecidingId(null)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteItem(id)
      if (handleApiErrorResponse(response, "Failed to delete pending edit")) return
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
          <h2 className="text-3xl font-bold tracking-tight">Pending edits</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Proposed edits awaiting apply or dismiss.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New edit
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No pending edits.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.title}</span>
                  <Badge variant={statusVariant(row.status)}>{row.status}</Badge>
                </div>
                {row.targetPath ? (
                  <div className="text-xs font-mono text-muted-foreground break-all">
                    {row.targetPath}
                  </div>
                ) : null}
                <div className="text-sm text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                  {row.proposedChange}
                </div>
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  {row.status === "pending" ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={decidingId === row.id}
                        onClick={() => void onDecide(row, "applied")}
                      >
                        <Check className="mr-1 h-4 w-4" />
                        Apply
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={decidingId === row.id}
                        onClick={() => void onDecide(row, "dismissed")}
                      >
                        <X className="mr-1 h-4 w-4" />
                        Dismiss
                      </Button>
                    </>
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
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit pending edit" : "New pending edit"}</DialogTitle>
            <DialogDescription>
              Apply or dismiss from the list once the edit is created.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="edit-title">Title</Label>
              <Input
                id="edit-title"
                value={title}
                maxLength={255}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-target-path">Target path</Label>
              <Input
                id="edit-target-path"
                value={targetPath}
                maxLength={512}
                placeholder="docs/handbook/onboarding.md"
                onChange={(event) => setTargetPath(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-proposed-change">Proposed change</Label>
              <Textarea
                id="edit-proposed-change"
                rows={8}
                className="font-mono text-xs"
                value={proposedChange}
                onChange={(event) => setProposedChange(event.target.value)}
              />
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
