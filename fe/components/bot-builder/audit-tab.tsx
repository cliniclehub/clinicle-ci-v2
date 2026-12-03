"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { listBuilderAudit } from "@/lib/actions/bot-builder/bot-builder-actions"
import { useState } from "react"
import { EmptyRow, LoadingRow, StatusBadge, TabHeader, formatDate } from "./builder-shared"

type AuditEvent = {
  id: number
  actorId?: string | null
  action: string
  targetKind: string
  targetId: string
  outcome: string
  detail: Record<string, unknown>
  createdAt: string
}

export function AuditTab() {
  const { rows, loading } = useMountOnceList<AuditEvent>(() => listBuilderAudit<AuditEvent>({ limit: 100 }), "audit events")
  const [targetKind, setTargetKind] = useState("all")
  const kinds = Array.from(new Set(rows.map((r) => r.targetKind)))
  const visible = rows.filter((r) => targetKind === "all" || r.targetKind === targetKind)

  return (
    <div className="space-y-4">
      <TabHeader title="Audit" description="Every change to mappings, definitions, tools, templates, policy and bots. Secrets are scrubbed from details." />
      <Select value={targetKind} onValueChange={setTargetKind}>
        <SelectTrigger className="w-48" aria-label="Filter audit by target">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All targets</SelectItem>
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
        <EmptyRow>No audit events yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border text-sm" data-testid="builder-audit">
          {visible.map((event) => (
            <li key={event.id} className="flex items-center justify-between gap-4 p-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{event.action}</span>
                  <StatusBadge status={event.outcome} />
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {event.targetKind} {event.targetId}
                  {Object.keys(event.detail).length > 0 ? ` · ${JSON.stringify(event.detail)}` : ""}
                </div>
              </div>
              <div className="shrink-0 text-xs text-muted-foreground">{formatDate(event.createdAt)}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
