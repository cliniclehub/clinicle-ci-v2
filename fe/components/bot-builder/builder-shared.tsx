"use client"

import { Badge } from "@/components/ui/badge"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import type { ApiResponse } from "@/lib/types/api-response-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2 } from "lucide-react"
import type { ReactNode } from "react"
import { toast } from "sonner"

//#region Types mirroring be/app/v1/bot_builder/engine_schema.py (camelCase)
export type Issue = { level: "error" | "warning"; path: string; message: string }

export type PolicyView = {
  revision: number
  modes: Record<string, string>
  sqlAgentTemplate: boolean
  canManage: boolean
  canManageTemplates: boolean
}

export type Connector = {
  id: string
  name: string
  host: string
  port: number
  databaseName: string
  username: string
  hasCredential: boolean
  encrypt: boolean
  trustServerCertificate: boolean
  maxRows: number
  timeoutMs: number
  tier: string
  disabled: boolean
}

export type MappingColumn = {
  name: string
  description?: string
  type?: string
  role?: string
  classification?: string
  synonyms?: string[]
}

export type MappingObject = {
  name: string
  description?: string
  columns: MappingColumn[]
  rowFilter?: Record<string, unknown>
  grain?: string
}

export type MappingDefinition = {
  domain?: string
  objects: MappingObject[]
  [key: string]: unknown
}

export type MappingSet = {
  id: string
  setKey: string
  version: number
  connectorId: string
  name: string
  status: string
  definition: MappingDefinition
  schemaHash: string
  audience: Record<string, unknown>
  issues: Issue[]
  objectCount: number
  createdBy?: string | null
  approvedBy?: string | null
  approvedAt?: string | null
}

export type CapabilityInfo = { key: string; memoryType: string; title: string; description: string }

export type BotSummary = {
  id: string
  name: string
  description?: string | null
  botType?: string | null
  publishedVersion?: number | null
  state?: string | null
  draftVersion?: number | null
  orchestratorId?: string | null
}

export type ConfigVersion = {
  agentId: string
  version: number
  status: string
  botType: string
  config: BotConfig
  configHash: string
  issues?: Issue[] | null
  note: string
  createdAt: string
  publishedAt?: string | null
}

export type BotDetail = BotSummary & {
  draft: ConfigVersion | null
  published: ConfigVersion | null
  versions: ConfigVersion[]
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type BotConfig = any

export type BotTypes = {
  botTypes: { key: string; defaultConfig: BotConfig }[]
  capabilities: CapabilityInfo[]
  policyModes: string[]
  policy: PolicyView
}

export type NamedRef = { id: string; name: string }
//#endregion

export const BOT_TYPE_LABELS: Record<string, string> = {
  document: "Document",
  analytics: "Analytics",
  workflow: "Workflow",
  hybrid: "Hybrid",
  orchestrator: "Orchestrator",
  custom: "Custom",
}

export const TIER_LABELS: Record<string, string> = {
  general: "General",
  finance: "Finance",
  restricted: "Restricted",
}

/** Runs an action, surfaces API errors through the shared handler and returns the payload (or null on failure). */
export async function callApi<T>(
  action: () => Promise<ApiResponse<T>>,
  context: string,
  success?: string
): Promise<{ ok: true; data: T } | { ok: false }> {
  try {
    const response = await action()
    if (handleApiErrorResponse(response, context)) return { ok: false }
    if (response.status !== "success") return { ok: false }
    if (success) toast.success(success)
    return { ok: true, data: response.data }
  } catch (error) {
    createClientLogger("BotBuilder", "callApi").error(`${context} failed`, error as Error)
    toast.error(`${context} failed`)
    return { ok: false }
  }
}

export function splitList(text: string): string[] {
  return text
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter(Boolean)
}

export function statusVariant(status?: string | null): "default" | "secondary" | "outline" | "destructive" {
  switch (status) {
    case "approved":
    case "published":
    case "active":
    case "accepted":
    case "succeeded":
    case "allowed":
      return "default"
    case "retired":
    case "disabled":
    case "archived":
    case "superseded":
    case "rejected":
      return "outline"
    case "failed":
    case "denied":
    case "error":
      return "destructive"
    default:
      return "secondary"
  }
}

export function StatusBadge({ status }: { status?: string | null }) {
  if (!status) return null
  return <Badge variant={statusVariant(status)}>{status}</Badge>
}

export function formatDate(value?: string | null): string {
  if (!value) return ""
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function TabHeader({ title, description, actions }: { title: string; description: string; actions?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <h3 className="text-lg font-semibold">{title}</h3>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  )
}

export function LoadingRow() {
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      Loading…
    </div>
  )
}

export function EmptyRow({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>
}

export function IssueList({ issues }: { issues?: Issue[] | null }) {
  if (!issues || issues.length === 0) return null
  return (
    <ul className="space-y-1 text-xs" aria-label="Validation issues">
      {issues.map((issue, index) => (
        <li
          key={`${issue.path}-${index}`}
          className={issue.level === "error" ? "text-destructive" : "text-amber-600 dark:text-amber-400"}
        >
          <span className="font-medium uppercase">{issue.level}</span> {issue.message}
          {issue.path ? <span className="text-muted-foreground"> ({issue.path})</span> : null}
        </li>
      ))}
    </ul>
  )
}

export function CheckList({
  idPrefix,
  options,
  selected,
  onChange,
  empty,
}: {
  idPrefix: string
  options: { value: string; label: string }[]
  selected: string[]
  onChange: (next: string[]) => void
  empty?: string
}) {
  if (options.length === 0) return <p className="text-xs text-muted-foreground">{empty ?? "Nothing available yet."}</p>
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {options.map((option) => {
        const id = `${idPrefix}-${option.value}`
        const checked = selected.includes(option.value)
        return (
          <div key={option.value} className="flex items-center gap-2">
            <Checkbox
              id={id}
              checked={checked}
              onCheckedChange={(value) =>
                onChange(value === true ? [...selected, option.value] : selected.filter((item) => item !== option.value))
              }
            />
            <Label htmlFor={id} className="text-sm font-normal">
              {option.label}
            </Label>
          </div>
        )
      })}
    </div>
  )
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text.trim() || "{}")
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}
