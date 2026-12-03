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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  createItem,
  deleteItem,
  listItems,
  runWorktreeAction,
  updateItem,
} from "@/lib/actions/worktrees/worktrees-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("WorktreesPage")

// BE stores status as a free string (default "active"); these are the values the UI offers.
const STATUSES = ["active", "paused", "archived"] as const

type WorktreeRow = {
  id: string
  name: string
  branchName: string
  status: string
  notes?: string | null
}

export function WorktreesPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<WorktreeRow>(
    () => listItems<WorktreeRow>(),
    "worktrees"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [branchName, setBranchName] = useState("main")
  const [status, setStatus] = useState<string>("active")
  const [notes, setNotes] = useState("")

  function openCreate() {
    setEditingId(null)
    setName("")
    setBranchName("main")
    setStatus("active")
    setNotes("")
    setOpen(true)
  }

  function openEdit(row: WorktreeRow) {
    setEditingId(row.id)
    setName(row.name)
    setBranchName(row.branchName)
    setStatus(row.status || "active")
    setNotes(row.notes ?? "")
    setOpen(true)
  }

  const isValid = Boolean(name.trim() && branchName.trim())
  const statusOptions = STATUSES.includes(status as (typeof STATUSES)[number])
    ? STATUSES
    : [...STATUSES, status]

  async function onSave() {
    if (!isValid) {
      toast.error("Name and branch name are required")
      return
    }
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        branchName: branchName.trim(),
        status,
        // PATCH ignores null, so send "" on edit to allow clearing notes.
        notes: editingId ? notes.trim() : notes.trim() || null,
      }
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save worktree")) return
      toast.success(editingId ? "Worktree updated" : "Worktree created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteItem(id)
      if (handleApiErrorResponse(response, "Failed to delete worktree")) return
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
          <h2 className="text-3xl font-bold tracking-tight">Worktrees</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Hosted metadata + actions only. Local git create/checkout/pull/push remain Electron-only.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New worktree
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No worktrees yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <Badge variant="secondary">{row.status}</Badge>
                </div>
                <div className="text-sm font-mono text-muted-foreground">{row.branchName}</div>
                {row.notes ? (
                  <div className="text-xs text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                    {row.notes}
                  </div>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void runWorktreeAction(row.id, { action: "checkpoint" }).then((res) => {
                        if (handleApiErrorResponse(res, "Checkpoint failed")) return
                        toast.success("Checkpoint recorded (hosted)")
                        return refresh()
                      })
                    }
                  >
                    Checkpoint
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void runWorktreeAction(row.id, { action: "archive" }).then((res) => {
                        if (handleApiErrorResponse(res, "Archive failed")) return
                        toast.success("Archived")
                        return refresh()
                      })
                    }
                  >
                    Archive
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit ${row.name}`}
                    onClick={() => openEdit(row)}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${row.name}`}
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
            <DialogTitle>{editingId ? "Edit worktree" : "New worktree"}</DialogTitle>
            <DialogDescription>
              Worktree names must be unique within the organization.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="worktree-name">Name</Label>
              <Input
                id="worktree-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="worktree-branch">Branch name</Label>
                <Input
                  id="worktree-branch"
                  value={branchName}
                  maxLength={255}
                  onChange={(event) => setBranchName(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="worktree-status">Status</Label>
                <Select value={status} onValueChange={setStatus}>
                  <SelectTrigger id="worktree-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {statusOptions.map((option) => (
                      <SelectItem key={option} value={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="worktree-notes">Notes</Label>
              <Textarea
                id="worktree-notes"
                rows={5}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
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
