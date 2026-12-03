"use client"

import { getSystemStatus } from "@/lib/actions/system-status/system-status-actions"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("SystemStatusPage")

type Status = {
  status: string
  database: string
  domains: string[]
  details: Record<string, string>
}

export function SystemStatusPage() {
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<Status | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const response = await getSystemStatus<Status>()
        if (handleApiErrorResponse(response, "Failed to load system status")) return
        if (response.status === "success") setStatus(response.data || null)
      } catch (error) {
        logger.forMethod("load").error("failed", error as Error)
        toast.error("Failed to load system status")
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">System</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Hosted health and intelligence domain status (not a local install console).
        </p>
      </div>
      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : status ? (
        <div className="space-y-4">
          <div className="rounded-md border p-4">
            <div className="text-sm text-muted-foreground">Overall</div>
            <div className="text-xl font-semibold capitalize">{status.status}</div>
            <div className="text-sm mt-2">Database: {status.database}</div>
          </div>
          <div className="rounded-md border p-4">
            <div className="text-sm text-muted-foreground mb-2">Domains</div>
            <div className="text-sm">{status.domains.join(", ")}</div>
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Status unavailable.</p>
      )}
    </div>
  )
}
