"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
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
  discardBotDraft,
  getBotTypes,
  getBuilderBot,
  listBuilderBots,
  listBuilderTeams,
  listBuilderTemplates,
  listBuilderTools,
  listMappingSets,
  listSqlConnectors,
  publishBot,
  rollbackBot,
  saveBotDraft,
  setBotState,
  validateBot,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { listKnowledgeBases } from "@/lib/actions/knowledge-base/knowledge-base-actions"
import { Settings2 } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import {
  BOT_TYPE_LABELS,
  CheckList,
  EmptyRow,
  IssueList,
  LoadingRow,
  StatusBadge,
  TabHeader,
  callApi,
  formatDate,
  splitList,
  type BotConfig,
  type BotDetail,
  type BotSummary,
  type BotTypes,
  type ConfigVersion,
  type Connector,
  type Issue,
  type MappingSet,
} from "./builder-shared"

type Reference = { id: string; name: string }
type TemplateRef = { id: string; name: string; botType: string; config: BotConfig; status: string }
type Refs = {
  types: BotTypes
  mappingSets: MappingSet[]
  connectors: Connector[]
  tools: { id: string; name: string; disabled: boolean }[]
  teams: Reference[]
  knowledgeBases: Reference[]
  templates: TemplateRef[]
  bots: BotSummary[]
}

const NONE = "__none__"

//#region Capability editor helpers
function CapabilitySection({
  title,
  description,
  mode,
  enabled,
  onToggle,
  children,
}: {
  title: string
  description: string
  mode: string
  enabled: boolean
  onToggle: (value: boolean) => void
  children?: ReactNode
}) {
  const id = `cap-${title.replace(/\W+/gu, "-").toLowerCase()}`
  return (
    <section className="space-y-3 rounded-md border p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Label htmlFor={id} className="font-medium">
              {title}
            </Label>
            {mode === "review" ? <Badge variant="outline">Admin publishes</Badge> : null}
          </div>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <Switch id={id} checked={enabled} onCheckedChange={onToggle} aria-label={`Enable ${title}`} />
      </div>
      {enabled && children ? <div className="space-y-3 border-t pt-3">{children}</div> : null}
    </section>
  )
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={htmlFor} className="text-xs">
        {label}
      </Label>
      {children}
    </div>
  )
}

function SimpleSelect({ id, value, options, onChange }: { id: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function NumberField({ id, label, value, onChange }: { id: string; label: string; value: number | null | undefined; onChange: (value: number | null) => void }) {
  return (
    <Field label={label} htmlFor={id}>
      <Input
        id={id}
        type="number"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
      />
    </Field>
  )
}
//#endregion

function CapabilityEditor({
  config,
  refs,
  canManage,
  onChange,
  agentId,
}: {
  config: BotConfig
  refs: Refs
  canManage: boolean
  onChange: (next: BotConfig) => void
  agentId: string
}) {
  const caps = config.capabilities
  const modes = refs.types.policy.modes
  const patch = (key: string, value: Record<string, unknown>) =>
    onChange({ ...config, capabilities: { ...caps, [key]: { ...caps[key], ...value } } })
  const modeOf = (key: string) => (canManage ? "publish" : modes[key] ?? "publish")
  const approvedSets = refs.mappingSets.filter((m) => m.status === "approved")
  const setOptions = approvedSets.map((m) => ({ value: m.setKey, label: m.name }))
  const section = (key: string) => refs.types.capabilities.find((c) => c.key === key)
  const hidden = (key: string) => !canManage && modes[key] === "hidden"

  const wrap = (key: string, children?: ReactNode) => {
    const info = section(key)
    if (!info || hidden(key)) return null
    return (
      <CapabilitySection
        key={key}
        title={info.title}
        description={info.description}
        mode={modeOf(key)}
        enabled={Boolean(caps[key]?.enabled)}
        onToggle={(enabled) => patch(key, { enabled })}
      >
        {children}
      </CapabilitySection>
    )
  }

  const toggleScope = (scopes: string[]) => patch("longTermMemory", { scopes })

  return (
    <div className="space-y-3">
      {wrap(
        "conversationMemory",
        <div className="grid grid-cols-2 gap-3">
          <NumberField id="cm-limit" label="Recent messages kept" value={caps.conversationMemory.recentMessageLimit} onChange={(v) => patch("conversationMemory", { recentMessageLimit: v ?? 40 })} />
          <Field label="Summaries" htmlFor="cm-summary">
            <SimpleSelect id="cm-summary" value={caps.conversationMemory.summaryStrategy} options={[{ value: "rolling", label: "Rolling" }, { value: "none", label: "None" }]} onChange={(summaryStrategy) => patch("conversationMemory", { summaryStrategy })} />
          </Field>
          <NumberField id="cm-retention" label="Retention (days)" value={caps.conversationMemory.retentionDays} onChange={(retentionDays) => patch("conversationMemory", { retentionDays })} />
        </div>
      )}
      {wrap(
        "longTermMemory",
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Access" htmlFor="ltm-access">
              <SimpleSelect id="ltm-access" value={caps.longTermMemory.access} options={[{ value: "read", label: "Read" }, { value: "read_write", label: "Read and write" }]} onChange={(access) => patch("longTermMemory", { access })} />
            </Field>
            <NumberField id="ltm-retention" label="Retention (days)" value={caps.longTermMemory.retentionDays} onChange={(retentionDays) => patch("longTermMemory", { retentionDays })} />
          </div>
          <Field label="Scopes" htmlFor="ltm-scopes">
            <CheckList
              idPrefix="ltm-scope"
              options={[{ value: "user", label: "User" }, { value: "team", label: "Team" }, { value: "organization", label: "Organization" }]}
              selected={caps.longTermMemory.scopes}
              onChange={toggleScope}
            />
          </Field>
        </>
      )}
      {wrap(
        "rag",
        <>
          <Field label="Knowledge bases" htmlFor="rag-spaces">
            <CheckList
              idPrefix="rag-kb"
              options={refs.knowledgeBases.map((k) => ({ value: k.id, label: k.name }))}
              selected={caps.rag.knowledgeSpaceIds}
              onChange={(knowledgeSpaceIds) => patch("rag", { knowledgeSpaceIds })}
              empty="No knowledge bases available."
            />
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <NumberField id="rag-max" label="Max results" value={caps.rag.maxResults} onChange={(v) => patch("rag", { maxResults: v ?? 5 })} />
            <Field label="Strategy" htmlFor="rag-strategy">
              <SimpleSelect id="rag-strategy" value={caps.rag.strategy} options={[{ value: "hybrid", label: "Hybrid" }, { value: "lexical", label: "Lexical" }]} onChange={(strategy) => patch("rag", { strategy })} />
            </Field>
            <Field label="Citations" htmlFor="rag-citations">
              <SimpleSelect id="rag-citations" value={caps.rag.citations} options={[{ value: "required", label: "Required" }, { value: "optional", label: "Optional" }]} onChange={(citations) => patch("rag", { citations })} />
            </Field>
          </div>
        </>
      )}
      {wrap(
        "sqlKnowledge",
        <Field label="Approved mapping sets" htmlFor="sqlk-sets">
          <CheckList idPrefix="sqlk-set" options={setOptions} selected={caps.sqlKnowledge.mappingSetIds} onChange={(mappingSetIds) => patch("sqlKnowledge", { mappingSetIds })} empty="No approved mapping sets yet." />
        </Field>
      )}
      {wrap(
        "sqlExecution",
        <>
          <Field label="Connection" htmlFor="sqle-connector">
            <Select value={caps.sqlExecution.connectorId ?? NONE} onValueChange={(v) => patch("sqlExecution", { connectorId: v === NONE ? null : v })}>
              <SelectTrigger id="sqle-connector">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Choose a connection</SelectItem>
                {refs.connectors.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                    {c.disabled ? " (disabled)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Approved mapping sets" htmlFor="sqle-sets">
            <CheckList
              idPrefix="sqle-set"
              options={approvedSets.filter((m) => !caps.sqlExecution.connectorId || m.connectorId === caps.sqlExecution.connectorId).map((m) => ({ value: m.setKey, label: m.name }))}
              selected={caps.sqlExecution.mappingSetIds}
              onChange={(mappingSetIds) => patch("sqlExecution", { mappingSetIds })}
              empty="No approved mapping sets for this connection."
            />
          </Field>
          <Field label="Allowed objects (one per line; blank allows every mapped object)" htmlFor="sqle-objects">
            <Textarea id="sqle-objects" value={caps.sqlExecution.allowedObjects.join("\n")} onChange={(e) => patch("sqlExecution", { allowedObjects: splitList(e.target.value) })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <NumberField id="sqle-rows" label="Max rows" value={caps.sqlExecution.maxRows} onChange={(v) => patch("sqlExecution", { maxRows: v ?? 200 })} />
            <NumberField id="sqle-timeout" label="Timeout (ms)" value={caps.sqlExecution.timeoutMs} onChange={(v) => patch("sqlExecution", { timeoutMs: v ?? 15000 })} />
          </div>
        </>
      )}
      {wrap(
        "workflowContext",
        <Field label="Run history" htmlFor="wf-history">
          <SimpleSelect id="wf-history" value={caps.workflowContext.history} options={[{ value: "own", label: "Own runs" }, { value: "team", label: "Team runs" }]} onChange={(history) => patch("workflowContext", { history })} />
        </Field>
      )}
      {wrap(
        "episodicMemory",
        <div className="grid grid-cols-3 gap-3">
          <Field label="Access" htmlFor="ep-access">
            <SimpleSelect id="ep-access" value={caps.episodicMemory.access} options={[{ value: "read", label: "Read" }, { value: "read_write", label: "Read and write" }]} onChange={(access) => patch("episodicMemory", { access })} />
          </Field>
          <Field label="Scope" htmlFor="ep-scope">
            <SimpleSelect id="ep-scope" value={caps.episodicMemory.scope} options={[{ value: "own", label: "Own" }, { value: "team", label: "Team" }]} onChange={(scope) => patch("episodicMemory", { scope })} />
          </Field>
          <NumberField id="ep-retention" label="Retention (days)" value={caps.episodicMemory.retentionDays} onChange={(retentionDays) => patch("episodicMemory", { retentionDays })} />
        </div>
      )}
      {wrap(
        "sharedTaskMemory",
        <Field label="Access" htmlFor="stm-access">
          <SimpleSelect id="stm-access" value={caps.sharedTaskMemory.access} options={[{ value: "read", label: "Read" }, { value: "read_publish", label: "Read and publish" }]} onChange={(access) => patch("sharedTaskMemory", { access })} />
        </Field>
      )}
      {wrap(
        "taskExecution",
        <Field label="Tools" htmlFor="te-tools">
          <CheckList idPrefix="te-tool" options={refs.tools.map((t) => ({ value: t.id, label: t.disabled ? `${t.name} (disabled)` : t.name }))} selected={caps.taskExecution.toolIds} onChange={(toolIds) => patch("taskExecution", { toolIds })} empty="No tools registered yet." />
        </Field>
      )}
      {wrap(
        "delegation",
        <>
          <Field label="Scope" htmlFor="del-scope">
            <Select value={caps.delegation.scope ?? NONE} onValueChange={(v) => patch("delegation", { scope: v === NONE ? null : v })}>
              <SelectTrigger id="del-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Choose a scope</SelectItem>
                <SelectItem value="listed">Only the bots listed below</SelectItem>
                <SelectItem value="accessible">Any bot the user can access</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {caps.delegation.scope === "listed" ? (
            <Field label="Bots" htmlFor="del-agents">
              <CheckList
                idPrefix="del-agent"
                options={refs.bots.filter((b) => b.id !== agentId && b.state === "active").map((b) => ({ value: b.id, label: b.name }))}
                selected={caps.delegation.agentIds}
                onChange={(agentIds) => patch("delegation", { agentIds })}
                empty="No other published bots yet."
              />
            </Field>
          ) : null}
        </>
      )}
      <section className="space-y-3 rounded-md border p-4">
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="access-everyone" className="font-medium">
              Available to everyone
            </Label>
            <p className="text-xs text-muted-foreground">Otherwise only the selected teams and people can use this bot.</p>
          </div>
          <Switch id="access-everyone" checked={config.access.everyone} onCheckedChange={(everyone) => onChange({ ...config, access: { ...config.access, everyone } })} />
        </div>
        {!config.access.everyone ? (
          <>
            <Field label="Teams" htmlFor="access-teams">
              <CheckList idPrefix="access-team" options={refs.teams.map((t) => ({ value: t.id, label: t.name }))} selected={config.access.teams} onChange={(teams) => onChange({ ...config, access: { ...config.access, teams } })} empty="No teams yet." />
            </Field>
            <Field label="People (emails, comma separated)" htmlFor="access-people">
              <Input id="access-people" value={config.access.people.join(", ")} onChange={(e) => onChange({ ...config, access: { ...config.access, people: splitList(e.target.value) } })} />
            </Field>
          </>
        ) : null}
      </section>
    </div>
  )
}

function BotEditor({
  bot,
  refs,
  canWrite,
  canManage,
  onChanged,
}: {
  bot: BotSummary
  refs: Refs
  canWrite: boolean
  canManage: boolean
  onChanged: () => void
}) {
  const [detail, setDetail] = useState<BotDetail | null>(null)
  const [config, setConfig] = useState<BotConfig | null>(null)
  const [note, setNote] = useState("")
  const [issues, setIssues] = useState<Issue[] | null>(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)

  function defaultFor(botType: string): BotConfig {
    return refs.types.botTypes.find((t) => t.key === botType)?.defaultConfig ?? refs.types.botTypes[0]?.defaultConfig
  }

  async function load() {
    const result = await callApi(() => getBuilderBot<BotDetail>(bot.id), "Failed to load bot")
    if (!result.ok) return
    const data = result.data
    setDetail(data)
    const source: ConfigVersion | null = data.draft ?? data.published
    setConfig(source ? source.config : defaultFor(bot.botType ?? "custom"))
    setNote(data.draft?.note ?? "")
    setIssues(data.draft?.issues ?? null)
    setDirty(!source)
  }

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!detail || !config) return <LoadingRow />

  const readOnly = !canWrite
  const baseVersion = detail.published?.version ?? null
  const hasDraft = Boolean(detail.draft) || dirty

  function change(next: BotConfig) {
    setConfig(next)
    setDirty(true)
    setIssues(null)
  }

  async function persistDraft(): Promise<boolean> {
    if (!config) return false
    const result = await callApi(() => saveBotDraft<ConfigVersion>(bot.id, { config, note, baseVersion }), "Failed to save draft")
    if (!result.ok) return false
    setDirty(false)
    return true
  }

  async function run(action: () => Promise<boolean>) {
    setBusy(true)
    try {
      if (await action()) {
        await load()
        onChanged()
      }
    } finally {
      setBusy(false)
    }
  }

  const onSave = () =>
    run(async () => {
      const ok = await persistDraft()
      if (ok) toast.success("Draft saved")
      return ok
    })

  const onValidate = () =>
    run(async () => {
      if (dirty && !(await persistDraft())) return false
      const result = await callApi(() => validateBot<ConfigVersion>(bot.id), "Validation failed")
      if (result.ok) setIssues(result.data.issues ?? [])
      return result.ok
    })

  const onPublish = () =>
    run(async () => {
      if (dirty && !(await persistDraft())) return false
      const result = await callApi(() => publishBot<ConfigVersion>(bot.id, { baseVersion }), "Publish failed", "Published")
      return result.ok
    })

  const onDiscard = () =>
    run(async () => {
      const result = await callApi(() => discardBotDraft(bot.id), "Failed to discard draft", "Draft discarded")
      return result.ok
    })

  const onRollback = (version: number) =>
    run(async () => {
      const result = await callApi(() => rollbackBot<ConfigVersion>(bot.id, version), "Rollback failed", `Restored version ${version} as a new version`)
      return result.ok
    })

  const onState = (state: string) =>
    run(async () => {
      const result = await callApi(() => setBotState(bot.id, state), "Failed to change state", `Bot ${state}`)
      return result.ok
    })

  function applyTemplate(templateId: string) {
    const template = refs.templates.find((t) => t.id === templateId)
    if (!template) return
    const next = template.config && Object.keys(template.config).length > 0 ? template.config : defaultFor(template.botType)
    change(next)
  }

  const activeTemplates = refs.templates.filter((t) => t.status === "active")

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge status={detail.state} />
        <span className="text-muted-foreground">
          {detail.published ? `Published v${detail.published.version}` : "Never published"}
          {detail.draft ? ` · draft v${detail.draft.version}` : ""}
        </span>
        {detail.published ? (
          <div className="ml-auto flex items-center gap-2">
            <Label htmlFor="bot-state" className="text-xs">
              State
            </Label>
            <div className="w-36">
              <SimpleSelect
                id="bot-state"
                value={detail.state ?? "active"}
                options={[{ value: "active", label: "Active" }, { value: "disabled", label: "Disabled" }, { value: "archived", label: "Archived" }]}
                onChange={(state) => void onState(state)}
              />
            </div>
          </div>
        ) : null}
      </div>

      {!readOnly ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Bot type" htmlFor="bot-type">
            <SimpleSelect
              id="bot-type"
              value={config.botType}
              options={Object.entries(BOT_TYPE_LABELS).map(([value, label]) => ({ value, label }))}
              onChange={(botType) => change({ ...defaultFor(botType), access: config.access })}
            />
          </Field>
          <Field label="Start from template" htmlFor="bot-template">
            <Select value={NONE} onValueChange={(value) => value !== NONE && applyTemplate(value)}>
              <SelectTrigger id="bot-template">
                <SelectValue placeholder="Choose a template" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Choose a template</SelectItem>
                {activeTemplates.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
      ) : null}

      <fieldset disabled={readOnly || busy} className="space-y-3">
        <CapabilityEditor config={config} refs={refs} canManage={canManage} onChange={change} agentId={bot.id} />
        <Field label="Change note" htmlFor="bot-note">
          <Input id="bot-note" value={note} maxLength={500} onChange={(e) => { setNote(e.target.value); setDirty(true) }} />
        </Field>
      </fieldset>

      {issues ? (
        issues.length === 0 ? (
          <p className="text-sm text-emerald-600 dark:text-emerald-400">Validation passed.</p>
        ) : (
          <IssueList issues={issues} />
        )
      ) : null}

      {canWrite ? (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          {detail.draft ? (
            <Button variant="ghost" disabled={busy} onClick={() => void onDiscard()}>
              Discard draft
            </Button>
          ) : null}
          <Button variant="outline" disabled={busy || !dirty} onClick={() => void onSave()}>
            Save draft
          </Button>
          <Button variant="outline" disabled={busy || !hasDraft} onClick={() => void onValidate()}>
            Validate
          </Button>
          <Button disabled={busy || !hasDraft} onClick={() => void onPublish()}>
            Publish
          </Button>
        </div>
      ) : null}

      {detail.versions.length > 0 ? (
        <section className="space-y-2">
          <h4 className="text-sm font-medium">Versions</h4>
          <ul className="divide-y rounded-md border text-sm" data-testid="bot-versions">
            {detail.versions.map((version) => (
              <li key={version.version} className="flex items-center justify-between gap-4 p-3">
                <div className="flex items-center gap-2">
                  <span className="font-medium">v{version.version}</span>
                  <StatusBadge status={version.status} />
                  <span className="text-xs text-muted-foreground">
                    {formatDate(version.publishedAt ?? version.createdAt)}
                    {version.note ? ` · ${version.note}` : ""}
                  </span>
                </div>
                {canWrite && version.status === "superseded" ? (
                  <Button variant="outline" size="sm" disabled={busy || Boolean(detail.draft)} onClick={() => void onRollback(version.version)}>
                    Restore
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}

export function BotsTab({ canWrite, canManage }: { canWrite: boolean; canManage: boolean }) {
  const bots = useMountOnceList<BotSummary>(() => listBuilderBots<BotSummary>(), "bots")
  const [refs, setRefs] = useState<Refs | null>(null)
  const [selected, setSelected] = useState<BotSummary | null>(null)
  const [loadingRefs, setLoadingRefs] = useState(false)

  async function loadRefs(): Promise<Refs | null> {
    setLoadingRefs(true)
    try {
      const [types, mappingSets, connectors, tools, teams, templates, kbs] = await Promise.all([
        callApi(() => getBotTypes<BotTypes>(), "Failed to load bot types"),
        callApi(() => listMappingSets<MappingSet>(), "Failed to load mapping sets"),
        callApi(() => listSqlConnectors<Connector>(), "Failed to load connections"),
        callApi(() => listBuilderTools<Refs["tools"][number]>(), "Failed to load tools"),
        callApi(() => listBuilderTeams<Reference>(), "Failed to load teams"),
        callApi(() => listBuilderTemplates<TemplateRef>(), "Failed to load templates"),
        listKnowledgeBases().catch(() => null),
      ])
      if (!types.ok) return null
      const next: Refs = {
        types: types.data,
        mappingSets: mappingSets.ok ? mappingSets.data : [],
        connectors: connectors.ok ? connectors.data : [],
        tools: tools.ok ? tools.data : [],
        teams: teams.ok ? teams.data : [],
        templates: templates.ok ? templates.data : [],
        knowledgeBases: kbs && kbs.status === "success" ? (kbs.data ?? []).map((k) => ({ id: String(k.id), name: String(k.name) })) : [],
        bots: bots.rows,
      }
      setRefs(next)
      return next
    } finally {
      setLoadingRefs(false)
    }
  }

  async function onConfigure(bot: BotSummary) {
    const loaded = await loadRefs()
    if (loaded) setSelected(bot)
  }

  return (
    <div className="space-y-4">
      <TabHeader
        title="Bots"
        description="Agents and the typed capability configuration they run with. Edits are saved as drafts and published as immutable versions that can be restored."
      />
      {bots.loading ? (
        <LoadingRow />
      ) : bots.rows.length === 0 ? (
        <EmptyRow>No agents yet. Create an agent first, then configure its capabilities here.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="bots-list">
          {bots.rows.map((bot) => (
            <li key={bot.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{bot.name}</span>
                  {bot.botType ? <Badge variant="outline">{BOT_TYPE_LABELS[bot.botType] ?? bot.botType}</Badge> : null}
                  <StatusBadge status={bot.state} />
                  {bot.draftVersion ? <Badge variant="secondary">Draft v{bot.draftVersion}</Badge> : null}
                </div>
                <p className="text-sm text-muted-foreground">
                  {bot.publishedVersion ? `Published v${bot.publishedVersion}` : "Not published"}
                  {bot.description ? ` · ${bot.description}` : ""}
                </p>
              </div>
              <Button variant="outline" size="sm" disabled={loadingRefs} onClick={() => void onConfigure(bot)}>
                <Settings2 className="mr-2 h-4 w-4" />
                {canWrite ? "Configure" : "View"}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={selected !== null && refs !== null} onOpenChange={(next) => !next && setSelected(null)}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{selected?.name}</DialogTitle>
            <DialogDescription>Capabilities, access and version history.</DialogDescription>
          </DialogHeader>
          {selected && refs ? (
            <BotEditor
              key={selected.id}
              bot={selected}
              refs={{ ...refs, bots: bots.rows }}
              canWrite={canWrite}
              canManage={canManage}
              onChanged={() => void bots.refresh()}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
