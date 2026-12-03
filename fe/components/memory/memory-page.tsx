"use client"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { FormFooter } from "@/components/ui/form-footer"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { listItems as listAgents } from "@/lib/actions/agents/agents-actions"
import {
  appendJournal,
  createItem,
  deleteItem,
  getMemoryTree,
  listItems,
  listTopics,
  runUpkeep,
  updateItem,
} from "@/lib/actions/memory/memory-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { BookOpen, Loader2, Pencil, Pin, PinOff, Plus, Trash2, Wrench } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("MemoryPage")

type MemoryRow = {
  id: string
  title: string
  content: string
  tags: string[]
  kind?: string
  topic?: string | null
  pinned?: boolean
  agentId?: string | null
  entryDate?: string | null
  updatedAt?: string
}

type TopicRow = { topic: string; entries: number }
type AgentOption = { id: string; name: string }
type UpkeepReport = {
  duplicatesRemoved: number
  journalEntriesCompacted: number
  topicSummariesWritten: number
  dryRun: boolean
}

const ALL = "__all__"
const ORG_SCOPE = "__org__"

function parseTags(raw: string): string[] {
  const seen = new Set<string>()
  for (const part of raw.split(",")) {
    const tag = part.trim()
    if (tag) seen.add(tag)
  }
  return Array.from(seen)
}

export function MemoryPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [rows, setRows] = useState<MemoryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [agents, setAgents] = useState<AgentOption[]>([])
  const [topics, setTopics] = useState<TopicRow[]>([])
  const [scope, setScope] = useState<string>(ALL)
  const [kind, setKind] = useState<string>(ALL)
  const [topicFilter, setTopicFilter] = useState<string>(ALL)
  const [search, setSearch] = useState("")
  const [upkeepReport, setUpkeepReport] = useState<UpkeepReport | null>(null)
  const [upkeepBusy, setUpkeepBusy] = useState(false)
  const [journalText, setJournalText] = useState("")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [content, setContent] = useState("")
  const [tagsText, setTagsText] = useState("")
  const [topic, setTopic] = useState("")
  const [formScope, setFormScope] = useState<string>(ORG_SCOPE)
  const [formKind, setFormKind] = useState<string>("note")

  const agentFilter = scope === ALL || scope === ORG_SCOPE ? undefined : scope

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [list, topicList] = await Promise.all([
        listItems<MemoryRow>({
          agentId: agentFilter,
          kind: kind === ALL ? undefined : kind,
          topic: topicFilter === ALL ? undefined : topicFilter,
          q: search.trim() || undefined,
        }),
        listTopics<TopicRow>(agentFilter),
      ])
      if (handleApiErrorResponse(list, "Failed to load memory")) return
      if (list.status === "success") {
        // "Organization" scope hides agent-scoped rows client-side (API returns org + agent rows).
        const data = list.data || []
        setRows(scope === ORG_SCOPE ? data.filter((r) => !r.agentId) : data)
      }
      if (topicList.status === "success") setTopics(topicList.data || [])
    } catch (error) {
      logger.forMethod("refresh").error("Load failed", error as Error)
      toast.error("Failed to load memory")
    } finally {
      setLoading(false)
    }
  }, [agentFilter, kind, topicFilter, search, scope])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    void (async () => {
      const res = await listAgents<AgentOption>()
      if (res.status === "success") setAgents(res.data || [])
    })()
  }, [])

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setContent("")
    setTagsText("")
    setTopic("")
    setFormKind("note")
    setFormScope(agentFilter ?? ORG_SCOPE)
    setOpen(true)
  }

  function openEdit(row: MemoryRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setContent(row.content)
    setTagsText((row.tags || []).join(", "))
    setTopic(row.topic || "")
    setFormKind(row.kind || "note")
    setFormScope(row.agentId || ORG_SCOPE)
    setOpen(true)
  }

  const isValid = Boolean(title.trim() && content.trim())

  async function onSave() {
    if (!isValid) {
      toast.error("Title and content are required")
      return
    }
    setSaving(true)
    try {
      const payload = {
        title: title.trim(),
        content: content.trim(),
        tags: parseTags(tagsText),
        topic: topic.trim() || null,
      }
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem({
            ...payload,
            kind: formKind,
            agentId: formScope === ORG_SCOPE ? null : formScope,
          })
      if (handleApiErrorResponse(response, "Failed to save memory entry")) return
      toast.success(editingId ? "Memory entry updated" : "Memory entry created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("Save failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    try {
      const response = await deleteItem(id)
      if (handleApiErrorResponse(response, "Failed to delete memory entry")) return
      toast.success("Deleted")
      await refresh()
    } catch (error) {
      logger.forMethod("onDelete").error("Delete failed", error as Error)
      toast.error("Delete failed")
    }
  }

  async function onTogglePin(row: MemoryRow) {
    const response = await updateItem(row.id, { pinned: !row.pinned })
    if (handleApiErrorResponse(response, "Failed to update pin")) return
    await refresh()
  }

  async function onAddJournal() {
    if (!journalText.trim()) return
    const response = await appendJournal({
      content: journalText.trim(),
      agentId: agentFilter ?? null,
    })
    if (handleApiErrorResponse(response, "Failed to add journal entry")) return
    toast.success("Journal entry added")
    setJournalText("")
    await refresh()
  }

  async function onUpkeep(dryRun: boolean) {
    setUpkeepBusy(true)
    try {
      const response = await runUpkeep<UpkeepReport>({
        agentId: agentFilter ?? null,
        dryRun,
      })
      if (handleApiErrorResponse(response, "Memory upkeep failed")) return
      if (response.status === "success") {
        setUpkeepReport(response.data)
        if (!dryRun) await refresh()
      }
    } finally {
      setUpkeepBusy(false)
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Memory</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Hosted memory (MEMORY.md tree + topics): org/agent/team notes, journal, tidy/upkeep, and revision revert.
          </p>
        </div>
        <div className="flex gap-2">
          {canWrite ? (
            <Button
              variant="outline"
              onClick={() =>
                void getMemoryTree().then((res) => {
                  if (handleApiErrorResponse(res, "Failed to load tree")) return
                  const count = (res.data as { entryCount?: number } | undefined)?.entryCount ?? 0
                  toast.message(`Memory tree · ${count} entries`)
                })
              }
            >
              Show tree
            </Button>
          ) : null}
          {canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New entry
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="w-48 space-y-1">
          <Label>Scope</Label>
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger aria-label="Scope">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All</SelectItem>
              <SelectItem value={ORG_SCOPE}>Organization</SelectItem>
              {agents.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="w-40 space-y-1">
          <Label>Kind</Label>
          <Select value={kind} onValueChange={setKind}>
            <SelectTrigger aria-label="Kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All</SelectItem>
              <SelectItem value="note">Notes</SelectItem>
              <SelectItem value="topic">Topics</SelectItem>
              <SelectItem value="journal">Journal</SelectItem>
              <SelectItem value="team">Team</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="w-48 space-y-1">
          <Label>Topic</Label>
          <Select value={topicFilter} onValueChange={setTopicFilter}>
            <SelectTrigger aria-label="Topic">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All topics</SelectItem>
              {topics.map((t) => (
                <SelectItem key={t.topic} value={t.topic}>
                  {t.topic} ({t.entries})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-[12rem] flex-1 space-y-1">
          <Label htmlFor="memory-search">Search</Label>
          <Input
            id="memory-search"
            value={search}
            placeholder="Search memory…"
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      {canWrite ? (
        <div className="space-y-3 rounded-md border p-3">
          <div className="flex items-center gap-2 text-sm font-medium">
            <BookOpen className="h-4 w-4" /> Journal
          </div>
          <div className="flex gap-2">
            <Input
              value={journalText}
              placeholder="Add a journal entry for today…"
              onChange={(event) => setJournalText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void onAddJournal()
              }}
            />
            <Button variant="secondary" disabled={!journalText.trim()} onClick={() => void onAddJournal()}>
              Add
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Wrench className="h-4 w-4" />
            Upkeep removes duplicates and compacts old journal days into topic summaries.
            <Button size="sm" variant="outline" disabled={upkeepBusy} onClick={() => void onUpkeep(true)}>
              Preview
            </Button>
            <Button size="sm" variant="outline" disabled={upkeepBusy} onClick={() => void onUpkeep(false)}>
              Run upkeep
            </Button>
            {upkeepReport ? (
              <span>
                {upkeepReport.dryRun ? "Would remove" : "Removed"} {upkeepReport.duplicatesRemoved} duplicates,
                compact {upkeepReport.journalEntriesCompacted} journal entries,{" "}
                {upkeepReport.topicSummariesWritten} topic summaries.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No memory entries yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  {row.pinned ? <Pin className="h-3.5 w-3.5 text-primary" /> : null}
                  {row.title}
                  <Badge variant="outline">{row.kind || "note"}</Badge>
                  <Badge variant="outline">
                    {row.agentId
                      ? agents.find((a) => a.id === row.agentId)?.name ?? "Agent"
                      : "Organization"}
                  </Badge>
                  {row.topic ? <Badge variant="secondary">#{row.topic}</Badge> : null}
                </div>
                <div className="text-sm text-muted-foreground line-clamp-3 whitespace-pre-wrap">
                  {row.content}
                </div>
                {row.tags?.length ? (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {row.tags.map((tag) => (
                      <Badge key={tag} variant="secondary">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`${row.pinned ? "Unpin" : "Pin"} ${row.title}`}
                    onClick={() => void onTogglePin(row)}
                  >
                    {row.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Edit ${row.title}`}
                    onClick={() => openEdit(row)}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${row.title}`}
                    onClick={() => void onDelete(row.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit memory entry" : "New memory entry"}</DialogTitle>
            <DialogDescription>
              Tags are comma-separated (for example: onboarding, billing).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="memory-title">Title</Label>
              <Input
                id="memory-title"
                value={title}
                maxLength={255}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="memory-content">Content</Label>
              <Textarea
                id="memory-content"
                rows={8}
                value={content}
                onChange={(event) => setContent(event.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label>Scope</Label>
                <Select value={formScope} onValueChange={setFormScope} disabled={Boolean(editingId)}>
                  <SelectTrigger aria-label="Entry scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ORG_SCOPE}>Organization</SelectItem>
                    {agents.map((agent) => (
                      <SelectItem key={agent.id} value={agent.id}>
                        {agent.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Kind</Label>
                <Select value={formKind} onValueChange={setFormKind} disabled={Boolean(editingId)}>
                  <SelectTrigger aria-label="Entry kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="note">Note</SelectItem>
                    <SelectItem value="topic">Topic summary</SelectItem>
                    <SelectItem value="journal">Journal</SelectItem>
                    <SelectItem value="team">Team memory</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="memory-topic">Topic</Label>
              <Input
                id="memory-topic"
                value={topic}
                maxLength={128}
                placeholder="e.g. billing"
                onChange={(event) => setTopic(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="memory-tags">Tags</Label>
              <Input
                id="memory-tags"
                value={tagsText}
                placeholder="tag-one, tag-two"
                onChange={(event) => setTagsText(event.target.value)}
              />
            </div>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editingId ? "Save" : "Create"}
              isSaving={saving}
              isDirty={isValid}
              isValid={isValid}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
