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
  createOrgGraphEdge,
  createOrgGraphNode,
  deleteOrgGraphNode,
  getOrgGraph,
} from "@/lib/actions/org-graph/org-graph-actions"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { handleApiErrorResponse } from "@/lib/utils/api-error-handler"
import { createClientLogger } from "@/lib/utils/logger-client"
import { Loader2, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

const logger = createClientLogger("OrgGraphPage")

type Node = { id: string; label: string; nodeType: string }
type Edge = { id: number; fromNodeId: string; toNodeId: string; relation: string }

export function OrgGraphPage() {
  const { permissions } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const [loading, setLoading] = useState(true)
  const [nodes, setNodes] = useState<Node[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [label, setLabel] = useState("")
  const [nodeType, setNodeType] = useState("entity")
  const [creatingNode, setCreatingNode] = useState(false)
  const [fromNodeId, setFromNodeId] = useState("")
  const [toNodeId, setToNodeId] = useState("")
  const [relation, setRelation] = useState("related_to")
  const [creatingEdge, setCreatingEdge] = useState(false)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const response = await getOrgGraph<{ nodes: Node[]; edges: Edge[] }>()
      if (handleApiErrorResponse(response, "Failed to load org graph")) return
      if (response.status === "success" && response.data) {
        setNodes(response.data.nodes || [])
        setEdges(response.data.edges || [])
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

  const nodeLabel = useCallback(
    (id: string) => nodes.find((node) => node.id === id)?.label ?? id.slice(0, 8),
    [nodes]
  )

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

  async function onDeleteNode(id: string) {
    try {
      const response = await deleteOrgGraphNode(id)
      if (handleApiErrorResponse(response, "Failed to delete node")) return
      toast.success("Node deleted")
      if (fromNodeId === id) setFromNodeId("")
      if (toNodeId === id) setToNodeId("")
      await refresh()
    } catch (error) {
      logger.forMethod("onDeleteNode").error("failed", error as Error)
      toast.error("Failed to delete node")
    }
  }

  const edgeValid = Boolean(fromNodeId && toNodeId && relation.trim())

  async function onCreateEdge() {
    if (!edgeValid) {
      toast.error("Choose both nodes and a relation")
      return
    }
    setCreatingEdge(true)
    try {
      const response = await createOrgGraphEdge({
        fromNodeId,
        toNodeId,
        relation: relation.trim(),
      })
      if (handleApiErrorResponse(response, "Failed to create edge")) return
      toast.success("Edge created")
      await refresh()
    } catch (error) {
      logger.forMethod("onCreateEdge").error("failed", error as Error)
      toast.error("Failed to create edge")
    } finally {
      setCreatingEdge(false)
    }
  }

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">Org graph</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Nodes and relations for the organization knowledge graph.
        </p>
      </div>
      {canWrite ? (
        <div className="grid gap-6 md:grid-cols-2">
          <div className="space-y-3 rounded-md border p-4">
            <h3 className="font-medium">Add node</h3>
            <div className="space-y-2">
              <Label htmlFor="node-label">Label</Label>
              <Input
                id="node-label"
                value={label}
                maxLength={255}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="New node label"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="node-type">Node type</Label>
              <Input
                id="node-type"
                value={nodeType}
                maxLength={64}
                onChange={(event) => setNodeType(event.target.value)}
              />
            </div>
            <Button
              onClick={() => void onCreateNode()}
              disabled={creatingNode || !label.trim()}
            >
              {creatingNode ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Plus className="mr-2 h-4 w-4" />
              )}
              Add node
            </Button>
          </div>
          <div className="space-y-3 rounded-md border p-4">
            <h3 className="font-medium">Add edge</h3>
            <div className="space-y-2">
              <Label htmlFor="edge-from">From node</Label>
              <Select value={fromNodeId} onValueChange={setFromNodeId}>
                <SelectTrigger id="edge-from">
                  <SelectValue placeholder="Select a node" />
                </SelectTrigger>
                <SelectContent>
                  {nodes.map((node) => (
                    <SelectItem key={node.id} value={node.id}>
                      {node.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="edge-to">To node</Label>
              <Select value={toNodeId} onValueChange={setToNodeId}>
                <SelectTrigger id="edge-to">
                  <SelectValue placeholder="Select a node" />
                </SelectTrigger>
                <SelectContent>
                  {nodes.map((node) => (
                    <SelectItem key={node.id} value={node.id}>
                      {node.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="edge-relation">Relation</Label>
              <Input
                id="edge-relation"
                value={relation}
                maxLength={128}
                onChange={(event) => setRelation(event.target.value)}
              />
            </div>
            <Button
              onClick={() => void onCreateEdge()}
              disabled={creatingEdge || !edgeValid}
            >
              {creatingEdge ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Plus className="mr-2 h-4 w-4" />
              )}
              Add edge
            </Button>
          </div>
        </div>
      ) : null}
      {loading ? (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-md border p-4">
            <h3 className="font-medium mb-2">Nodes ({nodes.length})</h3>
            <ul className="space-y-1 text-sm">
              {nodes.map((node) => (
                <li key={node.id} className="flex items-center justify-between gap-2">
                  <span>
                    {node.label}{" "}
                    <span className="text-muted-foreground">({node.nodeType})</span>
                  </span>
                  {canWrite ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete node ${node.label}`}
                      onClick={() => void onDeleteNode(node.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-md border p-4">
            <h3 className="font-medium mb-2">Edges ({edges.length})</h3>
            <ul className="space-y-1 text-sm">
              {edges.map((edge) => (
                <li key={edge.id}>
                  {nodeLabel(edge.fromNodeId)} —{edge.relation}→ {nodeLabel(edge.toNodeId)}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}
