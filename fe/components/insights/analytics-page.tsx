"use client"

import {
  getAnalyticsSummary,
  getUsageGrouped,
  listTraces,
} from "@/lib/actions/insights/insights-actions"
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
  firedAlertCount?: number
  recentEventTypes: string[]
}

type Grouped = {
  groupBy: string
  buckets: Array<{ key: string; count: number }>
}

type TraceRow = {
  id: number
  traceType: string
  status: string
  createdAt: string
}

export function AnalyticsPage() {
  const [loading, setLoading] = useState(true)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [grouped, setGrouped] = useState<Grouped | null>(null)
  const [traces, setTraces] = useState<TraceRow[]>([])

  useEffect(() => {
    void (async () => {
      try {
        const [summaryResponse, groupedResponse, tracesResponse] = await Promise.all([
          getAnalyticsSummary<Summary>(),
          getUsageGrouped<Grouped>("event_type"),
          listTraces<TraceRow>(),
        ])
        if (handleApiErrorResponse(summaryResponse, "Failed to load analytics")) return
        if (summaryResponse.status === "success") setSummary(summaryResponse.data || null)
        if (groupedResponse.status === "success") setGrouped(groupedResponse.data || null)
        if (tracesResponse.status === "success") setTraces(tracesResponse.data || [])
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
          Org-scoped usage summary, grouped event counts, and recent traces.
        </p>
      </div>
      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : summary ? (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              ["Usage events", summary.usageCount],
              ["KB asks", summary.askCount],
              ["Chat messages", summary.conversationMessageCount],
              ["Automation runs", summary.automationRunCount],
              ["Open alert rules", summary.openAlertRuleCount],
              ["Alert firings", summary.firedAlertCount ?? 0],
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

          <div className="rounded-md border p-4">
            <div className="text-sm font-medium mb-2">Usage by event type</div>
            {(grouped?.buckets || []).length ? (
              <ul className="space-y-1 text-sm">
                {grouped!.buckets.map((bucket) => (
                  <li key={bucket.key} className="flex justify-between gap-4">
                    <span className="text-muted-foreground">{bucket.key}</span>
                    <span className="font-medium">{bucket.count}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No grouped usage yet.</p>
            )}
          </div>

          <div className="rounded-md border p-4">
            <div className="text-sm font-medium mb-2">Recent traces</div>
            {traces.length ? (
              <ul className="divide-y text-sm">
                {traces.slice(0, 20).map((trace) => (
                  <li key={trace.id} className="flex justify-between gap-4 py-2">
                    <span>
                      {trace.traceType} · {trace.status}
                    </span>
                    <span className="text-muted-foreground">
                      {new Date(trace.createdAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">No traces yet.</p>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No analytics data.</p>
      )}
    </div>
  )
}
