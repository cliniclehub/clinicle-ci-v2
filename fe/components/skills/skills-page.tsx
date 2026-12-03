"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import type { ApiResponse } from "@/lib/types/api-response-schema"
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
import { Textarea } from "@/components/ui/textarea"
import {
  approveSkill,
  archiveSkill,
  createSkill,
  deleteSkill,
  importSkillMarkdown,
  listSkills,
  rejectSkill,
  submitSkill,
  updateSkill,
} from "@/lib/actions/skills/skills-actions"
import { useRoles } from "@/lib/contexts/role-context"
import {
  ORG_AGENTS_WRITE,
  ORG_INTELLIGENCE_WRITE,
  hasPermission,
} from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("SkillsPage")

type SkillRow = {
  id: string
  slug: string
  name: string
  description?: string | null
  content?: string
  status: string
  source?: string
  version?: number
}

export function SkillsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const canReview = hasPermission(permissions, ORG_AGENTS_WRITE)
  const { rows, loading, refresh } = useMountOnceList<SkillRow>(() => listSkills<SkillRow>(), "skills")
  const [open, setOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [content, setContent] = useState("")
  const [markdown, setMarkdown] = useState("")

  function openCreate() {
    setEditingId(null)
    setName("")
    setDescription("")
    setContent("")
    setOpen(true)
  }

  function openEdit(row: SkillRow) {
    setEditingId(row.id)
    setName(row.name)
    setDescription(row.description || "")
    setContent(row.content || "")
    setOpen(true)
  }

  const isValid = Boolean(name.trim())

  async function onSave() {
    if (!canWrite || !isValid) return
    setSaving(true)
    try {
      const payload = {
        name: name.trim(),
        description: description.trim() || null,
        content,
      }
      const response = editingId
        ? await updateSkill(editingId, payload)
        : await createSkill(payload)
      if (handleApiErrorResponse(response, "Failed to save skill")) return
      toast.success(editingId ? "Skill updated" : "Skill created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onImport() {
    if (!canWrite || !markdown.trim()) return
    setSaving(true)
    try {
      const response = await importSkillMarkdown({ markdown })
      if (handleApiErrorResponse(response, "Failed to import skill")) return
      toast.success("Skill imported as draft")
      setImportOpen(false)
      setMarkdown("")
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    if (!canWrite) return
    const response = await deleteSkill(id)
    if (handleApiErrorResponse(response, "Failed to delete skill")) return
    toast.success("Deleted")
    await refresh()
  }

  async function runAction(
    action: () => Promise<ApiResponse<unknown>>,
    okMessage: string,
    failMessage: string
  ) {
    const response = await action()
    if (handleApiErrorResponse(response, failMessage)) return
    toast.success(okMessage)
    await refresh()
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Skills</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Hosted skill library with staged review before agents can use a procedure.
          </p>
        </div>
        {canWrite ? (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setImportOpen(true)}>
              Import markdown
            </Button>
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New skill
            </Button>
          </div>
        ) : null}
      </div>

      <div className="rounded-md border">
        {loading ? (
          <div className="p-4 text-sm text-muted-foreground flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading…
          </div>
        ) : rows.length === 0 ? (
          <div className="p-4 text-sm text-muted-foreground">No skills yet.</div>
        ) : (
          <ul className="divide-y">
            {rows.map((row) => (
              <li key={row.id} className="p-4 flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium">{row.name}</span>
                    <Badge variant="secondary">{row.status}</Badge>
                    <span className="text-xs text-muted-foreground font-mono">{row.slug}</span>
                  </div>
                  {row.description ? (
                    <p className="text-sm text-muted-foreground">{row.description}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-1">
                  {canWrite && row.status === "draft" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void runAction(
                          () => submitSkill(row.id),
                          "Submitted for review",
                          "Submit failed"
                        )
                      }
                    >
                      Submit
                    </Button>
                  ) : null}
                  {canReview && row.status === "in_review" ? (
                    <>
                      <Button
                        size="sm"
                        onClick={() =>
                          void runAction(
                            () => approveSkill(row.id),
                            "Approved",
                            "Approve failed"
                          )
                        }
                      >
                        Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void runAction(
                            () => rejectSkill(row.id, "Rejected from skills UI"),
                            "Rejected",
                            "Reject failed"
                          )
                        }
                      >
                        Reject
                      </Button>
                    </>
                  ) : null}
                  {canReview && row.status === "approved" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void runAction(
                          () => archiveSkill(row.id),
                          "Archived",
                          "Archive failed"
                        )
                      }
                    >
                      Archive
                    </Button>
                  ) : null}
                  {canWrite ? (
                    <>
                      <Button size="sm" variant="ghost" onClick={() => openEdit(row)}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void onDelete(row.id)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit skill" : "New skill"}</DialogTitle>
            <DialogDescription>
              Skills are staged as drafts until an admin approves them for agents.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Name</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Description</Label>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Content</Label>
              <Textarea
                className="min-h-[220px] font-mono text-sm"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </div>
          </div>
          <FormFooter
            sticky={false}
            onCancel={() => setOpen(false)}
            onSave={() => void onSave()}
            saveLabel={editingId ? "Save" : "Create"}
            isSaving={saving}
            isDirty={isValid && canWrite}
            isValid={isValid && canWrite}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Import SKILL.md</DialogTitle>
            <DialogDescription>
              Optional frontmatter with name/description, then the procedure body.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            className="min-h-[260px] font-mono text-sm"
            value={markdown}
            onChange={(e) => setMarkdown(e.target.value)}
            placeholder={"---\nname: Example\ndescription: How to…\n---\n\n# Steps\n…"}
          />
          <FormFooter
            sticky={false}
            onCancel={() => setImportOpen(false)}
            onSave={() => void onImport()}
            saveLabel="Import"
            isSaving={saving}
            isDirty={Boolean(markdown.trim()) && canWrite}
            isValid={Boolean(markdown.trim()) && canWrite}
          />
        </DialogContent>
      </Dialog>
    </div>
  )
}
