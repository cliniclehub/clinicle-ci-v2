"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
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
  reorderTasks,
  updateItem,
} from "@/lib/actions/task-board/task-board-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("TaskBoardPage")

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STATUSES = [
  { value: "todo", label: "To do" },
  { value: "in_progress", label: "In progress" },
  { value: "blocked", label: "Blocked" },
  { value: "done", label: "Done" },
] as const

type TaskRow = {
  id: string
  title: string
  description?: string | null
  status: string
  assigneeUserId?: string | null
  sortOrder: number
}

export function TaskBoardPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<TaskRow>(
    () => listItems<TaskRow>(),
    "tasks"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [status, setStatus] = useState("todo")
  const [assignee, setAssignee] = useState("")
  const [sortOrderText, setSortOrderText] = useState("0")
  const [draggingId, setDraggingId] = useState<string | null>(null)

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setDescription("")
    setStatus("todo")
    setAssignee("")
    setSortOrderText("0")
    setOpen(true)
  }

  function openEdit(row: TaskRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setDescription(row.description ?? "")
    setStatus(row.status)
    setAssignee(row.assigneeUserId ?? "")
    setSortOrderText(String(row.sortOrder ?? 0))
    setOpen(true)
  }

  const assigneeValid = !assignee.trim() || UUID_PATTERN.test(assignee.trim())
  const sortOrder = Number(sortOrderText)
  const sortOrderValid = sortOrderText.trim() !== "" && Number.isInteger(sortOrder)
  const isValid = Boolean(title.trim()) && assigneeValid && sortOrderValid

  async function onSave() {
    if (!isValid) {
      toast.error("Title is required; assignee must be a valid user ID if provided")
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        description: editingId ? description.trim() : description.trim() || null,
        status,
        sortOrder,
      }
      if (assignee.trim()) payload.assigneeUserId = assignee.trim()
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save task")) return
      toast.success(editingId ? "Task updated" : "Task created")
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
      if (handleApiErrorResponse(response, "Failed to delete task")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function moveTask(taskId: string, nextStatus: string) {
    if (!canWrite) return
    const targetRows = rows
      .filter((row) => row.status === nextStatus && row.id !== taskId)
      .sort((a, b) => a.sortOrder - b.sortOrder)
    const moved = rows.find((row) => row.id === taskId)
    if (!moved) return
    const items = [
      ...targetRows.map((row, index) => ({
        id: row.id,
        status: nextStatus,
        sortOrder: index,
      })),
      { id: taskId, status: nextStatus, sortOrder: targetRows.length },
    ]
    // Also keep other columns stable so reorder API can batch-update.
    for (const column of STATUSES) {
      if (column.value === nextStatus) continue
      const columnRows = rows
        .filter((row) => row.status === column.value && row.id !== taskId)
        .sort((a, b) => a.sortOrder - b.sortOrder)
      columnRows.forEach((row, index) => {
        items.push({ id: row.id, status: column.value, sortOrder: index })
      })
    }
    const response = await reorderTasks(items)
    if (handleApiErrorResponse(response, "Failed to reorder tasks")) return
    await refresh()
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Task board</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Drag cards between columns. Agents can sync via todo_write / todo_update tools.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New task
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4" data-testid="task-board-columns">
          {STATUSES.map((column) => {
            const columnRows = rows
              .filter((row) => row.status === column.value)
              .sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title))
            return (
              <section
                key={column.value}
                className="space-y-2 rounded-md border bg-muted/20 p-3 min-h-[180px]"
                onDragOver={(event) => {
                  if (!canWrite) return
                  event.preventDefault()
                }}
                onDrop={(event) => {
                  if (!canWrite || !draggingId) return
                  event.preventDefault()
                  void moveTask(draggingId, column.value)
                  setDraggingId(null)
                }}
              >
                <div className="flex items-center justify-between gap-2 px-1">
                  <h3 className="text-sm font-medium">{column.label}</h3>
                  <span className="text-xs text-muted-foreground">{columnRows.length}</span>
                </div>
                {columnRows.length === 0 ? (
                  <p className="px-1 text-xs text-muted-foreground">Drop tasks here</p>
                ) : (
                  <ul className="space-y-2">
                    {columnRows.map((row) => (
                      <li
                        key={row.id}
                        draggable={canWrite}
                        onDragStart={() => setDraggingId(row.id)}
                        onDragEnd={() => setDraggingId(null)}
                        className="space-y-2 rounded-md border bg-background p-3 cursor-grab active:cursor-grabbing"
                      >
                        <div className="font-medium text-sm">{row.title}</div>
                        {row.description ? (
                          <div className="text-xs text-muted-foreground line-clamp-3">
                            {row.description}
                          </div>
                        ) : null}
                        <div className="flex items-center gap-1">
                          <Select
                            value={row.status}
                            disabled={!canWrite}
                            onValueChange={(next) => void moveTask(row.id, next)}
                          >
                            <SelectTrigger className="h-8 w-full text-xs" aria-label={`Status for ${row.title}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {STATUSES.map((option) => (
                                <SelectItem key={option.value} value={option.value}>
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {canWrite ? (
                            <>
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
                            </>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )
          })}
        </div>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit task" : "New task"}</DialogTitle>
            <DialogDescription>Assignee is optional (user ID).</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="task-title">Title</Label>
              <Input
                id="task-title"
                value={title}
                maxLength={255}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="task-description">Description</Label>
              <Textarea
                id="task-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="task-status">Status</Label>
                <Select value={status} onValueChange={setStatus}>
                  <SelectTrigger id="task-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STATUSES.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="task-sort-order">Sort order</Label>
                <Input
                  id="task-sort-order"
                  type="number"
                  step={1}
                  value={sortOrderText}
                  onChange={(event) => setSortOrderText(event.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="task-assignee">Assignee user ID (optional)</Label>
              <Input
                id="task-assignee"
                value={assignee}
                placeholder="00000000-0000-0000-0000-000000000000"
                onChange={(event) => setAssignee(event.target.value)}
              />
              {!assigneeValid ? (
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
