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
  createBuilderTemplate,
  listBuilderTemplates,
  updateBuilderTemplate,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { Archive, Pencil, Plus } from "lucide-react"
import { useState } from "react"
import { BOT_TYPE_LABELS, EmptyRow, LoadingRow, StatusBadge, TabHeader, callApi, parseJsonObject } from "./builder-shared"

type Template = { id: string; name: string; description: string; botType: string; config: Record<string, unknown>; status: string }
type Form = { name: string; description: string; botType: string; config: string }
const EMPTY: Form = { name: "", description: "", botType: "custom", config: "" }

export function TemplatesTab({ canManage }: { canManage: boolean }) {
  const { rows, loading, refresh } = useMountOnceList<Template>(() => listBuilderTemplates<Template>(true), "templates")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<Template | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)

  const config = form.config.trim() ? parseJsonObject(form.config) : undefined
  const valid = Boolean(form.name.trim() && config !== null)

  function openCreate() {
    setEditing(null)
    setForm(EMPTY)
    setOpen(true)
  }

  function openEdit(template: Template) {
    setEditing(template)
    setForm({ name: template.name, description: template.description, botType: template.botType, config: JSON.stringify(template.config, null, 2) })
    setOpen(true)
  }

  async function onSave() {
    setSaving(true)
    const body = { name: form.name.trim(), description: form.description.trim(), ...(config ? { config } : {}) }
    const result = await callApi(
      () => (editing ? updateBuilderTemplate(editing.id, body) : createBuilderTemplate({ ...body, botType: form.botType })),
      "Failed to save template",
      editing ? "Template saved" : "Template created"
    )
    setSaving(false)
    if (result.ok) {
      setOpen(false)
      await refresh()
    }
  }

  async function onArchive(template: Template) {
    const result = await callApi(() => updateBuilderTemplate(template.id, { status: "archived" }), "Failed to archive template", "Template archived")
    if (result.ok) await refresh()
  }

  async function onRestore(template: Template) {
    const result = await callApi(() => updateBuilderTemplate(template.id, { status: "active" }), "Failed to restore template", "Template restored")
    if (result.ok) await refresh()
  }

  return (
    <div className="space-y-4">
      <TabHeader
        title="Templates"
        description="Reusable starting configurations. A new bot can start from a template; leave the configuration blank to use the bot type defaults."
        actions={
          canManage ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New template
            </Button>
          ) : null
        }
      />
      {loading ? (
        <LoadingRow />
      ) : rows.length === 0 ? (
        <EmptyRow>No templates yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="templates-list">
          {rows.map((template) => (
            <li key={template.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{template.name}</span>
                  <Badge variant="outline">{BOT_TYPE_LABELS[template.botType] ?? template.botType}</Badge>
                  <StatusBadge status={template.status} />
                </div>
                {template.description ? <p className="text-sm text-muted-foreground">{template.description}</p> : null}
              </div>
              {canManage ? (
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="icon" aria-label={`Edit ${template.name}`} onClick={() => openEdit(template)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  {template.status === "archived" ? (
                    <Button variant="outline" size="sm" onClick={() => void onRestore(template)}>
                      Restore
                    </Button>
                  ) : (
                    <Button variant="ghost" size="icon" aria-label={`Archive ${template.name}`} onClick={() => void onArchive(template)}>
                      <Archive className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : "New template"}</DialogTitle>
            <DialogDescription>The configuration is validated when a bot is published, not when the template is saved.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="template-name">Name</Label>
              <Input id="template-name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="template-description">Description</Label>
              <Textarea id="template-description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="template-type">Bot type</Label>
              <Select value={form.botType} disabled={Boolean(editing)} onValueChange={(botType) => setForm({ ...form, botType })}>
                <SelectTrigger id="template-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(BOT_TYPE_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="template-config">Configuration (JSON, optional)</Label>
              <Textarea
                id="template-config"
                className="min-h-[160px] font-mono text-xs"
                spellCheck={false}
                value={form.config}
                onChange={(e) => setForm({ ...form, config: e.target.value })}
              />
              {config === null ? <p className="text-xs text-destructive">Must be a JSON object.</p> : null}
            </div>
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
