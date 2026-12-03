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
import {
  createSession,
  deleteSession,
  getSessionStatus,
  listSessionArtifacts,
  listSessions,
  sessionArtifactDownloadUrl,
  startSession,
  stopSession,
} from "@/lib/actions/computer/computer-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Download, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("ComputerPage")

type SessionRow = {
  id: string
  label: string
  sessionType: string
  status: string
  engine?: string
  currentUrl?: string | null
  currentTitle?: string | null
  stepCount?: number
  lastError?: string | null
  profileId?: string | null
  createdAt: string
}

type SessionStatus = {
  sessionId: string
  status: string
  live: boolean
  engine: string
  currentUrl?: string | null
  currentTitle?: string | null
  stepCount: number
  actionsRemaining?: number | null
  lastActionAt?: string | null
  lastError?: string | null
  browserFeatureEnabled: boolean
}

type ArtifactRow = {
  id: string
  kind: string
  name: string
  mimeType: string
  sizeBytes: number
  stepIndex: number
  createdAt: string
}

export function ComputerPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<SessionRow>(
    () => listSessions<SessionRow>(),
    "sessions"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [label, setLabel] = useState("")
  const [sessionType, setSessionType] = useState("browser")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [status, setStatus] = useState<SessionStatus | null>(null)
  const [artifacts, setArtifacts] = useState<ArtifactRow[]>([])
  const [detailLoading, setDetailLoading] = useState(false)

  const isValid = Boolean(label.trim())

  const loadDetail = useCallback(async (sessionId: string) => {
    setDetailLoading(true)
    try {
      const [statusRes, artifactsRes] = await Promise.all([
        getSessionStatus<SessionStatus>(sessionId),
        listSessionArtifacts<ArtifactRow>(sessionId),
      ])
      if (!handleApiErrorResponse(statusRes, "Failed to load session status")) {
        if (statusRes.status === "success") setStatus(statusRes.data)
      }
      if (!handleApiErrorResponse(artifactsRes, "Failed to load evidence")) {
        if (artifactsRes.status === "success") setArtifacts(artifactsRes.data ?? [])
      }
    } catch (error) {
      logger.forMethod("loadDetail").error("Detail load failed", error as Error)
      toast.error("Failed to load session detail")
    } finally {
      setDetailLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!selectedId) {
      setStatus(null)
      setArtifacts([])
      return
    }
    void loadDetail(selectedId)
    const timer = window.setInterval(() => {
      void loadDetail(selectedId)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [selectedId, loadDetail])

  function openCreate() {
    setLabel("")
    setSessionType("browser")
    setOpen(true)
  }

  async function onSave() {
    if (!isValid) {
      toast.error("Label is required")
      return
    }
    setSaving(true)
    try {
      const response = await createSession({ label: label.trim(), sessionType })
      if (handleApiErrorResponse(response, "Failed to create session")) return
      toast.success("Session created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Create failed", error as Error)
      toast.error("Create failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteSession(id)
      if (handleApiErrorResponse(response, "Failed to delete session")) return
      toast.success("Deleted")
      if (selectedId === id) setSelectedId(null)
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function onStart(id: string) {
    try {
      const response = await startSession(id, {})
      if (handleApiErrorResponse(response, "Failed to start session")) return
      toast.success("Session started")
      await refresh()
      if (selectedId === id) await loadDetail(id)
    } catch (error) {
      logger.forMethod("onStart").error("Start failed", error as Error)
      toast.error("Start failed")
    }
  }

  async function onStop(id: string) {
    try {
      const response = await stopSession(id)
      if (handleApiErrorResponse(response, "Failed to stop session")) return
      toast.success("Session stopped")
      await refresh()
      if (selectedId === id) await loadDetail(id)
    } catch (error) {
      logger.forMethod("onStop").error("Stop failed", error as Error)
      toast.error("Stop failed")
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Computer</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Browser and computer-use sessions. Playwright is gated by{" "}
            <code className="text-xs">INTELLIGENCE_BROWSER_ENABLED</code> and a desktop profile in
            Intelligence Settings. Evidence (screenshots / extracted text) appears below when a session
            is selected.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New session
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No sessions yet.</p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="computer-sessions">
          {rows.map((row) => {
            const selected = selectedId === row.id
            return (
              <li
                key={row.id}
                className={`flex items-center justify-between gap-4 p-4 ${selected ? "bg-muted/40" : ""}`}
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 space-y-1 text-left"
                  onClick={() => setSelectedId(row.id)}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{row.label}</span>
                    <Badge variant="outline">{row.sessionType}</Badge>
                    <Badge variant="secondary">{row.status}</Badge>
                    {row.engine && row.engine !== "none" ? (
                      <Badge variant="outline">{row.engine}</Badge>
                    ) : null}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Created {new Date(row.createdAt).toLocaleString()}
                    {row.stepCount ? ` · ${row.stepCount} step(s)` : ""}
                    {row.currentUrl ? ` · ${row.currentUrl}` : ""}
                  </div>
                  {row.lastError ? <div className="text-xs text-destructive">{row.lastError}</div> : null}
                </button>
                {canWrite ? (
                  <div className="flex items-center gap-1">
                    {row.status === "running" ? (
                      <Button size="sm" variant="outline" onClick={() => void onStop(row.id)}>
                        Stop
                      </Button>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => void onStart(row.id)}>
                        Start
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${row.label}`}
                      onClick={() => void onDelete(row.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {selectedId ? (
        <section className="space-y-3 rounded-md border p-4" data-testid="computer-session-detail">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-lg font-semibold">Live status & evidence</h3>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void loadDetail(selectedId)}
              aria-label="Refresh session detail"
            >
              <RefreshCw className={`mr-1 h-4 w-4 ${detailLoading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
          {status ? (
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Status</dt>
                <dd className="flex items-center gap-2">
                  <Badge variant="secondary">{status.status}</Badge>
                  <Badge variant={status.live ? "default" : "outline"}>{status.live ? "live" : "not live"}</Badge>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Engine</dt>
                <dd>{status.engine}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Browser feature flag</dt>
                <dd>{status.browserFeatureEnabled ? "enabled" : "disabled"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Steps / remaining</dt>
                <dd>
                  {status.stepCount}
                  {status.actionsRemaining != null ? ` · ${status.actionsRemaining} actions left` : ""}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-muted-foreground">Current page</dt>
                <dd className="truncate">{status.currentTitle || "—"} · {status.currentUrl || "—"}</dd>
              </div>
              {status.lastError ? (
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">Last error</dt>
                  <dd className="text-destructive">{status.lastError}</dd>
                </div>
              ) : null}
            </dl>
          ) : detailLoading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading status…
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No status yet.</p>
          )}

          <div className="space-y-2">
            <h4 className="font-medium">Evidence artifacts</h4>
            {artifacts.length === 0 ? (
              <p className="text-sm text-muted-foreground">No screenshots or extracted text yet.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {artifacts.map((artifact) => (
                  <li key={artifact.id} className="flex items-start justify-between gap-3 p-3 text-sm">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{artifact.name}</span>
                        <Badge variant="outline">{artifact.kind}</Badge>
                      </div>
                      <div className="text-xs text-muted-foreground">
                        step {artifact.stepIndex} · {artifact.mimeType} · {artifact.sizeBytes} bytes ·{" "}
                        {new Date(artifact.createdAt).toLocaleString()}
                      </div>
                    </div>
                    {selectedId ? (
                      <Button variant="outline" size="sm" asChild>
                        <a
                          href={sessionArtifactDownloadUrl(selectedId, artifact.id)}
                          download={artifact.name}
                        >
                          <Download className="mr-1 h-3.5 w-3.5" />
                          Download
                        </a>
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ) : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New session</DialogTitle>
            <DialogDescription>
              Creates a session record. Use Start to launch Playwright when the browser feature flag and a
              desktop profile are configured in Intelligence Settings.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="session-label">Label</Label>
              <Input
                id="session-label"
                value={label}
                maxLength={255}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="session-type">Session type</Label>
              <Select value={sessionType} onValueChange={setSessionType}>
                <SelectTrigger id="session-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="browser">Browser</SelectItem>
                  <SelectItem value="computer">Computer</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel="Create"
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
