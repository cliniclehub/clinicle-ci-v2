"use client"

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
import { createItem, deleteItem, listItems } from "@/lib/actions/agents/agents-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_AGENTS_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Plus, Settings2, Trash2 } from "lucide-react"
import Link from "next/link"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("AgentsPage")

type AgentRow = {
  id: string
  name: string
  title?: string | null
  description?: string | null
  modelChoice?: string
  approvalLevel?: string
  isActive?: boolean
}

export function AgentsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_AGENTS_WRITE)
  const [loading, setLoading] = useState(true)
  const [rows, setRows] = useState<AgentRow[]>([])
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const response = await listItems<AgentRow>()
      if (handleApiErrorResponse(response, "Failed to load agents")) return
      if (response.status === "success") {
        setRows(response.data || [])
      }
    } catch (error) {
      logger.forMethod("refresh").error("Failed to load agents", error as Error)
      toast.error("Failed to load agents")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void refresh()
  }, [refresh])

  async function onCreate() {
    if (!name.trim()) {
      toast.error("Name is required")
      return
    }
    setSaving(true)
    try {
      const response = await createItem({
        name: name.trim(),
        description: description.trim() || null,
        instructions: "",
        soul: "",
        modelChoice: "platform-default",
        approvalLevel: "ask",
      })
      if (handleApiErrorResponse(response, "Failed to create agent")) return
      toast.success("Agent created")
      setOpen(false)
      setName("")
      setDescription("")
      await refresh()
    } catch (error) {
      logger.forMethod("onCreate").error("Create failed", error as Error)
      toast.error("Create failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteItem(id)
      if (handleApiErrorResponse(response, "Failed to delete")) return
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
          <h2 className="text-3xl font-bold tracking-tight">Agents</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Configure identity, soul, model, approvals, tools, and knowledge for each agent.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => setOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            New agent
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No agents yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-center justify-between gap-4 p-4">
              <div>
                <div className="font-medium">{row.name}</div>
                <div className="text-sm text-muted-foreground">
                  {[row.title, row.modelChoice, row.approvalLevel]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                {row.description ? (
                  <div className="text-xs text-muted-foreground mt-1 line-clamp-2">
                    {row.description}
                  </div>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="icon" asChild>
                  <Link href={`/agents/${row.id}`} aria-label={`Configure ${row.name}`}>
                    <Settings2 className="h-4 w-4" />
                  </Link>
                </Button>
                {canWrite ? (
                  <Button variant="ghost" size="icon" onClick={() => void onDelete(row.id)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create agent</DialogTitle>
            <DialogDescription>
              Create a record, then open settings for full configuration.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="agent-name">Name</Label>
              <Input
                id="agent-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="agent-description">Description</Label>
              <Textarea
                id="agent-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <FormFooter
              onCancel={() => setOpen(false)}
              onSave={() => void onCreate()}
              saveLabel="Create"
              isSaving={saving}
              isDirty={Boolean(name.trim())}
              isValid={Boolean(name.trim())}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
