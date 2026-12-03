"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  getItem,
  getPromptPreview,
  getUsage,
  listRevisions,
  restoreRevision,
  updateItem,
} from "@/lib/actions/agents/agents-actions"
import {
  assignAgentSkill,
  listAgentSkills,
  listSkills,
  unassignAgentSkill,
} from "@/lib/actions/skills/skills-actions"
import { listKnowledgeBases } from "@/lib/actions/knowledge-base/knowledge-base-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_AGENTS_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { ArrowLeft, Loader2 } from "lucide-react"
import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("AgentSettingsPage")

const SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "identity", label: "Identity" },
  { id: "slack", label: "Slack" },
  { id: "soul", label: "Soul" },
  { id: "skills", label: "Skills" },
  { id: "memory", label: "Memory" },
  { id: "dataRoom", label: "Data Room" },
  { id: "knowledge", label: "Knowledge Base" },
  { id: "library", label: "Library" },
  { id: "routines", label: "Routines" },
  { id: "access", label: "Access" },
  { id: "model", label: "Model" },
  { id: "capabilities", label: "Capabilities" },
  { id: "permissions", label: "Permissions" },
  { id: "voice", label: "Voice & alerts" },
  { id: "visibility", label: "Who can see it" },
  { id: "history", label: "History" },
  { id: "usage", label: "Usage" },
] as const

type SectionId = (typeof SECTIONS)[number]["id"]

type AgentDetail = {
  id: string
  name: string
  title?: string | null
  description?: string | null
  instructions?: string
  soul?: string
  replyStyle?: string
  modelChoice?: string
  modelFallback?: Array<Record<string, unknown>>
  approvalLevel?: string
  visibility?: string
  browserEnabled?: boolean
  memoryEnabled?: boolean
  voiceEnabled?: boolean
  knowledgeBaseId?: string | null
  accessConfig?: Record<string, unknown>
  isActive?: boolean
  avatar?: Record<string, unknown>
  computer?: Record<string, unknown>
  cwd?: string | null
  mcpServers?: Array<Record<string, unknown>>
  connectorGrants?: Array<Record<string, unknown>>
  toolScope?: Record<string, unknown>
  outboundPolicy?: Record<string, unknown>
  chiefOfStaff?: Record<string, unknown>
  slack?: Record<string, unknown>
  dataRoom?: Record<string, unknown>
}

type KbOption = { id: string; name: string }
type SkillRow = { id: string; slug: string; name: string; status?: string; description?: string | null }
type AgentSkillRow = {
  skillId: string
  enabled: boolean
  live: boolean
  staged?: boolean
  skillName?: string
  skillSlug?: string
  skillStatus?: string
}
type PromptPreview = {
  systemPrompt?: string
  sections?: Array<{ id: string; title: string; content: string }>
  tools?: Array<{ name: string; risk: string; approval: string }>
  approvalMode?: string
  model?: string
  notes?: string[]
}
type UsageSummary = {
  windowDays: number
  conversations: number
  messages: number
  toolCalls: number
  lastActiveAt?: string | null
}
type RevisionRow = {
  id: number
  action: string
  changedFields: string[]
  createdAt?: string
}

function csv(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(", ") : ""
}

function parseCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
}

export function AgentSettingsPage({ agentId }: { agentId: string }) {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_AGENTS_WRITE)
  const [section, setSection] = useState<SectionId>("overview")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [agent, setAgent] = useState<AgentDetail | null>(null)
  const [kbs, setKbs] = useState<KbOption[]>([])
  const [form, setForm] = useState<Record<string, unknown>>({})
  const [preview, setPreview] = useState<PromptPreview | null>(null)
  const [usage, setUsage] = useState<UsageSummary | null>(null)
  const [revisions, setRevisions] = useState<RevisionRow[]>([])
  const [approvedSkills, setApprovedSkills] = useState<SkillRow[]>([])
  const [agentSkills, setAgentSkills] = useState<AgentSkillRow[]>([])
  const [skillPick, setSkillPick] = useState<string>("")

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [agentRes, kbRes] = await Promise.all([
        getItem<AgentDetail>(agentId),
        listKnowledgeBases(),
      ])
      if (handleApiErrorResponse(agentRes, "Failed to load agent")) return
      if (agentRes.status === "success" && agentRes.data) {
        const data = agentRes.data
        setAgent(data)
        const toolScope = (data.toolScope || {}) as Record<string, unknown>
        const slack = (data.slack || {}) as Record<string, unknown>
        const dataRoom = (data.dataRoom || {}) as Record<string, unknown>
        const computer = (data.computer || {}) as Record<string, unknown>
        const outbound = (data.outboundPolicy || {}) as Record<string, unknown>
        const chief = (data.chiefOfStaff || {}) as Record<string, unknown>
        const avatar = (data.avatar || {}) as Record<string, unknown>
        const access = (data.accessConfig || {}) as Record<string, unknown>
        const budget = (access.turnBudget || {}) as Record<string, unknown>
        setForm({
          name: data.name ?? "",
          title: data.title ?? "",
          description: data.description ?? "",
          instructions: data.instructions ?? "",
          soul: data.soul ?? "",
          replyStyle: data.replyStyle ?? "default",
          modelChoice: data.modelChoice ?? "platform-default",
          approvalLevel: data.approvalLevel ?? "ask",
          visibility: data.visibility ?? "everyone",
          browserEnabled: Boolean(data.browserEnabled),
          memoryEnabled: data.memoryEnabled !== false,
          voiceEnabled: Boolean(data.voiceEnabled),
          knowledgeBaseId: data.knowledgeBaseId ?? "",
          isActive: data.isActive !== false,
          cwd: data.cwd ?? "",
          avatarEmoji: avatar.emoji ?? "",
          avatarColor: avatar.color ?? "",
          avatarBlurb: avatar.blurb ?? "",
          computerMode: computer.mode ?? "none",
          computerLabel: computer.label ?? "",
          recordSteps: Boolean(computer.recordSteps),
          allowCsv: csv(toolScope.allow),
          denyCsv: csv(toolScope.deny),
          alwaysAllowCsv: csv(toolScope.alwaysAllow),
          alwaysAskCsv: csv(toolScope.alwaysAsk),
          approveRisksCsv: csv(toolScope.approveRisks),
          allowWebhooks: Boolean(outbound.allowWebhooks),
          allowSlackOutbound: Boolean(outbound.allowSlack),
          outboundRequireApproval: outbound.requireApproval !== false,
          allowedHostsCsv: csv(outbound.allowedHosts),
          slackEnabled: Boolean(slack.enabled),
          slackChannelId: slack.channelId ?? "",
          slackBotTokenRef: slack.botTokenRef ?? "",
          slackSigningSecretRef: slack.signingSecretRef ?? "",
          slackMentions: slack.respondToMentions !== false,
          slackDms: Boolean(slack.respondToDms),
          dataRoomEnabled: Boolean(dataRoom.enabled),
          dataRoomProvider: dataRoom.provider ?? "coneshare",
          dataRoomApiKeyRef: dataRoom.apiKeyRef ?? "",
          dataRoomFolder: dataRoom.folder ?? "",
          dataRoomSyncPdfs: dataRoom.syncPdfs !== false,
          chiefEnabled: Boolean(chief.enabled),
          chiefReviewRoutines: Boolean(chief.reviewRoutineRuns),
          chiefMaxDelegations: Number(chief.maxDelegationsPerTurn ?? 3),
          maxSteps: budget.maxSteps ?? "",
          maxToolCalls: budget.maxToolCalls ?? "",
          maxSeconds: budget.maxSeconds ?? "",
          modelFallbackJson: JSON.stringify(data.modelFallback ?? [], null, 2),
          mcpServersJson: JSON.stringify(data.mcpServers ?? [], null, 2),
          connectorGrantsJson: JSON.stringify(data.connectorGrants ?? [], null, 2),
        })
      }
      if (kbRes.status === "success" && Array.isArray(kbRes.data)) {
        setKbs(
          (kbRes.data as KbOption[]).map((row) => ({
            id: String(row.id),
            name: String(row.name),
          }))
        )
      }
    } catch (error) {
      logger.forMethod("load").error("Failed to load agent", error as Error)
      toast.error("Failed to load agent")
    } finally {
      setLoading(false)
    }
  }, [agentId])

  const loadExtras = useCallback(async () => {
    const [previewRes, usageRes, revRes, skillsRes, agentSkillsRes] = await Promise.all([
      getPromptPreview<PromptPreview>(agentId),
      getUsage<UsageSummary>(agentId),
      listRevisions<RevisionRow>(agentId),
      listSkills<SkillRow>("approved"),
      listAgentSkills<AgentSkillRow>(agentId),
    ])
    if (previewRes.status === "success") setPreview(previewRes.data || null)
    if (usageRes.status === "success") setUsage(usageRes.data || null)
    if (revRes.status === "success") setRevisions(revRes.data || [])
    if (skillsRes.status === "success") setApprovedSkills(skillsRes.data || [])
    if (agentSkillsRes.status === "success") setAgentSkills(agentSkillsRes.data || [])
  }, [agentId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!agent) return
    void loadExtras()
  }, [agent, loadExtras])

  const setField = useCallback((key: string, value: unknown) => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }, [])

  async function onAssignSkill() {
    if (!skillPick || !canWrite) return
    const response = await assignAgentSkill(agentId, { skillId: skillPick, enabled: true })
    if (handleApiErrorResponse(response, "Failed to assign skill")) return
    toast.success("Skill assigned")
    setSkillPick("")
    await loadExtras()
  }

  async function onUnassignSkill(skillId: string) {
    const response = await unassignAgentSkill(agentId, skillId)
    if (handleApiErrorResponse(response, "Failed to remove skill")) return
    toast.success("Skill removed")
    await loadExtras()
  }

  async function onRestore(revisionId: number) {
    const response = await restoreRevision(agentId, revisionId, "before")
    if (handleApiErrorResponse(response, "Failed to restore revision")) return
    toast.success("Restored previous values")
    await load()
    await loadExtras()
  }

  const sectionBody = useMemo(() => {
    if (!agent) return null
    switch (section) {
      case "overview":
        return (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              What the model sees for this agent (soul, memory, skills, tools). No model call is made.
            </p>
            {preview?.notes?.length ? (
              <ul className="text-xs text-amber-700 space-y-1 list-disc pl-4">
                {preview.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-3 text-sm">
              <Stat label="Model" value={preview?.model || "—"} />
              <Stat label="Approval" value={preview?.approvalMode || "—"} />
              <Stat label="Tools" value={String(preview?.tools?.length ?? 0)} />
            </div>
            <pre className="rounded-md bg-muted/50 p-3 text-xs whitespace-pre-wrap max-h-[420px] overflow-auto">
              {preview?.systemPrompt || "Loading preview…"}
            </pre>
          </div>
        )
      case "identity":
        return (
          <div className="space-y-4">
            <Field label="Name">
              <Input value={String(form.name ?? "")} disabled={!canWrite} onChange={(e) => setField("name", e.target.value)} />
            </Field>
            <Field label="Title">
              <Input value={String(form.title ?? "")} disabled={!canWrite} onChange={(e) => setField("title", e.target.value)} />
            </Field>
            <Field label="Description">
              <Textarea value={String(form.description ?? "")} disabled={!canWrite} onChange={(e) => setField("description", e.target.value)} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Avatar emoji">
                <Input value={String(form.avatarEmoji ?? "")} disabled={!canWrite} onChange={(e) => setField("avatarEmoji", e.target.value)} />
              </Field>
              <Field label="Avatar color">
                <Input placeholder="#336699" value={String(form.avatarColor ?? "")} disabled={!canWrite} onChange={(e) => setField("avatarColor", e.target.value)} />
              </Field>
              <Field label="Blurb">
                <Input value={String(form.avatarBlurb ?? "")} disabled={!canWrite} onChange={(e) => setField("avatarBlurb", e.target.value)} />
              </Field>
            </div>
            <Toggle
              label="Active"
              description="Inactive agents cannot be selected in chat."
              checked={Boolean(form.isActive)}
              disabled={!canWrite}
              onChange={(v) => setField("isActive", v)}
            />
          </div>
        )
      case "slack":
        return (
          <div className="space-y-4">
            <Toggle label="Slack enabled" description="Respond in a Slack workspace using vault secret refs." checked={Boolean(form.slackEnabled)} disabled={!canWrite} onChange={(v) => setField("slackEnabled", v)} />
            <Field label="Channel id">
              <Input value={String(form.slackChannelId ?? "")} disabled={!canWrite} onChange={(e) => setField("slackChannelId", e.target.value)} />
            </Field>
            <Field label="Bot token secret ref">
              <Input value={String(form.slackBotTokenRef ?? "")} disabled={!canWrite} onChange={(e) => setField("slackBotTokenRef", e.target.value)} />
            </Field>
            <Field label="Signing secret ref">
              <Input value={String(form.slackSigningSecretRef ?? "")} disabled={!canWrite} onChange={(e) => setField("slackSigningSecretRef", e.target.value)} />
            </Field>
            <Toggle label="Respond to mentions" description="" checked={Boolean(form.slackMentions)} disabled={!canWrite} onChange={(v) => setField("slackMentions", v)} />
            <Toggle label="Respond to DMs" description="" checked={Boolean(form.slackDms)} disabled={!canWrite} onChange={(v) => setField("slackDms", v)} />
          </div>
        )
      case "soul":
        return (
          <div className="space-y-4">
            <Field label="Soul (standing instructions)">
              <Textarea className="min-h-[200px] font-mono text-sm" value={String(form.soul ?? "")} disabled={!canWrite} onChange={(e) => setField("soul", e.target.value)} />
            </Field>
            <Field label="Task instructions">
              <Textarea className="min-h-[120px]" value={String(form.instructions ?? "")} disabled={!canWrite} onChange={(e) => setField("instructions", e.target.value)} />
            </Field>
            <Field label="Reply style">
              <Select value={String(form.replyStyle ?? "default")} disabled={!canWrite} onValueChange={(v) => setField("replyStyle", v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">Default</SelectItem>
                  <SelectItem value="conversational">Conversational</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
        )
      case "skills":
        return (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Assign approved skills from the org library. Only live (approved + enabled) skills appear in the turn prompt.
            </p>
            <div className="flex flex-wrap gap-2 items-end">
              <div className="space-y-1 flex-1 min-w-[200px]">
                <Label className="text-xs">Approved skill</Label>
                <Select value={skillPick || "none"} onValueChange={(v) => setSkillPick(v === "none" ? "" : v)} disabled={!canWrite}>
                  <SelectTrigger><SelectValue placeholder="Pick a skill" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Select…</SelectItem>
                    {approvedSkills.map((skill) => (
                      <SelectItem key={skill.id} value={skill.id}>
                        {skill.name} ({skill.slug})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {canWrite ? (
                <Button type="button" onClick={() => void onAssignSkill()} disabled={!skillPick}>
                  Assign
                </Button>
              ) : null}
              <Button variant="outline" asChild>
                <Link href="/skills">Open library</Link>
              </Button>
            </div>
            <ul className="space-y-2">
              {agentSkills.length === 0 ? (
                <li className="text-sm text-muted-foreground">No skills assigned.</li>
              ) : (
                agentSkills.map((row) => (
                  <li key={row.skillId} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                    <div>
                      <div className="font-medium">{row.skillName || row.skillId}</div>
                      <div className="text-xs text-muted-foreground">
                        {row.skillSlug || ""} · {row.live ? "Live" : row.staged ? "Staged" : "Inactive"} ·{" "}
                        {row.enabled ? "enabled" : "disabled"}
                      </div>
                    </div>
                    {canWrite ? (
                      <Button variant="ghost" size="sm" onClick={() => void onUnassignSkill(row.skillId)}>
                        Remove
                      </Button>
                    ) : null}
                  </li>
                ))
              )}
            </ul>
          </div>
        )
      case "memory":
        return (
          <div className="space-y-4">
            <Toggle label="Memory enabled" description="Persist and read long-term memory entries." checked={Boolean(form.memoryEnabled)} disabled={!canWrite} onChange={(v) => setField("memoryEnabled", v)} />
            <Button variant="outline" asChild>
              <Link href="/memory">Open memory workspace</Link>
            </Button>
          </div>
        )
      case "dataRoom":
        return (
          <div className="space-y-4">
            <Toggle label="Data room enabled" description="Sync clinic documents via a vault-backed provider key." checked={Boolean(form.dataRoomEnabled)} disabled={!canWrite} onChange={(v) => setField("dataRoomEnabled", v)} />
            <Field label="Provider">
              <Input value={String(form.dataRoomProvider ?? "")} disabled={!canWrite} onChange={(e) => setField("dataRoomProvider", e.target.value)} />
            </Field>
            <Field label="API key secret ref">
              <Input value={String(form.dataRoomApiKeyRef ?? "")} disabled={!canWrite} onChange={(e) => setField("dataRoomApiKeyRef", e.target.value)} />
            </Field>
            <Field label="Folder">
              <Input value={String(form.dataRoomFolder ?? "")} disabled={!canWrite} onChange={(e) => setField("dataRoomFolder", e.target.value)} />
            </Field>
            <Toggle label="Sync PDFs" description="" checked={Boolean(form.dataRoomSyncPdfs)} disabled={!canWrite} onChange={(v) => setField("dataRoomSyncPdfs", v)} />
          </div>
        )
      case "knowledge":
        return (
          <Field label="Default knowledge base">
            <Select value={String(form.knowledgeBaseId || "none")} disabled={!canWrite} onValueChange={(v) => setField("knowledgeBaseId", v === "none" ? "" : v)}>
              <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">None</SelectItem>
                {kbs.map((kb) => (
                  <SelectItem key={kb.id} value={kb.id}>{kb.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )
      case "library":
        return (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              Published pages, apps, and files for this bot live in Bot Builder artifacts and the org knowledge base.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" asChild><Link href="/bot-builder">Bot Builder</Link></Button>
              <Button variant="outline" asChild><Link href="/knowledge-base">Knowledge base</Link></Button>
            </div>
          </div>
        )
      case "routines":
        return (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">Scheduled routines and cron jobs for this workspace.</p>
            <Button variant="outline" asChild><Link href="/scheduled">Open routines</Link></Button>
          </div>
        )
      case "access":
        return (
          <div className="space-y-4">
            <Toggle label="Browser tools" description="Allow browser automation tools when the deployment feature is on." checked={Boolean(form.browserEnabled)} disabled={!canWrite} onChange={(v) => setField("browserEnabled", v)} />
            <Field label="Computer mode">
              <Select value={String(form.computerMode ?? "none")} disabled={!canWrite} onValueChange={(v) => setField("computerMode", v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {["none", "browser", "cloud", "vm", "folder"].map((mode) => (
                    <SelectItem key={mode} value={mode}>{mode}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Computer label">
              <Input value={String(form.computerLabel ?? "")} disabled={!canWrite} onChange={(e) => setField("computerLabel", e.target.value)} />
            </Field>
            <Field label="Working folder (cwd)">
              <Input value={String(form.cwd ?? "")} disabled={!canWrite} onChange={(e) => setField("cwd", e.target.value)} />
            </Field>
            <Toggle label="Record steps" description="Keep a step log for computer sessions." checked={Boolean(form.recordSteps)} disabled={!canWrite} onChange={(v) => setField("recordSteps", v)} />
            <Field label="Allow tools (comma-separated)">
              <Input value={String(form.allowCsv ?? "")} disabled={!canWrite} onChange={(e) => setField("allowCsv", e.target.value)} />
            </Field>
            <Field label="Deny tools">
              <Input value={String(form.denyCsv ?? "")} disabled={!canWrite} onChange={(e) => setField("denyCsv", e.target.value)} />
            </Field>
            <Field label="Always allow">
              <Input value={String(form.alwaysAllowCsv ?? "")} disabled={!canWrite} onChange={(e) => setField("alwaysAllowCsv", e.target.value)} />
            </Field>
            <Field label="Always ask">
              <Input value={String(form.alwaysAskCsv ?? "")} disabled={!canWrite} onChange={(e) => setField("alwaysAskCsv", e.target.value)} />
            </Field>
            <Toggle label="Allow webhooks" description="Outbound HTTP webhooks (still gated by approval mode)." checked={Boolean(form.allowWebhooks)} disabled={!canWrite} onChange={(v) => setField("allowWebhooks", v)} />
            <Field label="Allowed webhook hosts">
              <Input value={String(form.allowedHostsCsv ?? "")} disabled={!canWrite} onChange={(e) => setField("allowedHostsCsv", e.target.value)} />
            </Field>
            <Field label="MCP servers (JSON)">
              <Textarea className="min-h-[100px] font-mono text-xs" value={String(form.mcpServersJson ?? "[]")} disabled={!canWrite} onChange={(e) => setField("mcpServersJson", e.target.value)} />
            </Field>
            <Field label="Connector grants (JSON)">
              <Textarea className="min-h-[100px] font-mono text-xs" value={String(form.connectorGrantsJson ?? "[]")} disabled={!canWrite} onChange={(e) => setField("connectorGrantsJson", e.target.value)} />
            </Field>
          </div>
        )
      case "model":
        return (
          <div className="space-y-4">
            <Field label="Model choice">
              <Input value={String(form.modelChoice ?? "")} disabled={!canWrite} onChange={(e) => setField("modelChoice", e.target.value)} />
            </Field>
            <Field label="Fallback chain (JSON array)">
              <Textarea className="min-h-[120px] font-mono text-sm" value={String(form.modelFallbackJson ?? "[]")} disabled={!canWrite} onChange={(e) => setField("modelFallbackJson", e.target.value)} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Max steps">
                <Input value={String(form.maxSteps ?? "")} disabled={!canWrite} onChange={(e) => setField("maxSteps", e.target.value)} />
              </Field>
              <Field label="Max tool calls">
                <Input value={String(form.maxToolCalls ?? "")} disabled={!canWrite} onChange={(e) => setField("maxToolCalls", e.target.value)} />
              </Field>
              <Field label="Max seconds">
                <Input value={String(form.maxSeconds ?? "")} disabled={!canWrite} onChange={(e) => setField("maxSeconds", e.target.value)} />
              </Field>
            </div>
          </div>
        )
      case "capabilities":
        return (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              Governed Bot Builder capabilities (SQL, catalog, semantic, publish) are managed in Bot Builder.
            </p>
            <Button variant="outline" asChild><Link href="/bot-builder">Open Bot Builder</Link></Button>
          </div>
        )
      case "permissions":
        return (
          <div className="space-y-4">
            <Field label="Approval level">
              <Select
                value={String(form.approvalLevel ?? "ask") === "require_approval" ? "ask" : String(form.approvalLevel ?? "ask")}
                disabled={!canWrite}
                onValueChange={(v) => setField("approvalLevel", v)}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ask">Ask (approve writes and external actions)</SelectItem>
                  <SelectItem value="edits">Edits (auto-run reads and writes)</SelectItem>
                  <SelectItem value="auto">Auto (ask only for destructive)</SelectItem>
                  <SelectItem value="full">Full (never ask)</SelectItem>
                  <SelectItem value="custom">Custom (tool policy approve risks)</SelectItem>
                  <SelectItem value="manual_only">Manual only (hold every reply)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="Custom approve risks (comma-separated: read, write, external, destructive)">
              <Input value={String(form.approveRisksCsv ?? "")} disabled={!canWrite || form.approvalLevel !== "custom"} onChange={(e) => setField("approveRisksCsv", e.target.value)} />
            </Field>
            <Toggle label="Chief of staff" description="Allow this agent to delegate to teammates." checked={Boolean(form.chiefEnabled)} disabled={!canWrite} onChange={(v) => setField("chiefEnabled", v)} />
            <Toggle label="Review routine runs" description="" checked={Boolean(form.chiefReviewRoutines)} disabled={!canWrite} onChange={(v) => setField("chiefReviewRoutines", v)} />
            <Field label="Max delegations per turn">
              <Input type="number" value={String(form.chiefMaxDelegations ?? 3)} disabled={!canWrite} onChange={(e) => setField("chiefMaxDelegations", e.target.value)} />
            </Field>
          </div>
        )
      case "voice":
        return (
          <Toggle label="Voice enabled" description="Allow voice replies and notes." checked={Boolean(form.voiceEnabled)} disabled={!canWrite} onChange={(v) => setField("voiceEnabled", v)} />
        )
      case "visibility":
        return (
          <Field label="Visibility">
            <Select value={String(form.visibility ?? "everyone")} disabled={!canWrite} onValueChange={(v) => setField("visibility", v)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="everyone">Everyone</SelectItem>
                <SelectItem value="admins">Admins</SelectItem>
                <SelectItem value="people">Selected people</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        )
      case "history":
        return (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Recent setting changes. Restore rolls the listed fields back to their previous values.</p>
            <ul className="space-y-2">
              {revisions.length === 0 ? (
                <li className="text-sm text-muted-foreground">No revisions yet.</li>
              ) : (
                revisions.map((rev) => (
                  <li key={rev.id} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                    <div>
                      <div className="font-medium capitalize">{rev.action}</div>
                      <div className="text-xs text-muted-foreground">
                        {(rev.changedFields || []).join(", ") || "(none)"}
                        {rev.createdAt ? ` · ${new Date(rev.createdAt).toLocaleString()}` : ""}
                      </div>
                    </div>
                    {canWrite && rev.action === "update" ? (
                      <Button size="sm" variant="outline" onClick={() => void onRestore(rev.id)}>
                        Undo
                      </Button>
                    ) : null}
                  </li>
                ))
              )}
            </ul>
          </div>
        )
      case "usage":
        return (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Stat label="Window (days)" value={String(usage?.windowDays ?? "—")} />
              <Stat label="Conversations" value={String(usage?.conversations ?? "—")} />
              <Stat label="Messages" value={String(usage?.messages ?? "—")} />
              <Stat label="Tool calls" value={String(usage?.toolCalls ?? "—")} />
            </div>
            <p className="text-xs text-muted-foreground">
              Last active: {usage?.lastActiveAt ? new Date(usage.lastActiveAt).toLocaleString() : "never"}
            </p>
          </div>
        )
      default:
        return null
    }
  }, [
    agent,
    agentSkills,
    approvedSkills,
    canWrite,
    form,
    kbs,
    preview,
    revisions,
    section,
    setField,
    skillPick,
    usage,
  ])

  async function onSave() {
    if (!canWrite) return
    let modelFallback: unknown = []
    let mcpServers: unknown = []
    let connectorGrants: unknown = []
    try {
      modelFallback = JSON.parse(String(form.modelFallbackJson || "[]"))
      mcpServers = JSON.parse(String(form.mcpServersJson || "[]"))
      connectorGrants = JSON.parse(String(form.connectorGrantsJson || "[]"))
    } catch {
      toast.error("Model fallback, MCP servers, and connector grants must be valid JSON")
      return
    }

    const turnBudget: Record<string, number> = {}
    for (const [key, formKey] of [
      ["maxSteps", "maxSteps"],
      ["maxToolCalls", "maxToolCalls"],
      ["maxSeconds", "maxSeconds"],
    ] as const) {
      const raw = String(form[formKey] ?? "").trim()
      if (raw) {
        const number = Number(raw)
        if (!Number.isFinite(number) || number < 1) {
          toast.error("Turn budget values must be positive numbers")
          return
        }
        turnBudget[key] = number
      }
    }

    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        name: String(form.name || "").trim(),
        title: String(form.title || "").trim() || null,
        description: String(form.description || "").trim() || null,
        instructions: String(form.instructions || ""),
        soul: String(form.soul || ""),
        replyStyle: form.replyStyle,
        modelChoice: form.modelChoice,
        modelFallback,
        approvalLevel: form.approvalLevel,
        visibility: form.visibility,
        browserEnabled: Boolean(form.browserEnabled),
        memoryEnabled: Boolean(form.memoryEnabled),
        voiceEnabled: Boolean(form.voiceEnabled),
        knowledgeBaseId: form.knowledgeBaseId ? form.knowledgeBaseId : null,
        isActive: Boolean(form.isActive),
        cwd: String(form.cwd || "").trim() || null,
        avatar: {
          emoji: String(form.avatarEmoji || "").trim() || null,
          color: String(form.avatarColor || "").trim() || null,
          blurb: String(form.avatarBlurb || "").trim() || null,
        },
        computer: {
          mode: form.computerMode || "none",
          label: String(form.computerLabel || "").trim() || null,
          recordSteps: Boolean(form.recordSteps),
        },
        toolScope: {
          allow: parseCsv(String(form.allowCsv || "")),
          deny: parseCsv(String(form.denyCsv || "")),
          alwaysAllow: parseCsv(String(form.alwaysAllowCsv || "")),
          alwaysAsk: parseCsv(String(form.alwaysAskCsv || "")),
          approveRisks: parseCsv(String(form.approveRisksCsv || "")),
        },
        outboundPolicy: {
          allowWebhooks: Boolean(form.allowWebhooks),
          allowSlack: Boolean(form.allowSlackOutbound),
          requireApproval: Boolean(form.outboundRequireApproval),
          allowedHosts: parseCsv(String(form.allowedHostsCsv || "")),
        },
        slack: {
          enabled: Boolean(form.slackEnabled),
          channelId: String(form.slackChannelId || "").trim() || null,
          botTokenRef: String(form.slackBotTokenRef || "").trim() || null,
          signingSecretRef: String(form.slackSigningSecretRef || "").trim() || null,
          respondToMentions: Boolean(form.slackMentions),
          respondToDms: Boolean(form.slackDms),
        },
        dataRoom: {
          enabled: Boolean(form.dataRoomEnabled),
          provider: String(form.dataRoomProvider || "coneshare"),
          apiKeyRef: String(form.dataRoomApiKeyRef || "").trim() || null,
          folder: String(form.dataRoomFolder || "").trim() || null,
          syncPdfs: Boolean(form.dataRoomSyncPdfs),
        },
        chiefOfStaff: {
          enabled: Boolean(form.chiefEnabled),
          reviewRoutineRuns: Boolean(form.chiefReviewRoutines),
          maxDelegationsPerTurn: Number(form.chiefMaxDelegations || 3),
        },
        mcpServers,
        connectorGrants,
        accessConfig: {
          ...(agent?.accessConfig || {}),
          ...(Object.keys(turnBudget).length ? { turnBudget } : {}),
          toolPolicy: {
            allow: parseCsv(String(form.allowCsv || "")),
            deny: parseCsv(String(form.denyCsv || "")),
            alwaysAllow: parseCsv(String(form.alwaysAllowCsv || "")),
            alwaysAsk: parseCsv(String(form.alwaysAskCsv || "")),
            approveRisks: parseCsv(String(form.approveRisksCsv || "")),
          },
        },
      }
      const response = await updateItem(agentId, payload)
      if (handleApiErrorResponse(response, "Failed to save agent")) return
      toast.success("Saved")
      await load()
      await loadExtras()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 p-8 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading agent…
      </div>
    )
  }

  if (!agent) {
    return (
      <div className="p-8 space-y-4">
        <p className="text-sm text-muted-foreground">Agent not found.</p>
        <Button variant="outline" asChild>
          <Link href="/agents">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back
          </Link>
        </Button>
      </div>
    )
  }

  return (
    <div className="flex-1 p-8 pt-6 space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-2">
          <Button variant="ghost" size="sm" asChild className="-ml-2">
            <Link href="/agents">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Agents
            </Link>
          </Button>
          <h2 className="text-3xl font-bold tracking-tight">{agent.name}</h2>
          <p className="text-sm text-muted-foreground">
            Full bot settings (overview, skills, access, permissions, history, usage, and more).
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => void onSave()} disabled={saving}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Save
          </Button>
        ) : null}
      </div>

      <div className="grid gap-6 lg:grid-cols-[220px_1fr]">
        <nav className="space-y-1 max-h-[70vh] overflow-y-auto">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                section === item.id
                  ? "bg-muted font-medium"
                  : "text-muted-foreground hover:bg-muted/60"
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="rounded-md border p-4 min-h-[320px]">{sectionBody}</div>
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function Toggle({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between rounded-md border p-3 gap-3">
      <div>
        <div className="font-medium text-sm">{label}</div>
        {description ? <div className="text-xs text-muted-foreground">{description}</div> : null}
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-medium mt-1 break-all">{value}</div>
    </div>
  )
}
