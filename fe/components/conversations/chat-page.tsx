"use client"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
import { listItems as listAgents } from "@/lib/actions/agents/agents-actions"
import {
  createConversation,
  getConversation,
  listConversations,
  pinConversationMessage,
  searchConversationMessages,
} from "@/lib/actions/conversations/conversations-actions"
import {
  approveToolCall,
  denyToolCall,
  listToolApprovals,
} from "@/lib/actions/conversations/tool-approvals-actions"
import { listKnowledgeBases } from "@/lib/actions/knowledge-base/knowledge-base-actions"
import { useRoles } from "@/lib/contexts/role-context"
import {
  ORG_CONVERSATIONS_WRITE,
  hasPermission,
} from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { readSseStream, type SseFrame } from "@/lib/utils/sse-client"
import { Loader2, Pin, Plus, Search, Send, Users } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { ChatMarkdown } from "./chat-markdown"
import {
  ApprovalCard,
  ToolDigestList,
  type ToolApproval,
  type ToolDigest,
} from "./tool-digest"

const logger = createClientLogger("ChatPage")
const APPROVAL_POLL_MS = 15000

type Conversation = {
  id: string
  title: string
  agentId?: string | null
  knowledgeBaseId?: string | null
  mode?: string
  participantAgentIds?: string[]
  routingMode?: string
}

type Message = {
  id: number
  role: string
  content: string
  citations?: Array<Record<string, unknown>>
  toolCalls?: ToolDigest[]
  agentId?: string | null
  pinned?: boolean
}

type Option = { id: string; name: string }
type QueueEntry = {
  agentId: string
  state: string
  position: number
  of: number
  waitingForAgentId?: string
}

export function ChatPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_CONVERSATIONS_WRITE)
  const [loading, setLoading] = useState(true)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [agents, setAgents] = useState<Option[]>([])
  const [kbs, setKbs] = useState<Option[]>([])
  const [agentId, setAgentId] = useState<string>("none")
  const [kbId, setKbId] = useState<string>("none")
  const [createMode, setCreateMode] = useState<"direct" | "room">("direct")
  const [roomParticipants, setRoomParticipants] = useState<string[]>([])
  const [routingMode, setRoutingMode] = useState("mention")
  const [pendingApprovals, setPendingApprovals] = useState<ToolApproval[]>([])
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [liveText, setLiveText] = useState("")
  const [liveTools, setLiveTools] = useState<ToolDigest[]>([])
  const [liveCitations, setLiveCitations] = useState<Array<Record<string, unknown>>>([])
  const [liveAgentId, setLiveAgentId] = useState<string | null>(null)
  const [queue, setQueue] = useState<QueueEntry[]>([])
  const [findQuery, setFindQuery] = useState("")
  const [findHits, setFindHits] = useState<Message[] | null>(null)
  const [pinsOnly, setPinsOnly] = useState(false)
  const [deliverOutbound, setDeliverOutbound] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const agentName = useMemo(() => {
    const map = new Map(agents.map((a) => [a.id, a.name]))
    return (id?: string | null) => (id ? map.get(id) || id.slice(0, 8) : null)
  }, [agents])

  const selected = conversations.find((c) => c.id === selectedId) || null

  const loadConversations = useCallback(async () => {
    setLoading(true)
    try {
      const response = await listConversations<Conversation>()
      if (handleApiErrorResponse(response, "Failed to load conversations")) return
      if (response.status === "success") {
        const rows = response.data || []
        setConversations(rows)
        setSelectedId((current) => current ?? rows[0]?.id ?? null)
      }
    } catch (error) {
      logger.forMethod("loadConversations").error("load failed", error as Error)
      toast.error("Failed to load conversations")
    } finally {
      setLoading(false)
    }
  }, [])

  const loadOptions = useCallback(async () => {
    const [agentRes, kbRes] = await Promise.all([listAgents<Option>(), listKnowledgeBases()])
    if (agentRes.status === "success") {
      setAgents(
        (agentRes.data || []).map((row) => ({
          id: String(row.id),
          name: String(row.name),
        }))
      )
    }
    if (kbRes.status === "success" && Array.isArray(kbRes.data)) {
      setKbs(
        (kbRes.data as Option[]).map((row) => ({
          id: String(row.id),
          name: String(row.name),
        }))
      )
    }
  }, [])

  const loadDetail = useCallback(
    async (id: string, pinnedOnly = false) => {
      try {
        const response = await getConversation<{
          conversation: Conversation
          messages: Message[]
          queue?: QueueEntry[]
        }>(id, { pinnedOnly })
        if (handleApiErrorResponse(response, "Failed to load conversation")) return
        if (response.status === "success" && response.data) {
          setMessages(response.data.messages || [])
          setQueue(response.data.queue || [])
        }
      } catch (error) {
        logger.forMethod("loadDetail").error("load failed", error as Error)
        toast.error("Failed to load conversation")
      }
    },
    []
  )

  const loadApprovals = useCallback(async (id: string) => {
    try {
      const response = await listToolApprovals<ToolApproval>({
        conversationId: id,
        status: "pending",
      })
      if (response.status === "success") {
        setPendingApprovals(response.data || [])
      }
    } catch (error) {
      logger.forMethod("loadApprovals").error("load failed", error as Error)
    }
  }, [])

  useEffect(() => {
    void loadConversations()
    void loadOptions()
  }, [loadConversations, loadOptions])

  useEffect(() => {
    abortRef.current?.abort()
    setLiveText("")
    setLiveTools([])
    setLiveCitations([])
    setLiveAgentId(null)
    setQueue([])
    setFindHits(null)
    setFindQuery("")
    setSending(false)
    if (!selectedId) {
      setMessages([])
      setPendingApprovals([])
      return
    }
    void loadDetail(selectedId, pinsOnly)
    void loadApprovals(selectedId)
    return () => abortRef.current?.abort()
  }, [selectedId, pinsOnly, loadDetail, loadApprovals])

  useEffect(() => {
    if (!selectedId || sending || pendingApprovals.length === 0) return
    const timer = setInterval(() => {
      void loadDetail(selectedId, pinsOnly)
      void loadApprovals(selectedId)
    }, APPROVAL_POLL_MS)
    return () => clearInterval(timer)
  }, [selectedId, sending, pendingApprovals.length, pinsOnly, loadDetail, loadApprovals])

  function toggleParticipant(id: string) {
    setRoomParticipants((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
    )
  }

  async function onCreate() {
    const payload: Record<string, unknown> = {
      title: createMode === "room" ? "New room" : "New conversation",
      agentId: agentId === "none" ? null : agentId,
      knowledgeBaseId: kbId === "none" ? null : kbId,
      mode: createMode,
      routingMode,
    }
    if (createMode === "room") {
      const members = [...roomParticipants]
      if (agentId !== "none" && !members.includes(agentId)) members.unshift(agentId)
      if (members.length < 2) {
        toast.error("Pick at least two agents for a room")
        return
      }
      payload.participantAgentIds = members
    }
    const response = await createConversation<Conversation>(payload)
    if (handleApiErrorResponse(response, "Failed to create conversation")) return
    await loadConversations()
    if (response.status === "success" && response.data) {
      setSelectedId(response.data.id)
    }
  }

  function upsertLiveTool(entry: ToolDigest) {
    setLiveTools((current) => {
      const index = current.findIndex((item) => item.id === entry.id)
      if (index === -1) return [...current, entry]
      const next = [...current]
      next[index] = { ...next[index], ...entry }
      return next
    })
  }

  function handleStreamFrame(frame: SseFrame) {
    const data = (frame.data ?? {}) as Record<string, any>
    if (data.agentId) setLiveAgentId(String(data.agentId))
    switch (frame.event) {
      case "user_message":
        setMessages((current) => {
          const withoutOptimistic = current.filter((m) => !(m.id < 0 && m.role === "user"))
          return [
            ...withoutOptimistic,
            { id: Number(data.id), role: "user", content: String(data.content ?? "") },
          ]
        })
        break
      case "room_route":
      case "room_queue":
        if (Array.isArray(data.queue)) setQueue(data.queue as QueueEntry[])
        break
      case "citations":
        setLiveCitations(Array.isArray(data.citations) ? data.citations : [])
        break
      case "tool_call":
        upsertLiveTool({
          id: String(data.id),
          name: String(data.name),
          status: "running",
          risk: data.risk,
          arguments: data.arguments,
          agentId: data.agentId,
        })
        break
      case "tool_result":
        if (data.id) {
          upsertLiveTool({
            id: String(data.id),
            name: String(data.name),
            status: String(data.status ?? (data.ok ? "ok" : "error")),
            resultPreview: JSON.stringify(data.result ?? {}).slice(0, 400),
            agentId: data.agentId,
          })
        }
        break
      case "approval_required":
        if (data.approvalId) {
          upsertLiveTool({
            id: `approval-${data.approvalId}`,
            name: String(data.toolName),
            status: "pending_approval",
            risk: data.risk,
            approvalId: String(data.approvalId),
            agentId: data.agentId,
          })
        } else {
          toast.info(String(data.reason ?? "This agent requires manual handling"))
        }
        break
      case "budget_exceeded":
        toast.info("Tool budget reached; the assistant is wrapping up.")
        break
      case "assistant_delta":
        setLiveText((current) => current + String(data.content ?? ""))
        break
      case "assistant_saved":
        setLiveText("")
        setLiveTools([])
        setLiveCitations([])
        break
      case "error":
        toast.error(String(data.message ?? "The assistant could not complete this turn."))
        break
      default:
        break
    }
  }

  async function onSend() {
    if (!selectedId || !draft.trim() || sending) return
    const conversationId = selectedId
    const content = draft.trim()
    const controller = new AbortController()
    abortRef.current = controller

    setSending(true)
    setDraft("")
    setLiveText("")
    setLiveTools([])
    setLiveCitations([])
    setLiveAgentId(null)
    setMessages((current) => [...current, { id: -Date.now(), role: "user", content }])

    try {
      const response = await fetch(
        `/api/intelligence/conversations/${conversationId}/messages/stream`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content, deliverOutbound }),
          signal: controller.signal,
        }
      )
      if (!response.ok) {
        toast.error(
          response.status === 401 ? "Session expired. Sign in again." : "Failed to send message"
        )
        setDraft(content)
        return
      }
      await readSseStream(response, handleStreamFrame)
    } catch (error) {
      if ((error as Error).name !== "AbortError") {
        logger.forMethod("onSend").error("stream failed", error as Error)
        toast.error("Connection lost while waiting for the assistant")
      }
    } finally {
      if (!controller.signal.aborted) {
        await Promise.all([
          loadDetail(conversationId, pinsOnly),
          loadApprovals(conversationId),
          loadConversations(),
        ])
        setLiveText("")
        setLiveTools([])
        setLiveCitations([])
        setLiveAgentId(null)
        setSending(false)
      }
    }
  }

  async function onDecide(approvalId: string, approve: boolean) {
    if (!selectedId) return
    setDecidingId(approvalId)
    try {
      const response = approve
        ? await approveToolCall(approvalId)
        : await denyToolCall(approvalId)
      if (handleApiErrorResponse(response, "Failed to record decision")) return
      toast.success(approve ? "Tool call approved" : "Tool call denied")
      await Promise.all([loadDetail(selectedId, pinsOnly), loadApprovals(selectedId)])
    } finally {
      setDecidingId(null)
    }
  }

  async function onPin(message: Message) {
    if (!selectedId || !canWrite) return
    const response = await pinConversationMessage(selectedId, message.id, !message.pinned)
    if (handleApiErrorResponse(response, "Failed to update pin")) return
    await loadDetail(selectedId, pinsOnly)
  }

  async function onFind() {
    if (!selectedId || !findQuery.trim()) {
      setFindHits(null)
      return
    }
    const response = await searchConversationMessages<{
      messages: Message[]
      total: number
    }>(selectedId, findQuery.trim())
    if (handleApiErrorResponse(response, "Search failed")) return
    if (response.status === "success" && response.data) {
      setFindHits(response.data.messages || [])
      toast.message(`${response.data.total} match${response.data.total === 1 ? "" : "es"}`)
    }
  }

  const visibleMessages = findHits ?? messages

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Chat</h2>
          <p className="text-sm text-muted-foreground mt-1">
            Direct chats and multi-agent rooms with streaming, pins, and channel outbound.
          </p>
        </div>
        {canWrite ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label className="text-xs">Mode</Label>
              <Select
                value={createMode}
                onValueChange={(v) => setCreateMode(v as "direct" | "room")}
              >
                <SelectTrigger className="w-[140px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="direct">Direct</SelectItem>
                  <SelectItem value="room">Room</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Primary agent</Label>
              <Select value={agentId} onValueChange={setAgentId}>
                <SelectTrigger className="w-[180px]">
                  <SelectValue placeholder="Agent" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  {agents.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Knowledge base</Label>
              <Select value={kbId} onValueChange={setKbId}>
                <SelectTrigger className="w-[180px]">
                  <SelectValue placeholder="KB" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  {kbs.map((kb) => (
                    <SelectItem key={kb.id} value={kb.id}>
                      {kb.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {createMode === "room" ? (
              <div className="space-y-1">
                <Label className="text-xs">Routing</Label>
                <Select value={routingMode} onValueChange={setRoutingMode}>
                  <SelectTrigger className="w-[150px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="mention">@mention</SelectItem>
                    <SelectItem value="round_robin">Round robin</SelectItem>
                    <SelectItem value="all">Everyone</SelectItem>
                    <SelectItem value="primary">Primary</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <Button onClick={() => void onCreate()}>
              <Plus className="mr-2 h-4 w-4" />
              {createMode === "room" ? "New room" : "New chat"}
            </Button>
          </div>
        ) : null}
      </div>

      {canWrite && createMode === "room" ? (
        <div className="rounded-md border p-3">
          <div className="mb-2 flex items-center gap-2 text-sm font-medium">
            <Users className="h-4 w-4" />
            Room participants
          </div>
          <div className="flex flex-wrap gap-3">
            {agents.map((agent) => (
              <label key={agent.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={roomParticipants.includes(agent.id) || agentId === agent.id}
                  onCheckedChange={() => toggleParticipant(agent.id)}
                />
                {agent.name}
              </label>
            ))}
            {agents.length === 0 ? (
              <span className="text-sm text-muted-foreground">Create agents first.</span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="grid gap-4 md:grid-cols-[240px_1fr]">
        <div className="rounded-md border">
          {loading ? (
            <div className="p-4 text-sm text-muted-foreground flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading…
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-4 text-sm text-muted-foreground">No conversations yet.</div>
          ) : (
            <ul>
              {conversations.map((conversation) => (
                <li key={conversation.id}>
                  <button
                    type="button"
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-muted ${
                      selectedId === conversation.id ? "bg-muted font-medium" : ""
                    }`}
                    onClick={() => setSelectedId(conversation.id)}
                  >
                    <span className="block truncate">{conversation.title}</span>
                    {conversation.mode === "room" ? (
                      <span className="text-[11px] text-muted-foreground">Room</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-md border flex flex-col min-h-[420px]">
          {selected ? (
            <div className="border-b px-3 py-2 flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 text-sm text-muted-foreground mr-auto">
                {selected.mode === "room" ? <Users className="h-3.5 w-3.5" /> : null}
                <span>
                  {selected.mode === "room"
                    ? `Room · ${(selected.participantAgentIds || []).map((id) => agentName(id)).join(", ") || "agents"} · ${selected.routingMode || "mention"}`
                    : agentName(selected.agentId) || "No agent"}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <Input
                  value={findQuery}
                  onChange={(e) => setFindQuery(e.target.value)}
                  placeholder="Find in chat…"
                  className="h-8 w-[160px]"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void onFind()
                  }}
                />
                <Button size="sm" variant="outline" onClick={() => void onFind()}>
                  <Search className="h-3.5 w-3.5" />
                </Button>
                {findHits ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setFindHits(null)
                      setFindQuery("")
                    }}
                  >
                    Clear
                  </Button>
                ) : null}
              </div>
              <Button
                size="sm"
                variant={pinsOnly ? "default" : "outline"}
                onClick={() => setPinsOnly((v) => !v)}
              >
                <Pin className="mr-1 h-3.5 w-3.5" />
                Pins
              </Button>
            </div>
          ) : null}

          {queue.length > 0 ? (
            <div className="border-b px-3 py-2 text-xs text-muted-foreground">
              Queue:{" "}
              {queue
                .map(
                  (entry) =>
                    `${agentName(entry.agentId) || entry.agentId} (${entry.state} ${entry.position}/${entry.of})`
                )
                .join(" · ")}
            </div>
          ) : null}

          <div className="flex-1 space-y-3 p-4 overflow-y-auto">
            {visibleMessages.map((message) => (
              <div key={message.id} className="text-sm group">
                <div className="flex items-center gap-2 font-medium capitalize text-muted-foreground">
                  <span>
                    {message.role}
                    {message.agentId ? ` · ${agentName(message.agentId)}` : ""}
                  </span>
                  {message.pinned ? <Pin className="h-3 w-3 text-amber-600" /> : null}
                  {canWrite && message.id > 0 ? (
                    <button
                      type="button"
                      className="opacity-0 group-hover:opacity-100 text-xs underline"
                      onClick={() => void onPin(message)}
                    >
                      {message.pinned ? "Unpin" : "Pin"}
                    </button>
                  ) : null}
                </div>
                {message.role === "assistant" ? (
                  <ChatMarkdown text={message.content} />
                ) : (
                  <div className="whitespace-pre-wrap">{message.content}</div>
                )}
                {message.toolCalls && message.toolCalls.length > 0 ? (
                  <ToolDigestList items={message.toolCalls} />
                ) : null}
                {message.citations && message.citations.length > 0 ? (
                  <div className="mt-2 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
                    Citations:{" "}
                    {message.citations
                      .map((c) => String(c.documentTitle || c.documentId || "doc"))
                      .join(", ")}
                  </div>
                ) : null}
              </div>
            ))}
            {sending ? (
              <div className="text-sm" aria-live="polite">
                <div className="font-medium capitalize text-muted-foreground">
                  assistant{liveAgentId ? ` · ${agentName(liveAgentId)}` : ""}
                </div>
                {liveText ? (
                  <ChatMarkdown text={liveText} />
                ) : (
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Thinking…
                  </div>
                )}
                <ToolDigestList items={liveTools} />
                {liveCitations.length > 0 ? (
                  <div className="mt-2 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
                    Citations:{" "}
                    {liveCitations
                      .map((c) => String(c.documentTitle || c.documentId || "doc"))
                      .join(", ")}
                  </div>
                ) : null}
              </div>
            ) : null}
            {pendingApprovals.map((approval) => (
              <ApprovalCard
                key={approval.id}
                approval={approval}
                disabled={!canWrite}
                deciding={decidingId === approval.id}
                onDecide={(id, approve) => void onDecide(id, approve)}
              />
            ))}
          </div>
          {canWrite ? (
            <div className="border-t p-3 space-y-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={deliverOutbound}
                  onCheckedChange={(v) => setDeliverOutbound(Boolean(v))}
                />
                Deliver assistant reply to linked Slack/channel hook
              </label>
              <div className="flex gap-2">
                <Textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder={
                    selected?.mode === "room"
                      ? "Ask the room… use @AgentName to route"
                      : "Ask a question…"
                  }
                  className="min-h-[72px]"
                />
                <Button onClick={() => void onSend()} disabled={sending || !draft.trim()}>
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
