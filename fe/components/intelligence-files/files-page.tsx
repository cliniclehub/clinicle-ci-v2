"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  browseFiles,
  createFileEntry,
  deleteFileEntry,
} from "@/lib/actions/intelligence-files/intelligence-files-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { Folder, Loader2, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type Entry = {
  id: string
  name: string
  path: string
  folder?: boolean
  contentType?: string | null
  sizeBytes?: number | null
}

type MediaAsset = {
  id: string
  displayName?: string
  mediaType?: string
  sizeBytes?: number | null
  status?: string
}

export function FilesPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [path, setPath] = useState("/")
  const [entries, setEntries] = useState<Entry[]>([])
  const [assets, setAssets] = useState<MediaAsset[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState("")
  const [asFolder, setAsFolder] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async (nextPath = path) => {
    setLoading(true)
    try {
      const res = await browseFiles<{
        path: string
        entries: Entry[]
        mediaAssets: MediaAsset[]
      }>(nextPath)
      if (handleApiErrorResponse(res, "Failed to load files")) return
      setPath(res.data?.path || nextPath)
      setEntries(res.data?.entries || [])
      setAssets(res.data?.mediaAssets || [])
    } finally {
      setLoading(false)
    }
  }, [path])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void refresh("/")
  }, [refresh])

  async function onCreate() {
    if (!name.trim()) {
      toast.error("Name is required")
      return
    }
    const res = await createFileEntry({ name: name.trim(), path, folder: asFolder })
    if (handleApiErrorResponse(res, "Failed to create entry")) return
    toast.success(asFolder ? "Folder created" : "File entry created")
    setName("")
    await refresh(path)
  }

  async function onDelete(id: string) {
    const res = await deleteFileEntry(id)
    if (handleApiErrorResponse(res, "Failed to delete")) return
    toast.success("Deleted")
    await refresh(path)
  }

  function openFolder(entry: Entry) {
    const next = path === "/" ? `/${entry.name}` : `${path}/${entry.name}`
    void refresh(next)
  }

  function goUp() {
    if (path === "/") return
    const parts = path.split("/").filter(Boolean)
    parts.pop()
    void refresh(parts.length ? `/${parts.join("/")}` : "/")
  }

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Files</h1>
        <p className="text-sm text-muted-foreground">
          Shared intelligence files browser over folders and media assets.
        </p>
      </div>

      <div className="flex items-center gap-2 text-sm">
        <Button variant="outline" size="sm" onClick={goUp} disabled={path === "/"}>
          Up
        </Button>
        <span className="font-mono text-muted-foreground">{path}</span>
      </div>

      {canWrite && (
        <div className="flex max-w-xl flex-wrap items-end gap-3 rounded-lg border p-4">
          <div className="grid flex-1 gap-2">
            <Label htmlFor="file-name">Name</Label>
            <Input id="file-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={asFolder} onChange={(e) => setAsFolder(e.target.checked)} />
            Folder
          </label>
          <Button onClick={() => void onCreate()}>
            <Plus className="mr-2 h-4 w-4" /> Add
          </Button>
        </div>
      )}

      {loading ? (
        <div className="flex h-24 items-center text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <div className="space-y-2">
          {entries.map((entry) => (
            <div key={entry.id} className="flex items-center justify-between rounded-lg border px-4 py-3">
              <button
                type="button"
                className="flex min-w-0 items-center gap-2 text-left"
                onClick={() => (entry.folder ? openFolder(entry) : undefined)}
              >
                {entry.folder && <Folder className="h-4 w-4" />}
                <span className="font-medium">{entry.name}</span>
                <span className="text-xs text-muted-foreground">
                  {entry.contentType || (entry.folder ? "folder" : "file")}
                </span>
              </button>
              {canWrite && (
                <Button variant="ghost" size="icon" onClick={() => void onDelete(entry.id)}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
          ))}
          {entries.length === 0 && (
            <p className="text-sm text-muted-foreground">This folder is empty.</p>
          )}
        </div>
      )}

      <div>
        <h2 className="mb-2 text-sm font-medium">Recent media assets</h2>
        <div className="space-y-1 text-sm text-muted-foreground">
          {assets.slice(0, 10).map((asset) => (
            <div key={asset.id}>
              {asset.displayName} · {asset.mediaType} · {asset.status}
            </div>
          ))}
          {assets.length === 0 && <div>No media assets yet.</div>}
        </div>
      </div>
    </div>
  )
}
