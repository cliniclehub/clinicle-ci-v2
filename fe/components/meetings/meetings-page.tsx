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
  updateItem,
} from "@/lib/actions/meetings/meetings-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("MeetingsPage")

// BE stores status as a free string; these are the values the UI offers.
const STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const

type MeetingRow = {
  id: string
  title: string
  notes?: string | null
  scheduledAt?: string | null
  status: string
}

/** ISO instant -> value for <input type="datetime-local"> in the browser's timezone. */
function toLocalInputValue(iso?: string | null): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function formatDate(value?: string | null): string {
  if (!value) return "Not scheduled"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function MeetingsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<MeetingRow>(
    () => listItems<MeetingRow>(),
    "meetings"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [notes, setNotes] = useState("")
  const [scheduledAt, setScheduledAt] = useState("")
  const [status, setStatus] = useState<string>("scheduled")

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setNotes("")
    setScheduledAt("")
    setStatus("scheduled")
    setOpen(true)
  }

  function openEdit(row: MeetingRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setNotes(row.notes ?? "")
    setScheduledAt(toLocalInputValue(row.scheduledAt))
    setStatus(row.status || "scheduled")
    setOpen(true)
  }

  const isValid = Boolean(title.trim())
  const statusOptions = STATUSES.includes(status as (typeof STATUSES)[number])
    ? STATUSES
    : [...STATUSES, status]

  async function onSave() {
    if (!isValid) {
      toast.error("Title is required")
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing notes.
        notes: editingId ? notes.trim() : notes.trim() || null,
        status,
      }
      // datetime-local has no timezone; convert from browser-local time to a UTC instant.
      if (scheduledAt) payload.scheduledAt = new Date(scheduledAt).toISOString()
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save meeting")) return
      toast.success(editingId ? "Meeting updated" : "Meeting created")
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
      if (handleApiErrorResponse(response, "Failed to delete meeting")) return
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
          <h2 className="text-3xl font-bold tracking-tight">Meetings</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Meeting notes and schedule records.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New meeting
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No meetings yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.title}</span>
                  <Badge variant="secondary">{row.status}</Badge>
                </div>
                <div className="text-sm text-muted-foreground">
                  {formatDate(row.scheduledAt)}
                </div>
                {row.notes ? (
                  <div className="text-xs text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                    {row.notes}
                  </div>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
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
            <DialogTitle>{editingId ? "Edit meeting" : "New meeting"}</DialogTitle>
            <DialogDescription>
              Scheduled time is entered in your local timezone.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="meeting-title">Title</Label>
              <Input
                id="meeting-title"
                value={title}
                maxLength={255}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="meeting-scheduled-at">Scheduled at</Label>
                <Input
                  id="meeting-scheduled-at"
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(event) => setScheduledAt(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="meeting-status">Status</Label>
                <Select value={status} onValueChange={setStatus}>
                  <SelectTrigger id="meeting-status">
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
              <Label htmlFor="meeting-notes">Notes</Label>
              <Textarea
                id="meeting-notes"
                rows={6}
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
