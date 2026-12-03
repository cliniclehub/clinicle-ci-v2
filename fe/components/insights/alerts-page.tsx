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
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  createAlert,
  deleteAlert,
  evaluateAlerts,
  listAlertFirings,
  listAlerts,
  updateAlert,
} from "@/lib/actions/insights/insights-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INSIGHTS_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("AlertsPage")

const COMPARISONS = [
  { value: "gte", label: "≥ (gte)", symbol: "≥" },
  { value: "lte", label: "≤ (lte)", symbol: "≤" },
  { value: "eq", label: "= (eq)", symbol: "=" },
] as const

// Counters surfaced by the analytics summary; metricKey itself is free text on the BE.
const METRIC_SUGGESTIONS = [
  "usage_count",
  "ask_count",
  "conversation_message_count",
  "automation_run_count",
] as const

type AlertRow = {
  id: string
  name: string
  description?: string | null
  metricKey: string
  thresholdValue: number
  comparison: string
  isEnabled: boolean
  lastFiredAt?: string | null
  lastMetricValue?: number | null
  fireCount?: number
}

type FiringRow = {
  id: number
  metricKey: string
  metricValue: number
  thresholdValue: number
  comparison: string
  createdAt: string
}

function comparisonSymbol(value: string): string {
  return COMPARISONS.find((item) => item.value === value)?.symbol ?? value
}

export function AlertsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INSIGHTS_WRITE)
  const { rows, loading, refresh } = useMountOnceList<AlertRow>(
    () => listAlerts<AlertRow>(),
    "alerts"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [metricKey, setMetricKey] = useState("usage_count")
  const [thresholdText, setThresholdText] = useState("100")
  const [comparison, setComparison] = useState("gte")
  const [enabled, setEnabled] = useState(true)
  const [evaluating, setEvaluating] = useState(false)
  const [firings, setFirings] = useState<FiringRow[]>([])
  const [firingsLoading, setFiringsLoading] = useState(false)

  async function onEvaluate() {
    setEvaluating(true)
    try {
      const response = await evaluateAlerts<{ checked: number; fired: number }>()
      if (handleApiErrorResponse(response, "Failed to evaluate alerts")) return
      toast.success(
        `Checked ${response.data?.checked ?? 0}; fired ${response.data?.fired ?? 0}`
      )
      await refresh()
      await loadFirings()
    } catch (error) {
      logger.forMethod("onEvaluate").error("failed", error as Error)
      toast.error("Failed to evaluate alerts")
    } finally {
      setEvaluating(false)
    }
  }

  async function loadFirings() {
    setFiringsLoading(true)
    try {
      const response = await listAlertFirings<FiringRow>()
      if (handleApiErrorResponse(response, "Failed to load firings")) return
      if (response.status === "success") setFirings(response.data || [])
    } finally {
      setFiringsLoading(false)
    }
  }

  function openCreate() {
    setEditingId(null)
    setName("")
    setDescription("")
    setMetricKey("usage_count")
    setThresholdText("100")
    setComparison("gte")
    setEnabled(true)
    setOpen(true)
  }

  function openEdit(row: AlertRow) {
    setEditingId(row.id)
    setName(row.name)
    setDescription(row.description ?? "")
    setMetricKey(row.metricKey)
    setThresholdText(String(row.thresholdValue))
    setComparison(row.comparison)
    setEnabled(row.isEnabled)
    setOpen(true)
  }

  const thresholdValue = Number(thresholdText)
  const thresholdValid = thresholdText.trim() !== "" && Number.isInteger(thresholdValue)
  const isValid = Boolean(name.trim() && metricKey.trim() && thresholdValid)

  async function onSave() {
    if (!isValid) {
      toast.error("Name, metric key and an integer threshold are required")
      return
    }
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the field.
        description: editingId ? description.trim() : description.trim() || null,
        metricKey: metricKey.trim(),
        thresholdValue,
        comparison,
        isEnabled: enabled,
      }
      const response = editingId
        ? await updateAlert(editingId, payload)
        : await createAlert(payload)
      if (handleApiErrorResponse(response, "Failed to save alert")) return
      toast.success(editingId ? "Alert updated" : "Alert created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onToggle(row: AlertRow, next: boolean) {
    try {
      const response = await updateAlert(row.id, { isEnabled: next })
      if (handleApiErrorResponse(response, "Failed to update alert")) return
      await refresh()
    } catch (error) {
      logger.forMethod("onToggle").error("Toggle failed", error as Error)
      toast.error("Failed to update alert")
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteAlert(id)
      if (handleApiErrorResponse(response, "Failed to delete alert")) return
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
          <h2 className="text-3xl font-bold tracking-tight">Alerts</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Alert rules over intelligence usage metrics.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canWrite ? (
            <Button variant="outline" onClick={() => void onEvaluate()} disabled={evaluating}>
              {evaluating ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-2 h-4 w-4" />
              )}
              Evaluate now
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void loadFirings()} disabled={firingsLoading}>
            {firingsLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Firings
          </Button>
          {canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New alert
            </Button>
          ) : null}
        </div>
      </div>

      {firings.length ? (
        <div className="rounded-md border p-4">
          <div className="text-sm font-medium mb-2">Recent firings</div>
          <ul className="divide-y text-sm">
            {firings.slice(0, 10).map((firing) => (
              <li key={firing.id} className="flex justify-between gap-4 py-2">
                <span>
                  {firing.metricKey} {firing.metricValue} {firing.comparison}{" "}
                  {firing.thresholdValue}
                </span>
                <span className="text-muted-foreground">
                  {new Date(firing.createdAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No alert rules yet.</p>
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
                  {row.metricKey} {comparisonSymbol(row.comparison)} {row.thresholdValue}
                </div>
                {row.description ? (
                  <div className="text-xs text-muted-foreground line-clamp-2">
                    {row.description}
                  </div>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  <Switch
                    checked={row.isEnabled}
                    aria-label={`Toggle ${row.name}`}
                    onCheckedChange={(next) => void onToggle(row, next)}
                  />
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
            <DialogTitle>{editingId ? "Edit alert" : "New alert"}</DialogTitle>
            <DialogDescription>
              Fires when the metric compares to the threshold using the chosen operator.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="alert-name">Name</Label>
              <Input
                id="alert-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="alert-description">Description</Label>
              <Textarea
                id="alert-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="alert-metric">Metric key</Label>
              <Input
                id="alert-metric"
                list="alert-metric-suggestions"
                value={metricKey}
                maxLength={64}
                onChange={(event) => setMetricKey(event.target.value)}
              />
              <datalist id="alert-metric-suggestions">
                {METRIC_SUGGESTIONS.map((metric) => (
                  <option key={metric} value={metric} />
                ))}
              </datalist>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="alert-comparison">Comparator</Label>
                <Select value={comparison} onValueChange={setComparison}>
                  <SelectTrigger id="alert-comparison">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COMPARISONS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="alert-threshold">Threshold</Label>
                <Input
                  id="alert-threshold"
                  type="number"
                  step={1}
                  value={thresholdText}
                  onChange={(event) => setThresholdText(event.target.value)}
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Switch id="alert-enabled" checked={enabled} onCheckedChange={setEnabled} />
              <Label htmlFor="alert-enabled">Enabled</Label>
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
