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
import { FormFooter } from "@/components/ui/form-footer"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  addMeetingCard,
  createItem,
  deleteItem,
  joinMeeting,
  listItems,
  saveMeetingNotes,
  transcribeMeeting,
  updateItem,
} from "@/lib/actions/meetings/meetings-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("MeetingsPage")

const STATUSES = ["scheduled", "in_progress", "completed", "cancelled"] as const
const PLATFORMS = ["meet", "teams", "jitsi", "other"] as const

type LiveCard = { id?: string; kind?: string; title?: string; body?: string; createdAt?: string }
type MeetingRow = {
  id: string
  title: string
  notes?: string | null
  scheduledAt?: string | null
  status: string
  platform?: string | null
  meetingUrl?: string | null
  structuredNotes?: Record<string, unknown>
  liveCards?: LiveCard[]
  transcriptText?: string | null
  joinMode?: string
  joinError?: string | null
}

function toLocalInputValue(iso?: string | null): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

function formatDate(value?: string | null): string {
  if (!value) return "Not scheduled"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function MeetingsPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const { rows, loading, refresh } = useMountOnceList<MeetingRow>(
    () => listItems<MeetingRow>(),
    "meetings"
  )
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [notes, setNotes] = useState("")
  const [scheduledAt, setScheduledAt] = useState("")
  const [status, setStatus] = useState<string>("scheduled")
  const [platform, setPlatform] = useState<string>("meet")
  const [meetingUrl, setMeetingUrl] = useState("")
  const [summary, setSummary] = useState("")
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const selected = rows.find((row) => row.id === selectedId) || null

  function openCreate() {
    setEditingId(null)
    setTitle("")
    setNotes("")
    setScheduledAt("")
    setStatus("scheduled")
    setPlatform("meet")
    setMeetingUrl("")
    setSummary("")
    setOpen(true)
  }

  function openEdit(row: MeetingRow) {
    setEditingId(row.id)
    setTitle(row.title)
    setNotes(row.notes ?? "")
    setScheduledAt(toLocalInputValue(row.scheduledAt))
    setStatus(row.status || "scheduled")
    setPlatform(row.platform || "meet")
    setMeetingUrl(row.meetingUrl || "")
    setSummary(String(row.structuredNotes?.summary || ""))
    setOpen(true)
  }

  async function onSave() {
    if (!title.trim()) {
      toast.error("Title is required")
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        notes: notes.trim() || null,
        status,
        platform,
        meetingUrl: meetingUrl.trim() || null,
        scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : null,
      }
      const response = editingId
        ? await updateItem(editingId, payload)
        : await createItem(payload)
      if (handleApiErrorResponse(response, "Failed to save meeting")) return
      if (editingId && summary.trim()) {
        await saveMeetingNotes(editingId, { summary: summary.trim() })
      }
      toast.success(editingId ? "Meeting updated" : "Meeting created")
      setOpen(false)
      await refresh()
    } catch (error) {
      logger.forMethod("onSave").error("failed", error as Error)
      toast.error("Save failed")
    } finally {
      setSaving(false)
    }
  }

  async function onDelete(id: string) {
    const response = await deleteItem(id)
    if (handleApiErrorResponse(response, "Failed to delete")) return
    toast.success("Deleted")
    if (selectedId === id) setSelectedId(null)
    await refresh()
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Meetings</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Hosted meetbot flow: join (stub), transcribe, live cards, structured notes.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" />
            New meeting
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[1.1fr_1fr]">
          <ul className="divide-y rounded-md border">
            {rows.length === 0 ? (
              <li className="p-4 text-sm text-muted-foreground">No meetings yet.</li>
            ) : (
              rows.map((row) => (
                <li key={row.id} className="p-4 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <button type="button" className="text-left" onClick={() => setSelectedId(row.id)}>
                      <div className="font-medium">{row.title}</div>
                      <div className="text-xs text-muted-foreground">
                        {formatDate(row.scheduledAt)} · {row.platform || "platform?"}
                      </div>
                    </button>
                    <Badge variant="secondary">{row.status}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {canWrite ? (
                      <>
                        <Button size="sm" variant="outline" onClick={() => void joinMeeting(row.id).then(() => refresh())}>
                          Join
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => void transcribeMeeting(row.id).then(() => refresh())}>
                          Transcribe
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void addMeetingCard(row.id, {
                              kind: "note",
                              title: "Live card",
                              body: "Manual live card from hosted UI",
                            }).then(() => refresh())
                          }
                        >
                          Add card
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => openEdit(row)}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void onDelete(row.id)}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </>
                    ) : null}
                  </div>
                </li>
              ))
            )}
          </ul>

          <div className="rounded-md border p-4 space-y-3 min-h-[240px]">
            {!selected ? (
              <p className="text-sm text-muted-foreground">Select a meeting to see live cards and transcript.</p>
            ) : (
              <>
                <div>
                  <h3 className="font-medium">{selected.title}</h3>
                  <p className="text-xs text-muted-foreground">
                    join={selected.joinMode || "stub"}
                    {selected.joinError ? ` · ${selected.joinError}` : ""}
                  </p>
                </div>
                <div>
                  <h4 className="text-sm font-medium mb-1">Live cards</h4>
                  <ul className="space-y-2">
                    {(selected.liveCards || []).length === 0 ? (
                      <li className="text-sm text-muted-foreground">No cards yet.</li>
                    ) : (
                      (selected.liveCards || []).slice().reverse().map((card, idx) => (
                        <li key={card.id || idx} className="rounded border p-2 text-sm">
                          <div className="font-medium">{card.title || card.kind}</div>
                          <p className="text-muted-foreground">{card.body}</p>
                        </li>
                      ))
                    )}
                  </ul>
                </div>
                <div>
                  <h4 className="text-sm font-medium mb-1">Transcript</h4>
                  <pre className="whitespace-pre-wrap break-words rounded bg-muted p-3 text-xs max-h-48 overflow-y-auto">
                    {selected.transcriptText || "No transcript yet."}
                  </pre>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingId ? "Edit meeting" : "New meeting"}</DialogTitle>
            <DialogDescription>Platform URL powers the hosted join flow (external join stubbed).</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label>Title</Label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Status</Label>
                <Select value={status} onValueChange={setStatus}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {STATUSES.map((item) => (
                      <SelectItem key={item} value={item}>{item}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Platform</Label>
                <Select value={platform} onValueChange={setPlatform}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {PLATFORMS.map((item) => (
                      <SelectItem key={item} value={item}>{item}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label>Meeting URL</Label>
              <Input value={meetingUrl} onChange={(e) => setMeetingUrl(e.target.value)} placeholder="https://..." />
            </div>
            <div className="space-y-2">
              <Label>Scheduled at</Label>
              <Input type="datetime-local" value={scheduledAt} onChange={(e) => setScheduledAt(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label>Notes</Label>
              <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
            {editingId ? (
              <div className="space-y-2">
                <Label>Structured summary</Label>
                <Textarea value={summary} onChange={(e) => setSummary(e.target.value)} />
              </div>
            ) : null}
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editingId ? "Save" : "Create"}
              isSaving={saving}
              isDirty={Boolean(title.trim())}
              isValid={Boolean(title.trim())}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
