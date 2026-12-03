"use client"

import { getAnalyticsSummary } from "@/lib/actions/insights/insights-actions"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("AnalyticsPage")

type Summary = {
  usageCount: number
  askCount: number
  conversationMessageCount: number
  automationRunCount: number
  openAlertRuleCount: number
  recentEventTypes: string[]
}

export function AnalyticsPage() {
  const [loading, setLoading] = useState(true)
  const [summary, setSummary] = useState<Summary | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const response = await getAnalyticsSummary<Summary>()
        if (handleApiErrorResponse(response, "Failed to load analytics")) return
        if (response.status === "success") setSummary(response.data || null)
      } catch (error) {
        logger.forMethod("load").error("failed", error as Error)
        toast.error("Failed to load analytics")
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">Analytics</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Org-scoped usage and activity summary from PostgreSQL read models.
        </p>
      </div>
      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : summary ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[
            ["Usage events", summary.usageCount],
            ["KB asks", summary.askCount],
            ["Chat messages", summary.conversationMessageCount],
            ["Automation runs", summary.automationRunCount],
            ["Open alert rules", summary.openAlertRuleCount],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-md border p-4">
              <div className="text-sm text-muted-foreground">{label}</div>
              <div className="text-2xl font-semibold mt-1">{value}</div>
            </div>
          ))}
          <div className="rounded-md border p-4 sm:col-span-2 lg:col-span-3">
            <div className="text-sm text-muted-foreground mb-2">Recent event types</div>
            <div className="text-sm">
              {(summary.recentEventTypes || []).length
                ? summary.recentEventTypes.join(", ")
                : "None yet"}
            </div>
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No analytics data.</p>
      )}
    </div>
  )
}
