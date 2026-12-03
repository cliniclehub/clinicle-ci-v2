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
  listWorkflowRuns,
  runWorkflow,
  updateItem,
} from "@/lib/actions/workflows/workflows-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_WORKFLOWS_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { History, Loader2, Pencil, Play, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("WorkflowsPage")

// BE stores status as a free string (max 32); these are the values the UI offers.
const STATUSES = ["draft", "active", "paused", "archived"] as const

type WorkflowRow = {
  id: string
  name: string
  description?: string | null
  definition: Record<string, unknown>
  status: string
}

type RunRow = {
  id: number
  status: string
  result?: Record<string, unknown>
  startedAt: string
  finishedAt?: string | null
}

function formatDate(value?: string | null): string {
  if (!value) return "—"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function WorkflowsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_WORKFLOWS_WRITE)
  const { rows, loading, refresh } = useMountOnceList<WorkflowRow>(
    () => listItems<WorkflowRow>(),
    "workflows"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [status, setStatus] = useState<string>("draft")
  const [definitionText, setDefinitionText] = useState('{\n  "steps": []\n}')
  const [runningId, setRunningId] = useState<string | null>(null)

  const [runsFor, setRunsFor] = useState<WorkflowRow | null>(null)
  const [runs, setRuns] = useState<RunRow[]>([])
  const [runsLoading, setRunsLoading] = useState(false)

  function openCreate() {
    setEditingId(null)
    setName("")
    setDescription("")
    setStatus("draft")
    setDefinitionText('{\n  "steps": []\n}')
    setOpen(true)
  }

  function openEdit(row: WorkflowRow) {
    setEditingId(row.id)
    setName(row.name)
    setDescription(row.description ?? "")
    setStatus(row.status || "draft")
    setDefinitionText(JSON.stringify(row.definition ?? {}, null, 2))
    setOpen(true)
  }

  const isValid = Boolean(name.trim())
  const statusOptions = STATUSES.includes(status as (typeof STATUSES)[number])
    ? STATUSES
    : [...STATUSES, status]

  async function onSave() {
    if (!isValid) {
      toast.error("Name is required")
      return
    }
    let definition: Record<string, unknown>
    try {
      const parsed = JSON.parse(definitionText || "{}")
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object")
      }
      definition = parsed as Record<string, unknown>
    } catch {
      toast.error("Definition must be a valid JSON object")
      return
    }
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the field.
        description: editingId ? description.trim() : description.trim() || null,
        status,
        definition,
      }
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save workflow")) return
      toast.success(editingId ? "Workflow updated" : "Workflow created")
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
      if (handleApiErrorResponse(response, "Failed to delete workflow")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function loadRuns(row: WorkflowRow) {
    setRunsLoading(true)
    try {
      const response = await listWorkflowRuns<RunRow>(row.id)
      if (handleApiErrorResponse(response, "Failed to load runs")) return
      if (response.status === "success") setRuns(response.data || [])
    } catch (error) {
      logger.forMethod("loadRuns").error("Runs failed", error as Error)
      toast.error("Failed to load runs")
    } finally {
      setRunsLoading(false)
    }
  }

  async function onShowRuns(row: WorkflowRow) {
    setRunsFor(row)
    setRuns([])
    await loadRuns(row)
  }

  async function onRun(row: WorkflowRow) {
    setRunningId(row.id)
    try {
      const response = await runWorkflow(row.id)
      if (handleApiErrorResponse(response, "Failed to run workflow")) return
      toast.success("Workflow run recorded")
      await refresh()
      if (runsFor?.id === row.id) await loadRuns(row)
    } catch (error) {
      logger.forMethod("onRun").error("Run failed", error as Error)
      toast.error("Failed to run workflow")
    } finally {
      setRunningId(null)
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Workflows</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Workflow records wired to the Python API (LangGraph optional).
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New workflow
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No workflows yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <Badge variant="secondary">{row.status}</Badge>
                </div>
                {row.description ? (
                  <div className="text-sm text-muted-foreground line-clamp-2">
                    {row.description}
                  </div>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                {canWrite ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={runningId === row.id}
                    onClick={() => void onRun(row)}
                  >
                    {runningId === row.id ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Play className="mr-2 h-4 w-4" />
                    )}
                    Run
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Runs for ${row.name}`}
                  onClick={() => void onShowRuns(row)}
                >
                  <History className="h-4 w-4" />
                </Button>
                {canWrite ? (
                  <>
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
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit workflow" : "New workflow"}</DialogTitle>
            <DialogDescription>
              The definition is stored as a JSON object (for example, a steps array).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="workflow-name">Name</Label>
              <Input
                id="workflow-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="workflow-description">Description</Label>
              <Textarea
                id="workflow-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="workflow-status">Status</Label>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger id="workflow-status">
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
            <div className="space-y-2">
              <Label htmlFor="workflow-definition">Definition (JSON)</Label>
              <Textarea
                id="workflow-definition"
                rows={10}
                className="font-mono text-xs"
                value={definitionText}
                onChange={(event) => setDefinitionText(event.target.value)}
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

      <Dialog open={runsFor !== null} onOpenChange={(next) => !next && setRunsFor(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Runs{runsFor ? ` — ${runsFor.name}` : ""}</DialogTitle>
            <DialogDescription>Recorded executions for this workflow.</DialogDescription>
          </DialogHeader>
          {runsLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading…
            </div>
          ) : runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">No runs yet.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {runs.map((run) => (
                <li key={run.id} className="space-y-1 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="secondary">{run.status}</Badge>
                    <span className="text-xs text-muted-foreground">
                      {formatDate(run.startedAt)} → {formatDate(run.finishedAt)}
                    </span>
                  </div>
                  {run.result && Object.keys(run.result).length > 0 ? (
                    <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                      {JSON.stringify(run.result, null, 2)}
                    </pre>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
