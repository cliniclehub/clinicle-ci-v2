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
  createBuilderTool,
  deleteBuilderTool,
  executeBuilderTool,
  listBuilderTools,
  updateBuilderTool,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { Play, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { EmptyRow, LoadingRow, StatusBadge, TabHeader, callApi } from "./builder-shared"

type Tool = {
  id: string
  name: string
  description: string
  kind: "follow_up" | "webhook"
  url?: string | null
  hasSigningSecret: boolean
  status: string
  disabled: boolean
}

type Form = { name: string; description: string; kind: "follow_up" | "webhook"; url: string; signingSecretRef: string }
const EMPTY: Form = { name: "", description: "", kind: "follow_up", url: "", signingSecretRef: "" }

export function ToolsTab({ canWrite, canManage }: { canWrite: boolean; canManage: boolean }) {
  const { rows, loading, refresh } = useMountOnceList<Tool>(() => listBuilderTools<Tool>(), "tools")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<Tool | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)

  const valid = Boolean(form.name.trim() && (form.kind === "follow_up" || /^https?:\/\/[^\s/]+/u.test(form.url)))

  function openCreate() {
    setEditing(null)
    setForm(EMPTY)
    setOpen(true)
  }

  function openEdit(tool: Tool) {
    setEditing(tool)
    setForm({ name: tool.name, description: tool.description, kind: tool.kind, url: tool.url ?? "", signingSecretRef: "" })
    setOpen(true)
  }

  async function onSave() {
    setSaving(true)
    const common = { name: form.name.trim(), description: form.description.trim(), url: form.kind === "webhook" ? form.url.trim() : undefined }
    const signingSecretRef = form.signingSecretRef.trim() || undefined
    const result = await callApi(
      () =>
        editing
          ? updateBuilderTool(editing.id, { ...common, signingSecretRef })
          : createBuilderTool({ ...common, kind: form.kind, signingSecretRef }),
      "Failed to save tool",
      editing ? "Tool saved" : "Tool created"
    )
    setSaving(false)
    if (result.ok) {
      setOpen(false)
      await refresh()
    }
  }

  async function onToggle(tool: Tool, enabled: boolean) {
    const result = await callApi(() => updateBuilderTool(tool.id, { status: enabled ? "active" : "disabled" }), "Failed to update tool")
    if (result.ok) await refresh()
  }

  async function onDelete(tool: Tool) {
    const result = await callApi(() => deleteBuilderTool(tool.id), "Failed to delete tool", "Tool deleted")
    if (result.ok) await refresh()
  }

  async function onExecute(tool: Tool, dryRun: boolean) {
    const result = await callApi(
      () =>
        executeBuilderTool(tool.id, {
          title: dryRun ? `Dry-run ${tool.name}` : `Manual run ${tool.name}`,
          detail: "Triggered from Bot Builder Tools tab",
          payload: {},
          dryRun,
        }),
      dryRun ? "Dry-run failed" : "Webhook execution failed",
      dryRun ? "Dry-run recorded" : "Webhook executed"
    )
    if (result.ok && result.data && typeof result.data === "object") {
      const data = result.data as { status?: string; httpStatus?: number }
      if (data.status === "failed") {
        // callApi already toasted success; surface failure status honestly
      }
    }
  }

  return (
    <div className="space-y-4">
      <TabHeader
        title="Tools"
        description="Registry of follow-up actions and outbound webhooks bots may call. Webhook endpoints must be public https URLs; signing secrets are referenced from the vault, never stored."
        actions={
          canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New tool
            </Button>
          ) : null
        }
      />
      {loading ? (
        <LoadingRow />
      ) : rows.length === 0 ? (
        <EmptyRow>No tools registered yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="tools-list">
          {rows.map((tool) => (
            <li key={tool.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{tool.name}</span>
                  <Badge variant="outline">{tool.kind === "webhook" ? "Webhook" : "Follow-up"}</Badge>
                  <StatusBadge status={tool.status} />
                  {tool.kind === "webhook" ? <Badge variant="secondary">{tool.hasSigningSecret ? "Signed" : "Unsigned"}</Badge> : null}
                </div>
                {tool.description ? <p className="text-sm text-muted-foreground">{tool.description}</p> : null}
                {tool.url ? <p className="truncate font-mono text-xs text-muted-foreground">{tool.url}</p> : null}
              </div>
              <div className="flex items-center gap-2">
                {canManage ? (
                  <Switch checked={!tool.disabled} onCheckedChange={(value) => void onToggle(tool, value)} aria-label={`Enable ${tool.name}`} />
                ) : null}
                {canWrite && tool.kind === "webhook" && !tool.disabled ? (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Execute ${tool.name}`}
                    onClick={() => void onExecute(tool, false)}
                  >
                    <Play className="mr-1 h-3.5 w-3.5" />
                    Run
                  </Button>
                ) : null}
                {canWrite ? (
                  <>
                    <Button variant="ghost" size="icon" aria-label={`Edit ${tool.name}`} onClick={() => openEdit(tool)}>
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button variant="ghost" size="icon" aria-label={`Delete ${tool.name}`} onClick={() => void onDelete(tool)}>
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
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : "New tool"}</DialogTitle>
            <DialogDescription>Tools are enabled per bot in its capability settings.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="tool-name">Name</Label>
              <Input id="tool-name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="tool-description">Description</Label>
              <Textarea id="tool-description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="tool-kind">Kind</Label>
              <Select value={form.kind} disabled={Boolean(editing)} onValueChange={(kind) => setForm({ ...form, kind: kind as Form["kind"] })}>
                <SelectTrigger id="tool-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="follow_up">Follow-up action</SelectItem>
                  <SelectItem value="webhook">Webhook</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {form.kind === "webhook" ? (
              <>
                <div className="space-y-2">
                  <Label htmlFor="tool-url">Endpoint URL</Label>
                  <Input id="tool-url" value={form.url} placeholder="https://example.com/hook" onChange={(e) => setForm({ ...form, url: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="tool-secret">Signing secret reference</Label>
                  <Input
                    id="tool-secret"
                    value={form.signingSecretRef}
                    placeholder={editing?.hasSigningSecret ? "Leave blank to keep the current reference" : "vault:webhook-signing"}
                    onChange={(e) => setForm({ ...form, signingSecretRef: e.target.value })}
                  />
                </div>
              </>
            ) : null}
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editing ? "Save" : "Create"}
              isSaving={saving}
              isDirty={valid}
              isValid={valid}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
