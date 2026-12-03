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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import {
  createArtifact,
  deleteArtifact,
  listArtifacts,
  updateArtifact,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("BotBuilderArtifactsTab")

// Mirrors be/app/v1/bot_builder/schema.py KINDS and STATUSES.
const KINDS = [
  { value: "bots", label: "Bots" },
  { value: "sql", label: "SQL" },
  { value: "catalog", label: "Catalog" },
  { value: "meaning", label: "Meaning" },
  { value: "tools", label: "Tools" },
  { value: "teams", label: "Teams" },
  { value: "templates", label: "Templates" },
  { value: "policy", label: "Policy" },
] as const

const STATUSES = ["draft", "active", "archived"] as const

type ArtifactRow = {
  id: string
  kind: string
  name: string
  description?: string | null
  payload: Record<string, unknown>
  status: string
}

function parsePayload(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim() || "{}")
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export function ArtifactsTab() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<ArtifactRow>(
    () => listArtifacts<ArtifactRow>(),
    "artifacts"
  )
  const [kind, setKind] = useState<string>(KINDS[0].value)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [status, setStatus] = useState<string>("draft")
  const [payloadText, setPayloadText] = useState("{}")

  const visible = useMemo(() => rows.filter((row) => row.kind === kind), [rows, kind])
  const kindLabel = KINDS.find((k) => k.value === kind)?.label ?? kind

  const payloadValid = parsePayload(payloadText) !== null
  const isValid = Boolean(name.trim()) && payloadValid

  function openCreate() {
    setEditingId(null)
    setName("")
    setDescription("")
    setStatus("draft")
    setPayloadText("{}")
    setOpen(true)
  }

  function openEdit(row: ArtifactRow) {
    setEditingId(row.id)
    setName(row.name)
    setDescription(row.description ?? "")
    setStatus(row.status)
    setPayloadText(JSON.stringify(row.payload ?? {}, null, 2))
    setOpen(true)
  }

  async function onSave() {
    const payload = parsePayload(payloadText)
    if (!name.trim() || payload === null) {
      toast.error("Name is required and payload must be a valid JSON object")
      return
    }
    setSaving(true)
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        // PATCH ignores null, so send "" on edit to allow clearing the description.
        description: editingId ? description.trim() : description.trim() || null,
        status,
        payload,
      }
      const response = editingId
        ? await updateArtifact(editingId, body)
        : await createArtifact({ ...body, kind })
      if (handleApiErrorResponse(response, "Failed to save artifact")) return
      toast.success(editingId ? "Artifact updated" : "Artifact created")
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
      const response = await deleteArtifact(id)
      if (handleApiErrorResponse(response, "Failed to delete artifact")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold">Free-form notes</h3>
          <p className="text-sm text-muted-foreground">
            Generic JSON building blocks kept for compatibility. Prefer the typed tabs for SQL, catalog, meaning, tools,
            teams, templates and policy.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New {kindLabel.toLowerCase()} artifact
          </Button>
        ) : null}
      </div>

      <Tabs value={kind} onValueChange={setKind}>
        <TabsList className="flex-wrap h-auto">
          {KINDS.map((option) => (
            <TabsTrigger key={option.value} value={option.value}>
              {option.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : visible.length === 0 ? (
        <p className="text-sm text-muted-foreground">No {kindLabel.toLowerCase()} artifacts yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {visible.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <Badge variant="secondary">{row.status}</Badge>
                </div>
                {row.description ? (
                  <div className="text-sm text-muted-foreground line-clamp-2">{row.description}</div>
                ) : null}
                <div className="text-xs text-muted-foreground">
                  {Object.keys(row.payload ?? {}).length} payload key(s)
                </div>
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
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
            <DialogTitle>
              {editingId ? "Edit artifact" : `New ${kindLabel.toLowerCase()} artifact`}
            </DialogTitle>
            <DialogDescription>Payload is a free-form JSON object.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="artifact-name">Name</Label>
              <Input
                id="artifact-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="artifact-description">Description</Label>
              <Textarea
                id="artifact-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="artifact-status">Status</Label>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger id="artifact-status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STATUSES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="artifact-payload">Payload (JSON)</Label>
              <Textarea
                id="artifact-payload"
                className="font-mono text-xs min-h-[200px]"
                value={payloadText}
                spellCheck={false}
                onChange={(event) => setPayloadText(event.target.value)}
              />
              {!payloadValid ? (
                <p className="text-xs text-destructive">Must be a valid JSON object.</p>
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
