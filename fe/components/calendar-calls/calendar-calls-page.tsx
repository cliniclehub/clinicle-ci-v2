"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  createCalendarCall,
  deleteCalendarCall,
  joinCalendarCallRoom,
  listCalendarCalls,
} from "@/lib/actions/calendar-calls/calendar-calls-actions"
import { listItems as listAgents } from "@/lib/actions/agents/agents-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { Loader2, Plus, Trash2, Users } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type Call = {
  id: string
  name: string
  description?: string
  botIds: string[]
  durationMinutes: number
  roomId?: string | null
  schedule?: Record<string, unknown>
}

type Agent = { id: string; name: string }

export function CalendarCallsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [calls, setCalls] = useState<Call[]>([])
  const [agents, setAgents] = useState<Agent[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState("")
  const [botId, setBotId] = useState("")
  const [botId2, setBotId2] = useState("")
  const [saving, setSaving] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [callsRes, agentsRes] = await Promise.all([
        listCalendarCalls<{ calls: Call[] }>(),
        listAgents<Agent[]>(),
      ])
      if (handleApiErrorResponse(callsRes, "Failed to load calendar calls")) return
      setCalls(callsRes.data?.calls || [])
      if (agentsRes.status === "success") setAgents(agentsRes.data || [])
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
    const bots = [botId, botId2].filter(Boolean)
    if (!name.trim() || bots.length === 0) {
      toast.error("Title and at least one bot are required")
      return
    }
    setSaving(true)
    try {
      const at = Date.now() + 60 * 60 * 1000
      const res = await createCalendarCall({
        name: name.trim(),
        botIds: bots,
        schedule: { type: "once", at },
        durationMinutes: 30,
      })
      if (handleApiErrorResponse(res, "Failed to create call")) return
      toast.success("Calendar call created")
      setName("")
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  async function onJoin(id: string) {
    const res = await joinCalendarCallRoom<{ call: Call }>(id)
    if (handleApiErrorResponse(res, "Failed to open room")) return
    toast.success(res.data?.call?.roomId ? "Room ready" : "Joined")
    await refresh()
  }

  async function onDelete(id: string) {
    const res = await deleteCalendarCall(id)
    if (handleApiErrorResponse(res, "Failed to delete")) return
    toast.success("Deleted")
    await refresh()
  }

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Calendar calls</h1>
        <p className="text-sm text-muted-foreground">
          Schedule multi-bot rooms and open a hosted conversation room when due.
        </p>
      </div>

      {canWrite && (
        <div className="grid max-w-xl gap-3 rounded-lg border p-4">
          <div className="grid gap-2">
            <Label>Title</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label>Bot 1</Label>
            <select
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={botId}
              onChange={(e) => setBotId(e.target.value)}
            >
              <option value="">Select…</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-2">
            <Label>Bot 2 (optional)</Label>
            <select
              className="h-9 rounded-md border bg-background px-3 text-sm"
              value={botId2}
              onChange={(e) => setBotId2(e.target.value)}
            >
              <option value="">None</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <Button onClick={() => void onCreate()} disabled={saving}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
            Schedule call
          </Button>
        </div>
      )}

      {loading ? (
        <div className="flex h-24 items-center text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <div className="space-y-2">
          {calls.map((call) => (
            <div key={call.id} className="flex items-center justify-between gap-3 rounded-lg border px-4 py-3">
              <div>
                <div className="font-medium">{call.name}</div>
                <div className="text-xs text-muted-foreground">
                  {call.botIds?.length || 0} bots · {call.durationMinutes}m
                  {call.roomId ? ` · room ${call.roomId.slice(0, 8)}…` : ""}
                </div>
              </div>
              <div className="flex gap-1">
                {canWrite && (
                  <Button variant="outline" size="sm" onClick={() => void onJoin(call.id)}>
                    <Users className="mr-1 h-4 w-4" /> Room
                  </Button>
                )}
                {canWrite && (
                  <Button variant="ghost" size="icon" onClick={() => void onDelete(call.id)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          ))}
          {calls.length === 0 && (
            <p className="text-sm text-muted-foreground">No calendar calls yet.</p>
          )}
        </div>
      )}
    </div>
  )
}
