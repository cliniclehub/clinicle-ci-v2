"use client"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Check, ChevronDown, ChevronRight, Loader2, ShieldAlert, Wrench, X } from "lucide-react"
import { useState } from "react"

export type ToolDigest = {
  id: string
  name: string
  status: string
  risk?: string
  arguments?: Record<string, unknown>
  resultPreview?: string
  approvalId?: string
  agentId?: string
}

export type ToolApproval = {
  id: string
  toolName: string
  toolArgs: Record<string, unknown>
  risk: string
  status: string
  conversationId?: string | null
  agentId?: string | null
}

const STATUS_LABEL: Record<string, string> = {
  running: "Running",
  ok: "Done",
  error: "Failed",
  denied: "Denied",
  pending_approval: "Awaiting approval",
}

function statusVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  if (status === "ok") return "secondary"
  if (status === "error" || status === "denied") return "destructive"
  return "outline"
}

function preview(value: unknown, limit = 160): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? {})
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function ToolDigestItem({ item }: { item: ToolDigest }) {
  const [open, setOpen] = useState(item.status === "pending_approval" || item.status === "error")
  const hasDetail = Boolean(
    (item.arguments && Object.keys(item.arguments).length > 0) || item.resultPreview
  )
  return (
    <li className="rounded-md border bg-muted/30 text-xs">
      <button
        type="button"
        className="flex w-full flex-wrap items-center gap-2 px-2 py-1 text-left"
        onClick={() => hasDetail && setOpen((v) => !v)}
        aria-expanded={open}
      >
        {item.status === "running" ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : open ? (
          <ChevronDown className="h-3 w-3 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3 w-3 text-muted-foreground" />
        )}
        <Wrench className="h-3 w-3 text-muted-foreground" />
        <span className="font-mono font-medium">{item.name}</span>
        <Badge variant={statusVariant(item.status)}>
          {STATUS_LABEL[item.status] ?? item.status}
        </Badge>
        {item.risk ? <Badge variant="outline">{item.risk}</Badge> : null}
        {!open && item.resultPreview ? (
          <span className="truncate text-muted-foreground" title={item.resultPreview}>
            {preview(item.resultPreview, 80)}
          </span>
        ) : null}
      </button>
      {open && hasDetail ? (
        <div className="space-y-1 border-t px-2 py-1.5">
          {item.arguments && Object.keys(item.arguments).length > 0 ? (
            <pre className="max-h-28 overflow-auto rounded bg-background/60 p-1.5 font-mono text-[11px]">
              {JSON.stringify(item.arguments, null, 2)}
            </pre>
          ) : null}
          {item.resultPreview ? (
            <pre className="max-h-28 overflow-auto rounded bg-background/60 p-1.5 font-mono text-[11px] text-muted-foreground">
              {item.resultPreview}
            </pre>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

export function ToolDigestList({ items }: { items: ToolDigest[] }) {
  if (!items.length) return null
  return (
    <ul className="mt-2 space-y-1" aria-label="Tool activity">
      {items.map((item) => (
        <ToolDigestItem key={item.id} item={item} />
      ))}
    </ul>
  )
}

export function ApprovalCard({
  approval,
  disabled,
  deciding,
  onDecide,
}: {
  approval: ToolApproval
  disabled?: boolean
  deciding?: boolean
  onDecide: (approvalId: string, approve: boolean) => void
}) {
  return (
    <div
      className="rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm"
      role="group"
      aria-label={`Approval required for ${approval.toolName}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-amber-600" />
        <span className="font-medium">Approval required</span>
        <span className="font-mono text-xs">{approval.toolName}</span>
        <Badge variant="outline">{approval.risk}</Badge>
      </div>
      <pre className="mt-2 max-h-32 overflow-auto rounded bg-muted/50 p-2 text-xs">
        {JSON.stringify(approval.toolArgs ?? {}, null, 2)}
      </pre>
      {!disabled ? (
        <div className="mt-2 flex gap-2">
          <Button size="sm" disabled={deciding} onClick={() => onDecide(approval.id, true)}>
            {deciding ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Check className="mr-1 h-3 w-3" />}
            Approve
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={deciding}
            onClick={() => onDecide(approval.id, false)}
          >
            <X className="mr-1 h-3 w-3" />
            Deny
          </Button>
        </div>
      ) : null}
    </div>
  )
}
