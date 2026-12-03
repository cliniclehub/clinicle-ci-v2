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
import {
  applyAccessMap,
  getAccessMap,
  publishDepartmentAcl,
} from "@/lib/actions/org-graph/access-map-actions"
import {
  applyOrgGraphAuth,
  createOrgGraphEdge,
  createOrgGraphNode,
  deleteOrgGraphEdge,
  deleteOrgGraphNode,
  getOrgGraph,
  listOrgGraphAuthApplies,
  previewOrgGraph,
  updateOrgGraphNode,
} from "@/lib/actions/org-graph/org-graph-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("OrgGraphPage")

type Node = {
  id: string
  label: string
  nodeType: string
  metadata?: { x?: number; y?: number; [key: string]: unknown }
}
type Edge = { id: number; fromNodeId: string; toNodeId: string; relation: string }
type ApplyRow = { id: number; summary?: string; grantsApplied?: number; createdAt?: string }

const NODE_TYPES = ["entity", "person", "agent", "team", "bot", "department"]
const RELATIONS = ["related_to", "member_of", "manages", "reports_to", "can_access"]

export function OrgGraphPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [loading, setLoading] = useState(true)
  const [nodes, setNodes] = useState<Node[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [applies, setApplies] = useState<ApplyRow[]>([])
  const [label, setLabel] = useState("")
  const [nodeType, setNodeType] = useState("entity")
  const [creatingNode, setCreatingNode] = useState(false)
  const [fromNodeId, setFromNodeId] = useState("")
  const [toNodeId, setToNodeId] = useState("")
  const [relation, setRelation] = useState("related_to")
  const [creatingEdge, setCreatingEdge] = useState(false)
  const [applying, setApplying] = useState(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [previewNodeId, setPreviewNodeId] = useState("")
  const [previewLabels, setPreviewLabels] = useState<string[]>([])
  const [previewing, setPreviewing] = useState(false)
  const [accessRevision, setAccessRevision] = useState("")
  const [accessBots, setAccessBots] = useState<{ id: string; name: string }[]>([])
  const [accessTeams, setAccessTeams] = useState<{ id: string; name: string }[]>([])
  const [grantBotId, setGrantBotId] = useState("")
  const [grantTeamId, setGrantTeamId] = useState("")
  const [granting, setGranting] = useState(false)
  const [deptTeamId, setDeptTeamId] = useState("")
  const [publishingAcl, setPublishingAcl] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [response, applyRes, accessRes] = await Promise.all([
        getOrgGraph<{ nodes: Node[]; edges: Edge[] }>(),
        listOrgGraphAuthApplies<ApplyRow>(),
        getAccessMap<{
          revision: string
          bots: { id: string; name: string }[]
          teams: { id: string; name: string }[]
        }>(),
      ])
      if (handleApiErrorResponse(response, "Failed to load org graph")) return
      if (response.status === "success" && response.data) {
        setNodes(response.data.nodes || [])
        setEdges(response.data.edges || [])
      }
      if (applyRes.status === "success") setApplies(applyRes.data || [])
      if (accessRes.status === "success" && accessRes.data) {
        setAccessRevision(accessRes.data.revision || "")
        setAccessBots(accessRes.data.bots || [])
        setAccessTeams(accessRes.data.teams || [])
      }
    } catch (error) {
      logger.forMethod("refresh").error("failed", error as Error)
      toast.error("Failed to load org graph")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (mounted.current) return
    mounted.current = true
    void refresh()
  }, [refresh])

  const positioned = useMemo(() => {
    return nodes.map((node, index) => {
      const x = Number(node.metadata?.x)
      const y = Number(node.metadata?.y)
      return {
        ...node,
        x: Number.isFinite(x) ? x : 40 + (index % 4) * 160,
        y: Number.isFinite(y) ? y : 40 + Math.floor(index / 4) * 100,
      }
    })
  }, [nodes])

  async function onCreateNode() {
    if (!label.trim()) {
      toast.error("Label is required")
      return
    }
    setCreatingNode(true)
    try {
      const response = await createOrgGraphNode({
        label: label.trim(),
        nodeType: nodeType.trim() || "entity",
        metadata: { x: 60 + nodes.length * 24, y: 60 + nodes.length * 18 },
      })
      if (handleApiErrorResponse(response, "Failed to create node")) return
      toast.success("Node created")
      setLabel("")
      await refresh()
    } catch (error) {
      logger.forMethod("onCreateNode").error("failed", error as Error)
      toast.error("Failed to create node")
    } finally {
      setCreatingNode(false)
    }
  }

  async function onCreateEdge() {
    if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) {
      toast.error("Pick two different nodes")
      return
    }
    setCreatingEdge(true)
    try {
      const response = await createOrgGraphEdge({
        fromNodeId,
        toNodeId,
        relation,
      })
      if (handleApiErrorResponse(response, "Failed to create edge")) return
      toast.success("Edge created")
      await refresh()
    } finally {
      setCreatingEdge(false)
    }
  }

  async function onApplyAuth() {
    setApplying(true)
    try {
      const response = await applyOrgGraphAuth({
        summary: `Published ${edges.length} edges / ${nodes.length} nodes`,
      })
      if (handleApiErrorResponse(response, "Failed to apply auth")) return
      toast.success("Auth map applied")
      await refresh()
    } finally {
      setApplying(false)
    }
  }

  async function onPreview() {
    if (!previewNodeId) {
      toast.error("Pick a person/entity node")
      return
    }
    setPreviewing(true)
    try {
      const response = await previewOrgGraph<{
        visibleNodes?: Array<{ label: string }>
        note?: string
      }>({ personNodeId: previewNodeId })
      if (handleApiErrorResponse(response, "Failed to preview")) return
      const labels = (response.data?.visibleNodes || []).map((node) => node.label)
      setPreviewLabels(labels)
      toast.message(response.data?.note || `Visible: ${labels.length} nodes`)
    } finally {
      setPreviewing(false)
    }
  }

  async function persistPosition(nodeId: string, x: number, y: number) {
    const node = nodes.find((n) => n.id === nodeId)
    if (!node) return
    const response = await updateOrgGraphNode(nodeId, {
      metadata: { ...(node.metadata || {}), x: Math.round(x), y: Math.round(y) },
    })
    if (handleApiErrorResponse(response, "Failed to save position")) return
    await refresh()
  }

  return (
    <div className="flex-1 space-y-6 p-8 pt-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-3xl font-bold tracking-tight">Org graph</h2>
          <p className="text-sm text-muted-foreground mt-1">
            AccessMap/TeamMap-style canvas. Drag nodes, link relations, then Apply auth.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => void onApplyAuth()} disabled={applying || nodes.length === 0}>
            {applying ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Apply auth
          </Button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : (
        <>
          <div
            className="relative h-[420px] overflow-hidden rounded-md border bg-[radial-gradient(circle_at_1px_1px,#e5e7eb_1px,transparent_0)] [background-size:16px_16px]"
            data-testid="org-graph-canvas"
            onDragOver={(event) => event.preventDefault()}
          >
            <svg className="absolute inset-0 h-full w-full pointer-events-none">
              {edges.map((edge) => {
                const from = positioned.find((n) => n.id === edge.fromNodeId)
                const to = positioned.find((n) => n.id === edge.toNodeId)
                if (!from || !to) return null
                return (
                  <g key={edge.id}>
                    <line
                      x1={from.x + 56}
                      y1={from.y + 20}
                      x2={to.x + 56}
                      y2={to.y + 20}
                      stroke="#94a3b8"
                      strokeWidth="2"
                    />
                    <text
                      x={(from.x + to.x) / 2 + 56}
                      y={(from.y + to.y) / 2 + 16}
                      className="fill-muted-foreground text-[10px]"
                    >
                      {edge.relation}
                    </text>
                  </g>
                )
              })}
            </svg>
            {positioned.map((node) => (
              <div
                key={node.id}
                draggable={canWrite}
                onDragStart={() => setDragId(node.id)}
                onDragEnd={(event) => {
                  if (!dragId) return
                  const rect = (event.currentTarget.parentElement as HTMLElement).getBoundingClientRect()
                  const x = Math.max(8, event.clientX - rect.left - 56)
                  const y = Math.max(8, event.clientY - rect.top - 20)
                  void persistPosition(dragId, x, y)
                  setDragId(null)
                }}
                className="absolute w-28 rounded-md border bg-background px-2 py-2 shadow-sm cursor-grab active:cursor-grabbing"
                style={{ left: node.x, top: node.y }}
              >
                <div className="text-xs font-medium truncate">{node.label}</div>
                <div className="text-[10px] text-muted-foreground">{node.nodeType}</div>
                {canWrite ? (
                  <button
                    type="button"
                    className="absolute -right-2 -top-2 rounded-full border bg-background p-1"
                    aria-label={`Delete ${node.label}`}
                    onClick={() => void deleteOrgGraphNode(node.id).then(() => refresh())}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            ))}
            {positioned.length === 0 ? (
              <p className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
                Add nodes to start the map.
              </p>
            ) : null}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="space-y-3 rounded-md border p-4">
              <h3 className="font-medium">Add node</h3>
              <div className="space-y-2">
                <Label>Label</Label>
                <Input value={label} disabled={!canWrite} onChange={(e) => setLabel(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label>Type</Label>
                <Select value={nodeType} disabled={!canWrite} onValueChange={setNodeType}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {NODE_TYPES.map((type) => (
                      <SelectItem key={type} value={type}>{type}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {canWrite ? (
                <Button onClick={() => void onCreateNode()} disabled={creatingNode}>
                  {creatingNode ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
                  Add node
                </Button>
              ) : null}
            </div>
            <div className="space-y-3 rounded-md border p-4">
              <h3 className="font-medium">Add edge</h3>
              <div className="space-y-2">
                <Label>From</Label>
                <Select value={fromNodeId} disabled={!canWrite} onValueChange={setFromNodeId}>
                  <SelectTrigger><SelectValue placeholder="Node" /></SelectTrigger>
                  <SelectContent>
                    {nodes.map((node) => (
                      <SelectItem key={node.id} value={node.id}>{node.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>To</Label>
                <Select value={toNodeId} disabled={!canWrite} onValueChange={setToNodeId}>
                  <SelectTrigger><SelectValue placeholder="Node" /></SelectTrigger>
                  <SelectContent>
                    {nodes.map((node) => (
                      <SelectItem key={node.id} value={node.id}>{node.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Relation</Label>
                <Select value={relation} disabled={!canWrite} onValueChange={setRelation}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {RELATIONS.map((item) => (
                      <SelectItem key={item} value={item}>{item}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {canWrite ? (
                <Button onClick={() => void onCreateEdge()} disabled={creatingEdge}>
                  {creatingEdge ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
                  Add edge
                </Button>
              ) : null}
            </div>
          </div>

          <div className="rounded-md border">
            <div className="border-b px-4 py-2 font-medium text-sm">Edges</div>
            <ul className="divide-y">
              {edges.length === 0 ? (
                <li className="p-4 text-sm text-muted-foreground">No edges yet.</li>
              ) : (
                edges.map((edge) => (
                  <li key={edge.id} className="flex items-center justify-between gap-2 px-4 py-2 text-sm">
                    <span>
                      {nodes.find((n) => n.id === edge.fromNodeId)?.label || edge.fromNodeId.slice(0, 8)}
                      {" → "}
                      {nodes.find((n) => n.id === edge.toNodeId)?.label || edge.toNodeId.slice(0, 8)}
                      <span className="text-muted-foreground"> ({edge.relation})</span>
                    </span>
                    {canWrite ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void deleteOrgGraphEdge(edge.id).then(() => refresh())}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    ) : null}
                  </li>
                ))
              )}
            </ul>
          </div>

          <div className="space-y-3 rounded-md border p-4">
            <h3 className="font-medium">View-as preview</h3>
            <p className="text-xs text-muted-foreground">
              AccessMap-style roster of nodes reachable from a person via access relations.
            </p>
            <Select value={previewNodeId} onValueChange={setPreviewNodeId}>
              <SelectTrigger>
                <SelectValue placeholder="Person / entity node" />
              </SelectTrigger>
              <SelectContent>
                {nodes
                  .filter((node) => node.nodeType === "person" || node.nodeType === "entity")
                  .map((node) => (
                    <SelectItem key={node.id} value={node.id}>
                      {node.label}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            <Button onClick={() => void onPreview()} disabled={previewing || !previewNodeId}>
              {previewing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Preview
            </Button>
            {previewLabels.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                Visible: {previewLabels.join(", ")}
              </p>
            ) : null}
          </div>

          <div className="space-y-3 rounded-md border p-4">
            <h3 className="font-medium">AccessMap grant / revoke</h3>
            <p className="text-xs text-muted-foreground">
              Staged audience edits with revision check (revision {accessRevision.slice(0, 8) || "—"}).
            </p>
            <Select value={grantBotId} disabled={!canWrite} onValueChange={setGrantBotId}>
              <SelectTrigger><SelectValue placeholder="Bot" /></SelectTrigger>
              <SelectContent>
                {accessBots.map((bot) => (
                  <SelectItem key={bot.id} value={bot.id}>{bot.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={grantTeamId} disabled={!canWrite} onValueChange={setGrantTeamId}>
              <SelectTrigger><SelectValue placeholder="Team / department" /></SelectTrigger>
              <SelectContent>
                {accessTeams.map((team) => (
                  <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {canWrite ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={granting || !grantBotId || !grantTeamId || !accessRevision}
                  onClick={() => {
                    void (async () => {
                      setGranting(true)
                      try {
                        const res = await applyAccessMap({
                          revision: accessRevision,
                          changes: [
                            {
                              kind: "grant",
                              botId: grantBotId,
                              target: { kind: "team", id: grantTeamId },
                            },
                          ],
                        })
                        if (handleApiErrorResponse(res, "Grant failed")) return
                        toast.success("Granted team access")
                        await refresh()
                      } finally {
                        setGranting(false)
                      }
                    })()
                  }}
                >
                  {granting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Grant
                </Button>
                <Button
                  variant="outline"
                  disabled={granting || !grantBotId || !grantTeamId || !accessRevision}
                  onClick={() => {
                    void (async () => {
                      setGranting(true)
                      try {
                        const res = await applyAccessMap({
                          revision: accessRevision,
                          changes: [
                            {
                              kind: "revoke",
                              botId: grantBotId,
                              target: { kind: "team", id: grantTeamId },
                            },
                          ],
                        })
                        if (handleApiErrorResponse(res, "Revoke failed")) return
                        toast.success("Revoked team access")
                        await refresh()
                      } finally {
                        setGranting(false)
                      }
                    })()
                  }}
                >
                  Revoke
                </Button>
              </div>
            ) : null}
            <div className="border-t pt-3 space-y-2">
              <h4 className="text-sm font-medium">Department → bot ACL</h4>
              <Select value={deptTeamId} disabled={!canWrite} onValueChange={setDeptTeamId}>
                <SelectTrigger><SelectValue placeholder="Team with assigned agents" /></SelectTrigger>
                <SelectContent>
                  {accessTeams.map((team) => (
                    <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {canWrite ? (
                <Button
                  disabled={publishingAcl || !deptTeamId}
                  onClick={() => {
                    void (async () => {
                      setPublishingAcl(true)
                      try {
                        const res = await publishDepartmentAcl({ teamId: deptTeamId })
                        if (handleApiErrorResponse(res, "ACL publish failed")) return
                        toast.success("Department ACL published")
                        await refresh()
                      } finally {
                        setPublishingAcl(false)
                      }
                    })()
                  }}
                >
                  {publishingAcl ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Publish ACL from membership
                </Button>
              ) : null}
            </div>
          </div>

          <div className="rounded-md border">
            <div className="border-b px-4 py-2 font-medium text-sm">Auth apply history</div>
            <ul className="divide-y">
              {applies.length === 0 ? (
                <li className="p-4 text-sm text-muted-foreground">No applies yet.</li>
              ) : (
                applies.slice(0, 10).map((row) => (
                  <li key={row.id} className="px-4 py-2 text-sm flex justify-between gap-2">
                    <span>{row.summary || `Apply #${row.id}`} · grants {row.grantsApplied ?? 0}</span>
                    <span className="text-muted-foreground">
                      {row.createdAt ? new Date(row.createdAt).toLocaleString() : ""}
                    </span>
                  </li>
                ))
              )}
            </ul>
          </div>
        </>
      )}
    </div>
  )
}
