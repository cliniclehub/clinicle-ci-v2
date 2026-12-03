"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  createPublishedApp,
  deletePublishedApp,
  listPublishedApps,
} from "@/lib/actions/published-apps/published-apps-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { Loader2, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type AppRow = {
  id: string
  title: string
  url: string
  source: string
  access: string
  agentName?: string
  status?: string | null
}

export function PublishedAppsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [loading, setLoading] = useState(true)
  const [apps, setApps] = useState<AppRow[]>([])
  const [title, setTitle] = useState("")
  const [url, setUrl] = useState("")
  const [saving, setSaving] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = await listPublishedApps<{ apps: AppRow[] }>()
      if (handleApiErrorResponse(res, "Failed to load published apps")) return
      setApps(res.data?.apps || [])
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
    if (!title.trim()) {
      toast.error("Title is required")
      return
    }
    setSaving(true)
    try {
      const res = await createPublishedApp({ title: title.trim(), url: url.trim() })
      if (handleApiErrorResponse(res, "Failed to create app")) return
      toast.success("Published app added")
      setTitle("")
      setUrl("")
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    const res = await deletePublishedApp(id)
    if (handleApiErrorResponse(res, "Failed to delete app")) return
    toast.success("App removed")
    await refresh()
  }

  if (loading) {
    return (
      <div className="flex h-40 items-center justify-center text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading published apps…
      </div>
    )
  }

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Published apps</h1>
        <p className="text-sm text-muted-foreground">
          Catalog of apps bots published for this organization (hosted registry).
        </p>
      </div>

      {canWrite && (
        <div className="grid max-w-xl gap-3 rounded-lg border p-4">
          <div className="grid gap-2">
            <Label htmlFor="app-title">Title</Label>
            <Input id="app-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="app-url">URL</Label>
            <Input id="app-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
          </div>
          <Button onClick={() => void onCreate()} disabled={saving}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
            Add app
          </Button>
        </div>
      )}

      <div className="space-y-2">
        {apps.length === 0 && (
          <p className="text-sm text-muted-foreground">No published apps yet.</p>
        )}
        {apps.map((app) => (
          <div key={app.id} className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3">
            <div className="min-w-0">
              <div className="font-medium">{app.title}</div>
              <div className="truncate text-xs text-muted-foreground">
                {app.url || "(no url)"} · {app.source} · {app.access}
                {app.agentName ? ` · ${app.agentName}` : ""}
              </div>
            </div>
            {canWrite && (
              <Button variant="ghost" size="icon" onClick={() => void onDelete(app.id)}>
                <Trash2 className="h-4 w-4" />
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
