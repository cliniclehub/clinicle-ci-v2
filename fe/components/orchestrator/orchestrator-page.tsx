"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  getMyOrchestrator,
  getOrchestratorRoster,
} from "@/lib/actions/orchestrator/orchestrator-actions"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { Loader2, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

type Bot = { botId: string; name: string; description?: string }
type Roster = {
  person?: { email: string; name: string }
  groups?: { id: string; name: string }[]
  orchestrator?: Bot | null
  bots?: Bot[]
  unreachable?: Bot[]
  outranked?: Bot[]
}

export function OrchestratorPage() {
  const [loading, setLoading] = useState(true)
  const [mine, setMine] = useState<{ orchestrator?: Bot | null; bots?: Bot[] } | null>(null)
  const [roster, setRoster] = useState<Roster | null>(null)
  const [person, setPerson] = useState("")
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [meRes, rosterRes] = await Promise.all([
        getMyOrchestrator<{ orchestrator?: Bot | null; bots?: Bot[] }>(),
        getOrchestratorRoster<Roster>(person || undefined),
      ])
      if (handleApiErrorResponse(meRes, "Failed to load orchestrator")) return
      setMine(meRes.data || null)
      if (rosterRes.status === "success") setRoster(rosterRes.data || null)
    } finally {
      setLoading(false)
    }
  }, [person])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void refresh()
  }, [refresh])

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Orchestrator</h1>
          <p className="text-sm text-muted-foreground">
            Your per-person orchestrator and the bots it can route to from Access Map grants.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void refresh()}>
          <RefreshCw className="mr-2 h-4 w-4" /> Refresh
        </Button>
      </div>

      {loading ? (
        <div className="flex h-24 items-center text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <section className="rounded-lg border p-4">
            <h2 className="mb-2 text-sm font-medium">My orchestrator</h2>
            {mine?.orchestrator ? (
              <div>
                <div className="font-medium">{mine.orchestrator.name}</div>
                <p className="text-sm text-muted-foreground">{mine.orchestrator.description}</p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No orchestrator assigned for you yet.</p>
            )}
            <div className="mt-3 space-y-1">
              {(mine?.bots || []).map((bot) => (
                <div key={bot.botId} className="text-sm">
                  {bot.name}
                </div>
              ))}
            </div>
          </section>

          <section className="space-y-3 rounded-lg border p-4">
            <h2 className="text-sm font-medium">View roster as</h2>
            <div className="flex gap-2">
              <Input
                placeholder="person@example.com"
                value={person}
                onChange={(e) => setPerson(e.target.value)}
              />
              <Button variant="outline" onClick={() => void refresh()}>
                Preview
              </Button>
            </div>
            {roster && (
              <div className="space-y-2 text-sm">
                <div>
                  {roster.person?.name} · {roster.person?.email}
                </div>
                <div className="text-muted-foreground">
                  Groups: {(roster.groups || []).map((g) => g.name).join(", ") || "none"}
                </div>
                <div>
                  Orchestrator: {roster.orchestrator?.name || "none"}
                </div>
                <div>
                  Reachable bots: {(roster.bots || []).map((b) => b.name).join(", ") || "none"}
                </div>
                {(roster.unreachable || []).length > 0 && (
                  <div className="text-muted-foreground">
                    Unreachable: {(roster.unreachable || []).map((b) => b.name).join(", ")}
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
