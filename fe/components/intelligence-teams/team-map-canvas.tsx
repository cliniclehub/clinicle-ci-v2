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
  assignTeamAgent,
  composeTeamMap,
  getTeamInstructions,
  getTeamMap,
  putTeamInstructions,
  removeTeamAgent,
  updateTeamAgent,
} from "@/lib/actions/intelligence-teams/intelligence-teams-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { ArrowRight, BookOpen, Loader2, Send, UserMinus } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("TeamMapCanvas")

type MapAgent = {
  agentId: string
  name: string
  title?: string | null
  chief?: boolean
  isActive?: boolean
  activity?: string
  layout?: { x?: number; y?: number; order?: number }
}

type MapTeam = {
  id?: string | null
  name: string
  instructionsPreview?: string | null
  agents: MapAgent[]
}

type MapEdge = {
  sourceAgentId: string
  targetAgentId: string
  state: string
  reason?: string | null
  conversationId?: string | null
  lastAt?: string | null
}

type TeamMapData = {
  teams: MapTeam[]
  unassigned: MapAgent[]
  edges: MapEdge[]
  agentCount: number
}

type Props = {
  /** Bump to force a map reload after team CRUD. */
  refreshKey?: number
  onTeamsChanged?: () => void
}

export function TeamMapCanvas({ refreshKey = 0, onTeamsChanged }: Props) {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [loading, setLoading] = useState(true)
  const [map, setMap] = useState<TeamMapData>({
    teams: [],
    unassigned: [],
    edges: [],
    agentCount: 0,
  })
  const [dragAgent, setDragAgent] = useState<{ agentId: string; fromTeamId: string | null } | null>(
    null
  )
  const [assignTeamId, setAssignTeamId] = useState("")
  const [assignAgentId, setAssignAgentId] = useState("")
  const [assigning, setAssigning] = useState(false)
  const [instructionsFor, setInstructionsFor] = useState<MapTeam | null>(null)
  const [instructionsText, setInstructionsText] = useState("")
  const [instructionsSaving, setInstructionsSaving] = useState(false)
  const [composeText, setComposeText] = useState("")
  const [composeTarget, setComposeTarget] = useState("everyone")
  const [composing, setComposing] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const response = await getTeamMap<TeamMapData>()
      if (handleApiErrorResponse(response, "Failed to load team map")) return
      if (response.status === "success" && response.data) {
        setMap({
          teams: response.data.teams || [],
          unassigned: response.data.unassigned || [],
          edges: response.data.edges || [],
          agentCount: response.data.agentCount ?? 0,
        })
      }
    } catch (error) {
      logger.forMethod("refresh").error("failed", error as Error)
      toast.error("Failed to load team map")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
    }
    void refresh()
  }, [refresh, refreshKey])

  const agentName = useMemo(() => {
    const names = new Map<string, string>()
    for (const team of map.teams) {
      for (const agent of team.agents) names.set(agent.agentId, agent.name)
    }
    for (const agent of map.unassigned) names.set(agent.agentId, agent.name)
    return names
  }, [map])

  async function moveAgent(agentId: string, fromTeamId: string | null, toTeamId: string | null) {
    if (!canWrite) return
    if (fromTeamId === toTeamId) return
    try {
      if (!toTeamId) {
        if (!fromTeamId) return
        const response = await removeTeamAgent(fromTeamId, agentId)
        if (handleApiErrorResponse(response, "Failed to unassign agent")) return
        toast.success("Agent unassigned")
      } else if (!fromTeamId) {
        const response = await assignTeamAgent(toTeamId, { agentId })
        if (handleApiErrorResponse(response, "Failed to assign agent")) return
        toast.success("Agent assigned")
      } else {
        const response = await updateTeamAgent(fromTeamId, agentId, { teamId: toTeamId })
        if (handleApiErrorResponse(response, "Failed to move agent")) return
        toast.success("Agent moved")
      }
      await refresh()
      onTeamsChanged?.()
    } catch (error) {
      logger.forMethod("moveAgent").error("failed", error as Error)
      toast.error("Failed to update agent team")
    }
  }

  async function onAssign() {
    if (!assignTeamId || !assignAgentId) {
      toast.error("Pick a team and an unassigned agent")
      return
    }
    setAssigning(true)
    try {
      await moveAgent(assignAgentId, null, assignTeamId)
      setAssignAgentId("")
    } finally {
      setAssigning(false)
    }
  }

  async function openInstructions(team: MapTeam) {
    if (!team.id) return
    setInstructionsFor(team)
    setInstructionsText("")
    try {
      const response = await getTeamInstructions<{ text: string }>(team.id)
      if (handleApiErrorResponse(response, "Failed to load instructions")) return
      if (response.status === "success") setInstructionsText(response.data?.text || "")
    } catch (error) {
      logger.forMethod("openInstructions").error("failed", error as Error)
      toast.error("Failed to load instructions")
    }
  }

  async function saveInstructions() {
    if (!instructionsFor?.id) return
    setInstructionsSaving(true)
    try {
      const response = await putTeamInstructions(instructionsFor.id, { text: instructionsText })
      if (handleApiErrorResponse(response, "Failed to save instructions")) return
      toast.success("Instructions saved")
      setInstructionsFor(null)
      await refresh()
    } catch (error) {
      logger.forMethod("saveInstructions").error("failed", error as Error)
      toast.error("Failed to save instructions")
    } finally {
      setInstructionsSaving(false)
    }
  }

  async function onCompose() {
    if (!composeText.trim()) {
      toast.error("Message text is required")
      return
    }
    setComposing(true)
    try {
      const response = await composeTeamMap<{
        deliveries: Array<{ agentId: string }>
        unresolved: string[]
      }>({
        text: composeText.trim(),
        targets: [composeTarget],
      })
      if (handleApiErrorResponse(response, "Failed to send")) return
      const count = response.data?.deliveries?.length ?? 0
      const unresolved = response.data?.unresolved || []
      toast.success(`Delivered to ${count} agent${count === 1 ? "" : "s"}`)
      if (unresolved.length) toast.message(`Unresolved: ${unresolved.join(", ")}`)
      setComposeText("")
      await refresh()
    } catch (error) {
      logger.forMethod("onCompose").error("failed", error as Error)
      toast.error("Compose failed")
    } finally {
      setComposing(false)
    }
  }

  function AgentChip({
    agent,
    teamId,
  }: {
    agent: MapAgent
    teamId: string | null
  }) {
    return (
      <div
        draggable={canWrite}
        onDragStart={() => setDragAgent({ agentId: agent.agentId, fromTeamId: teamId })}
        onDragEnd={() => setDragAgent(null)}
        className="group relative rounded-md border bg-background px-2 py-1.5 shadow-sm cursor-grab active:cursor-grabbing"
        data-testid={`team-map-agent-${agent.agentId}`}
      >
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium truncate max-w-[120px]">{agent.name}</span>
          {agent.chief ? (
            <Badge variant="secondary" className="text-[10px] px-1 py-0">
              chief
            </Badge>
          ) : null}
        </div>
        <div className="text-[10px] text-muted-foreground truncate">
          {agent.title || agent.activity || "idle"}
        </div>
        {canWrite && teamId ? (
          <button
            type="button"
            className="absolute -right-1 -top-1 hidden group-hover:flex rounded-full border bg-background p-0.5"
            aria-label={`Remove ${agent.name} from team`}
            onClick={() => void moveAgent(agent.agentId, teamId, null)}
          >
            <UserMinus className="h-3 w-3" />
          </button>
        ) : null}
      </div>
    )
  }

  function TeamLane({
    title,
    teamId,
    agents,
    preview,
    onInstructions,
  }: {
    title: string
    teamId: string | null
    agents: MapAgent[]
    preview?: string | null
    onInstructions?: () => void
  }) {
    return (
      <div
        className="min-w-[220px] max-w-[260px] flex-shrink-0 rounded-md border bg-muted/20 p-3"
        data-testid={teamId ? `team-map-lane-${teamId}` : "team-map-lane-unassigned"}
        onDragOver={(event) => event.preventDefault()}
        onDrop={() => {
          if (!dragAgent) return
          void moveAgent(dragAgent.agentId, dragAgent.fromTeamId, teamId)
          setDragAgent(null)
        }}
      >
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="min-w-0">
            <div className="font-medium text-sm truncate">{title}</div>
            <div className="text-[11px] text-muted-foreground">{agents.length} agents</div>
          </div>
          {teamId && onInstructions ? (
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7"
              aria-label={`Edit instructions for ${title}`}
              onClick={onInstructions}
            >
              <BookOpen className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
        {preview ? (
          <p className="mb-2 text-[11px] text-muted-foreground line-clamp-2">{preview}</p>
        ) : null}
        <div className="flex flex-col gap-2 min-h-[72px]">
          {agents.length === 0 ? (
            <p className="text-xs text-muted-foreground py-4 text-center">Drop agents here</p>
          ) : (
            agents.map((agent) => <AgentChip key={agent.agentId} agent={agent} teamId={teamId} />)
          )}
        </div>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading team map…
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h3 className="text-lg font-semibold tracking-tight">Team map</h3>
          <p className="text-sm text-muted-foreground mt-0.5">
            Agent ops canvas — drag agents between teams. {map.agentCount} agents total.
          </p>
        </div>
      </div>

      <div
        className="flex gap-3 overflow-x-auto pb-2 rounded-md border bg-[radial-gradient(circle_at_1px_1px,#e5e7eb_1px,transparent_0)] [background-size:16px_16px] p-4"
        data-testid="team-map-canvas"
      >
        {map.teams.map((team) => (
          <TeamLane
            key={team.id || team.name}
            title={team.name}
            teamId={team.id || null}
            agents={team.agents}
            preview={team.instructionsPreview}
            onInstructions={team.id ? () => void openInstructions(team) : undefined}
          />
        ))}
        <TeamLane title="Unassigned" teamId={null} agents={map.unassigned} />
        {map.teams.length === 0 ? (
          <p className="text-sm text-muted-foreground self-center px-4">
            Create a team above, then assign agents here.
          </p>
        ) : null}
      </div>

      {canWrite ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3 rounded-md border p-4">
            <h4 className="font-medium text-sm">Assign unassigned agent</h4>
            <div className="space-y-2">
              <Label>Team</Label>
              <Select value={assignTeamId} onValueChange={setAssignTeamId}>
                <SelectTrigger>
                  <SelectValue placeholder="Team" />
                </SelectTrigger>
                <SelectContent>
                  {map.teams
                    .filter((t) => t.id)
                    .map((team) => (
                      <SelectItem key={team.id!} value={team.id!}>
                        {team.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Agent</Label>
              <Select value={assignAgentId} onValueChange={setAssignAgentId}>
                <SelectTrigger>
                  <SelectValue placeholder="Agent" />
                </SelectTrigger>
                <SelectContent>
                  {map.unassigned.map((agent) => (
                    <SelectItem key={agent.agentId} value={agent.agentId}>
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button onClick={() => void onAssign()} disabled={assigning || !assignTeamId || !assignAgentId}>
              {assigning ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Assign
            </Button>
          </div>

          <div className="space-y-3 rounded-md border p-4">
            <h4 className="font-medium text-sm">Map composer</h4>
            <div className="space-y-2">
              <Label>Target</Label>
              <Select value={composeTarget} onValueChange={setComposeTarget}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="everyone">@everyone</SelectItem>
                  {map.teams
                    .filter((t) => t.id)
                    .map((team) => (
                      <SelectItem key={team.id!} value={team.id!}>
                        @{team.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Message</Label>
              <Textarea
                value={composeText}
                onChange={(event) => setComposeText(event.target.value)}
                placeholder="Send to selected agents…"
                rows={3}
              />
            </div>
            <Button onClick={() => void onCompose()} disabled={composing || !composeText.trim()}>
              {composing ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Send className="mr-2 h-4 w-4" />
              )}
              Send
            </Button>
          </div>
        </div>
      ) : null}

      <div className="rounded-md border">
        <div className="border-b px-4 py-2 font-medium text-sm">
          Who hands on · {map.edges.length}
        </div>
        <ul className="divide-y max-h-48 overflow-y-auto">
          {map.edges.length === 0 ? (
            <li className="p-4 text-sm text-muted-foreground">
              No collaboration or queued handoff edges yet.
            </li>
          ) : (
            map.edges.map((edge) => (
              <li
                key={`${edge.sourceAgentId}:${edge.targetAgentId}:${edge.state}`}
                className="flex items-center justify-between gap-2 px-4 py-2 text-sm"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="truncate">
                    {agentName.get(edge.sourceAgentId) || edge.sourceAgentId.slice(0, 8)}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">
                    {agentName.get(edge.targetAgentId) || edge.targetAgentId.slice(0, 8)}
                  </span>
                  {edge.reason ? (
                    <span className="text-muted-foreground truncate hidden sm:inline">
                      · {edge.reason}
                    </span>
                  ) : null}
                </span>
                <Badge
                  variant={
                    edge.state === "running"
                      ? "default"
                      : edge.state === "queued"
                        ? "secondary"
                        : "outline"
                  }
                >
                  {edge.state}
                </Badge>
              </li>
            ))
          )}
        </ul>
      </div>

      <Dialog
        open={instructionsFor !== null}
        onOpenChange={(next) => !next && setInstructionsFor(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Team instructions{instructionsFor ? ` — ${instructionsFor.name}` : ""}
            </DialogTitle>
            <DialogDescription>
              Shared section context for agents on this team (hosted; max 24KB).
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={instructionsText}
            onChange={(event) => setInstructionsText(event.target.value)}
            rows={10}
            disabled={!canWrite}
          />
          {canWrite ? (
            <Button onClick={() => void saveInstructions()} disabled={instructionsSaving}>
              {instructionsSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Save
            </Button>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
