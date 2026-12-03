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
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  createSchedule,
  deleteSchedule,
  listScheduleRuns,
  listSchedules,
  runScheduleNow,
  updateSchedule,
} from "@/lib/actions/automation/automation-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_AUTOMATION_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { History, Loader2, Pencil, Play, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("ScheduledPage")

type ScheduleRow = {
  id: string
  name: string
  description?: string | null
  cronExpression: string
  timezone: string
  actionType: string
  actionPayload?: Record<string, unknown>
  isEnabled: boolean
  lastRunAt?: string | null
  nextRunAt?: string | null
}

type RunRow = {
  id: number
  status: string
  summary?: Record<string, unknown>
  errorMessage?: string | null
  startedAt: string
  finishedAt?: string | null
}

function formatDate(value?: string | null): string {
  if (!value) return "—"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function ScheduledPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_AUTOMATION_WRITE)
  const { rows, loading, refresh } = useMountOnceList<ScheduleRow>(
    () => listSchedules<ScheduleRow>(),
    "schedules"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [cronExpression, setCronExpression] = useState("every-60-minutes")
  const [timezone, setTimezone] = useState("UTC")
  const [actionType, setActionType] = useState("record_run")
  const [actionPayloadText, setActionPayloadText] = useState("{}")
  const [enabled, setEnabled] = useState(true)

  const [runsFor, setRunsFor] = useState<ScheduleRow | null>(null)
  const [runs, setRuns] = useState<RunRow[]>([])
  const [runsLoading, setRunsLoading] = useState(false)

  function resetForm(row?: ScheduleRow) {
    setEditingId(row?.id ?? null)
    setName(row?.name ?? "")
    setDescription(row?.description ?? "")
    setCronExpression(row?.cronExpression ?? "every-60-minutes")
    setTimezone(row?.timezone ?? "UTC")
    setActionType(row?.actionType ?? "record_run")
    setActionPayloadText(JSON.stringify(row?.actionPayload ?? {}, null, 2))
    setEnabled(row?.isEnabled ?? true)
  }

  function openCreate() {
    resetForm()
    setOpen(true)
  }

  function openEdit(row: ScheduleRow) {
    resetForm(row)
    setOpen(true)
  }

  const isValid = Boolean(
    name.trim() && cronExpression.trim() && timezone.trim() && actionType.trim()
  )

  async function onSave() {
    if (!isValid) {
      toast.error("Name, cron expression, timezone and action type are required")
      return
    }
    let actionPayload: Record<string, unknown>
    try {
      const parsed = JSON.parse(actionPayloadText || "{}")
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object")
      }
      actionPayload = parsed as Record<string, unknown>
    } catch {
      toast.error("Action payload must be a valid JSON object")
      return
    }
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the field.
        description: editingId ? description.trim() : description.trim() || null,
        cronExpression: cronExpression.trim(),
        timezone: timezone.trim(),
        actionType: actionType.trim(),
        actionPayload,
        isEnabled: enabled,
      }
      const response = editingId
        ? await updateSchedule(editingId, payload)
        : await createSchedule(payload)
      if (handleApiErrorResponse(response, "Failed to save schedule")) return
      toast.success(editingId ? "Schedule updated" : "Schedule created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onToggle(row: ScheduleRow, next: boolean) {
    try {
      const response = await updateSchedule(row.id, { isEnabled: next })
      if (handleApiErrorResponse(response, "Failed to update schedule")) return
      await refresh()
    } catch (error) {
      logger.forMethod("onToggle").error("Toggle failed", error as Error)
      toast.error("Failed to update schedule")
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteSchedule(id)
      if (handleApiErrorResponse(response, "Failed to delete schedule")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function onShowRuns(row: ScheduleRow) {
    setRunsFor(row)
    setRuns([])
    setRunsLoading(true)
    try {
      const response = await listScheduleRuns<RunRow>(row.id)
      if (handleApiErrorResponse(response, "Failed to load runs")) return
      if (response.status === "success") setRuns(response.data || [])
    } catch (error) {
      logger.forMethod("onShowRuns").error("Runs failed", error as Error)
      toast.error("Failed to load runs")
    } finally {
      setRunsLoading(false)
    }
  }

  async function onRunNow(row: ScheduleRow) {
    try {
      const response = await runScheduleNow(row.id)
      if (handleApiErrorResponse(response, "Failed to run schedule")) return
      toast.success("Schedule run started")
      await refresh()
      await onShowRuns(row)
    } catch (error) {
      logger.forMethod("onRunNow").error("Run now failed", error as Error)
      toast.error("Failed to run schedule")
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Scheduled</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Cron-backed automation schedules executed by the Python cron runner.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New schedule
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No schedules yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <Badge variant={row.isEnabled ? "default" : "secondary"}>
                    {row.isEnabled ? "enabled" : "disabled"}
                  </Badge>
                </div>
                <div className="text-sm text-muted-foreground">
                  {row.cronExpression} · {row.timezone} · {row.actionType}
                </div>
                {row.description ? (
                  <div className="text-xs text-muted-foreground line-clamp-2">
                    {row.description}
                  </div>
                ) : null}
                <div className="text-xs text-muted-foreground">
                  Last run: {formatDate(row.lastRunAt)} · Next run: {formatDate(row.nextRunAt)}
                </div>
              </div>
              <div className="flex items-center gap-1">
                {canWrite ? (
                  <Switch
                    checked={row.isEnabled}
                    aria-label={`Toggle ${row.name}`}
                    onCheckedChange={(next) => void onToggle(row, next)}
                  />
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
                      aria-label={`Run ${row.name} now`}
                      onClick={() => void onRunNow(row)}
                    >
                      <Play className="h-4 w-4" />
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
            <DialogTitle>{editingId ? "Edit schedule" : "New schedule"}</DialogTitle>
            <DialogDescription>
              Cron expression supports every-N-minutes, every-N-hours, or a 5-field cron.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="schedule-name">Name</Label>
              <Input
                id="schedule-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="schedule-description">Description</Label>
              <Textarea
                id="schedule-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="schedule-cron">Cron expression</Label>
                <Input
                  id="schedule-cron"
                  value={cronExpression}
                  maxLength={128}
                  onChange={(event) => setCronExpression(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="schedule-timezone">Timezone</Label>
                <Input
                  id="schedule-timezone"
                  value={timezone}
                  maxLength={64}
                  onChange={(event) => setTimezone(event.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="schedule-action-type">Action type</Label>
              <Input
                id="schedule-action-type"
                list="schedule-action-types"
                value={actionType}
                maxLength={64}
                onChange={(event) => setActionType(event.target.value)}
              />
              <datalist id="schedule-action-types">
                <option value="record_run" />
                <option value="agent_turn" />
                <option value="workflow_run" />
                <option value="webhook_ping" />
              </datalist>
              <p className="text-xs text-muted-foreground">
                agent_turn needs agentId+prompt; workflow_run needs workflowId; webhook_ping needs
                url.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="schedule-action-payload">Action payload (JSON)</Label>
              <Textarea
                id="schedule-action-payload"
                rows={4}
                className="font-mono text-xs"
                value={actionPayloadText}
                onChange={(event) => setActionPayloadText(event.target.value)}
              />
            </div>
            <div className="flex items-center gap-2">
              <Switch id="schedule-enabled" checked={enabled} onCheckedChange={setEnabled} />
              <Label htmlFor="schedule-enabled">Enabled</Label>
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
            <DialogDescription>Execution history recorded by the cron runner.</DialogDescription>
          </DialogHeader>
          {runsLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading…
            </div>
          ) : runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">No runs recorded yet.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {runs.map((run) => (
                <li key={run.id} className="space-y-1 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant={run.status === "failed" ? "destructive" : "secondary"}>
                      {run.status}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      {formatDate(run.startedAt)} → {formatDate(run.finishedAt)}
                    </span>
                  </div>
                  {run.errorMessage ? (
                    <div className="text-xs text-destructive">{run.errorMessage}</div>
                  ) : null}
                  {run.summary && Object.keys(run.summary).length > 0 ? (
                    <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                      {JSON.stringify(run.summary, null, 2)}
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
