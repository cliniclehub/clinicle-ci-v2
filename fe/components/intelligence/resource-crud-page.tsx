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
import type { ApiResponse } from "@/lib/types/api-response-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Plus, Trash2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

export type ResourceRow = {
  id: string
  title: string
  subtitle?: string | null
  meta?: string | null
}

type ResourceCrudPageProps = {
  title: string
  description: string
  canWrite: boolean
  list: () => Promise<ApiResponse<Record<string, unknown>[]>>
  create: (data: Record<string, unknown>) => Promise<ApiResponse<unknown>>
  remove?: (id: string) => Promise<ApiResponse<null>>
  mapRow: (row: Record<string, unknown>) => ResourceRow
  buildCreatePayload: (input: {
    title: string
    description: string
  }) => Record<string, unknown>
  createLabels?: { title: string; description: string; submit: string }
}

type ResourceCrudGlobal = {
  __resourceCrudInflight?: Map<string, Promise<ResourceRow[]>>
  __resourceCrudCache?: Map<string, ResourceRow[]>
}

// Survive Fast Refresh + server-action remounts (plain module vars reset on HMR).
const resourceCrudGlobal = globalThis as typeof globalThis & ResourceCrudGlobal
const inflightByTitle =
  resourceCrudGlobal.__resourceCrudInflight ??
  (resourceCrudGlobal.__resourceCrudInflight = new Map())
const cacheByTitle =
  resourceCrudGlobal.__resourceCrudCache ??
  (resourceCrudGlobal.__resourceCrudCache = new Map())

export function ResourceCrudPage({
  title,
  description,
  canWrite,
  list,
  create,
  remove,
  mapRow,
  buildCreatePayload,
  createLabels = {
    title: "Name",
    description: "Description",
    submit: "Create",
  },
}: ResourceCrudPageProps) {
  const listRef = useRef(list)
  const createRef = useRef(create)
  const removeRef = useRef(remove)
  const mapRowRef = useRef(mapRow)
  const buildCreatePayloadRef = useRef(buildCreatePayload)
  listRef.current = list
  createRef.current = create
  removeRef.current = remove
  mapRowRef.current = mapRow
  buildCreatePayloadRef.current = buildCreatePayload

  const cached = cacheByTitle.get(title)
  const [loading, setLoading] = useState(cached === undefined)
  const [rows, setRows] = useState<ResourceRow[]>(cached ?? [])
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState("")
  const [details, setDetails] = useState("")

  async function fetchRows(force: boolean): Promise<ResourceRow[]> {
    if (!force) {
      const hit = cacheByTitle.get(title)
      if (hit) return hit
      const inflight = inflightByTitle.get(title)
      if (inflight) return inflight
    }

    const request = (async () => {
      const response = await listRef.current()
      if (handleApiErrorResponse(response, `Failed to load ${title}`)) {
        return cacheByTitle.get(title) ?? []
      }
      if (response.status !== "success") {
        return cacheByTitle.get(title) ?? []
      }
      const mapped = (response.data || []).map((row) => mapRowRef.current(row))
      cacheByTitle.set(title, mapped)
      return mapped
    })()

    inflightByTitle.set(title, request)
    try {
      return await request
    } finally {
      if (inflightByTitle.get(title) === request) {
        inflightByTitle.delete(title)
      }
    }
  }

  useEffect(() => {
    const existing = cacheByTitle.get(title)
    if (existing) {
      setRows(existing)
      setLoading(false)
      return
    }

    let cancelled = false
    void (async () => {
      try {
        const nextRows = await fetchRows(false)
        if (!cancelled) {
          setRows(nextRows)
        }
      } catch (error) {
        if (!cancelled) {
          createClientLogger(`Intelligence:${title}`, "mount").error(
            `Failed to load ${title}`,
            error as Error
          )
          toast.error(`Failed to load ${title}`)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
    // Intentionally mount-once per title. list/mapRow are read from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title])

  async function onCreate() {
    if (!name.trim()) {
      toast.error(`${createLabels.title} is required`)
      return
    }
    setSaving(true)
    try {
      const response = await createRef.current(
        buildCreatePayloadRef.current({
          title: name.trim(),
          description: details.trim(),
        })
      )
      if (handleApiErrorResponse(response, `Failed to create ${title}`)) return
      toast.success("Created")
      setOpen(false)
      setName("")
      setDetails("")
      cacheByTitle.delete(title)
      setLoading(true)
      const nextRows = await fetchRows(true)
      setRows(nextRows)
    } catch (error) {
      createClientLogger(`Intelligence:${title}`, "onCreate").error(
        "Create failed",
        error as Error
      )
      toast.error("Create failed")
    } finally {
      setLoading(false)
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    if (!removeRef.current) return
    try {
      const response = await removeRef.current(id)
      if (handleApiErrorResponse(response, `Failed to delete`)) return
      toast.success("Deleted")
      cacheByTitle.delete(title)
      setLoading(true)
      const nextRows = await fetchRows(true)
      setRows(nextRows)
    } catch (error) {
      createClientLogger(`Intelligence:${title}`, "onDelete").error(
        "Delete failed",
        error as Error
      )
      toast.error("Delete failed")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">{title}</h2>
          <p className="text-sm text-muted-foreground mt-1">{description}</p>
        </div>
        {canWrite ? (
          <Button onClick={() => setOpen(true)}>
            <Plus className="mr-2 h-4 w-4" />
            New
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No records yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-center justify-between gap-4 p-4">
              <div>
                <div className="font-medium">{row.title}</div>
                {row.subtitle ? (
                  <div className="text-sm text-muted-foreground">{row.subtitle}</div>
                ) : null}
                {row.meta ? (
                  <div className="text-xs text-muted-foreground mt-1">{row.meta}</div>
                ) : null}
              </div>
              {canWrite && remove ? (
                <Button variant="ghost" size="icon" onClick={() => void onDelete(row.id)}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="resource-title">{createLabels.title}</Label>
              <Input
                id="resource-title"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="resource-description">{createLabels.description}</Label>
              <Textarea
                id="resource-description"
                value={details}
                onChange={(event) => setDetails(event.target.value)}
              />
            </div>
            <FormFooter
              onCancel={() => setOpen(false)}
              onSave={() => void onCreate()}
              saveLabel={createLabels.submit}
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
