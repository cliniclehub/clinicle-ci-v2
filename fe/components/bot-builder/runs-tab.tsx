"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { listBuilderRuns } from "@/lib/actions/bot-builder/bot-builder-actions"
import { useState } from "react"
import { EmptyRow, LoadingRow, StatusBadge, TabHeader, formatDate } from "./builder-shared"

type Run = {
  id: number
  runKind: string
  status: string
  targetKind: string
  targetId: string
  summary: Record<string, unknown>
  durationMs?: number | null
  createdAt: string
}

export function RunsTab() {
  const { rows, loading } = useMountOnceList<Run>(() => listBuilderRuns<Run>({ limit: 100 }), "runs")
  const [kind, setKind] = useState("all")
  const kinds = Array.from(new Set(rows.map((r) => r.runKind)))
  const visible = rows.filter((r) => kind === "all" || r.runKind === kind)

  return (
    <div className="space-y-4">
      <TabHeader title="Runs" description="Validation, publish and catalog runs recorded by the builder." />
      <Select value={kind} onValueChange={setKind}>
        <SelectTrigger className="w-48" aria-label="Filter runs by kind">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All kinds</SelectItem>
          {kinds.map((k) => (
            <SelectItem key={k} value={k}>
              {k}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {loading ? (
        <LoadingRow />
      ) : visible.length === 0 ? (
        <EmptyRow>No runs recorded yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border text-sm" data-testid="builder-runs">
          {visible.map((run) => (
            <li key={run.id} className="flex items-center justify-between gap-4 p-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{run.runKind}</span>
                  <StatusBadge status={run.status} />
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {run.targetKind} {run.targetId}
                  {Object.keys(run.summary).length > 0 ? ` · ${JSON.stringify(run.summary)}` : ""}
                </div>
              </div>
              <div className="shrink-0 text-right text-xs text-muted-foreground">
                <div>{formatDate(run.createdAt)}</div>
                {run.durationMs != null ? <div>{run.durationMs} ms</div> : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
