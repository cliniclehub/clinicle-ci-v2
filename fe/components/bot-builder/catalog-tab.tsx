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
  acceptCatalogProposal,
  createCatalogSnapshot,
  createLiveCatalogSnapshot,
  listCatalogProposals,
  listCatalogSnapshots,
  listMappingSets,
  listSqlConnectors,
  rejectCatalogProposal,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { Check, Database, ScanSearch, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import {
  EmptyRow,
  LoadingRow,
  StatusBadge,
  TabHeader,
  callApi,
  formatDate,
  type Connector,
  type MappingColumn,
  type MappingSet,
} from "./builder-shared"

type Snapshot = { id: string; connectorId: string; fingerprint: string; objectCount: number; takenAt: string }
type Proposal = {
  id: string
  connectorId: string
  objectName: string
  status: string
  payload: { name: string; columns: MappingColumn[] }
  createdAt: string
}

const NEW_SET = "__new__"
const SAMPLE = JSON.stringify(
  [{ name: "dbo.Visits", columns: [{ name: "VisitId", type: "int" }, { name: "Department", type: "varchar(50)" }, { name: "Cost", type: "money" }] }],
  null,
  2
)

function parseObjects(text: string): { name: string; columns: { name: string; type?: string }[] }[] | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const valid = parsed.every(
      (item) =>
        item &&
        typeof item.name === "string" &&
        item.name.trim() &&
        Array.isArray(item.columns) &&
        item.columns.length > 0 &&
        item.columns.every((c: { name?: unknown }) => typeof c.name === "string" && c.name.trim())
    )
    return valid ? (parsed as { name: string; columns: { name: string; type?: string }[] }[]) : null
  } catch {
    return null
  }
}

export function CatalogTab({ canWrite }: { canWrite: boolean }) {
  const connectors = useMountOnceList<Connector>(() => listSqlConnectors<Connector>(), "SQL connections")
  const snapshots = useMountOnceList<Snapshot>(() => listCatalogSnapshots<Snapshot>(), "catalog snapshots")
  const proposals = useMountOnceList<Proposal>(() => listCatalogProposals<Proposal>(), "catalog proposals")
  const mappingSets = useMountOnceList<MappingSet>(() => listMappingSets<MappingSet>(), "mapping sets")

  const [scanOpen, setScanOpen] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [liveScanning, setLiveScanning] = useState(false)
  const [connectorId, setConnectorId] = useState("")
  const [objectsText, setObjectsText] = useState(SAMPLE)
  const [scanMode, setScanMode] = useState<"live" | "paste">("live")
  const [acceptTarget, setAcceptTarget] = useState<Proposal | null>(null)
  const [targetSet, setTargetSet] = useState(NEW_SET)
  const [newName, setNewName] = useState("")
  const [accepting, setAccepting] = useState(false)
  const [filter, setFilter] = useState("pending")

  const objects = parseObjects(objectsText)
  const connectorName = (id: string) => connectors.rows.find((c) => c.id === id)?.name ?? "Unknown connection"
  const visible = proposals.rows.filter((p) => filter === "all" || p.status === filter)
  const draftOrApprovedSets = mappingSets.rows.filter((m) => m.connectorId === acceptTarget?.connectorId)

  async function refreshAll() {
    await Promise.all([snapshots.refresh(), proposals.refresh(), mappingSets.refresh()])
  }

  async function onScan() {
    if (!connectorId) return
    if (scanMode === "live") {
      setLiveScanning(true)
      const result = await callApi(
        () => createLiveCatalogSnapshot<{ proposalsCreated: number; changed: boolean; objectCount: number }>(connectorId),
        "Live SQL introspection failed"
      )
      setLiveScanning(false)
      if (result.ok) {
        const { proposalsCreated, changed, objectCount } = result.data
        toast.success(
          `Live snapshot: ${objectCount} object(s), ${proposalsCreated} new proposal(s)${changed ? "" : " (schema unchanged)"}`
        )
        setScanOpen(false)
        await refreshAll()
      }
      return
    }
    if (!objects) return
    setScanning(true)
    const result = await callApi(
      () => createCatalogSnapshot<{ proposalsCreated: number; changed: boolean }>({ connectorId, objects }),
      "Failed to record the schema snapshot"
    )
    setScanning(false)
    if (result.ok) {
      const { proposalsCreated, changed } = result.data
      toast.success(`Snapshot recorded: ${proposalsCreated} new proposal(s)${changed ? "" : " (schema unchanged)"}`)
      setScanOpen(false)
      await refreshAll()
    }
  }

  async function onAccept() {
    if (!acceptTarget) return
    setAccepting(true)
    const body: Record<string, unknown> = targetSet === NEW_SET ? { name: newName.trim() || undefined } : { mappingSetKey: targetSet }
    const result = await callApi(() => acceptCatalogProposal(acceptTarget.id, body), "Failed to accept the proposal", "Proposal accepted into a draft mapping set")
    setAccepting(false)
    if (result.ok) {
      setAcceptTarget(null)
      await refreshAll()
    }
  }

  async function onReject(proposal: Proposal) {
    const result = await callApi(() => rejectCatalogProposal(proposal.id), "Failed to reject the proposal", "Proposal rejected")
    if (result.ok) await proposals.refresh()
  }

  return (
    <div className="space-y-6">
      <TabHeader
        title="Data catalog"
        description="Record a schema snapshot of a connection. Each object becomes a reviewable proposal with inferred roles and sensitivity; accepted proposals feed draft mapping sets."
        actions={
          canWrite ? (
            <Button
              onClick={() => {
                setConnectorId(connectors.rows.find((c) => !c.disabled)?.id ?? "")
                setScanOpen(true)
              }}
              disabled={connectors.rows.length === 0}
            >
              <ScanSearch className="mr-2 h-4 w-4" />
              Record snapshot
            </Button>
          ) : null
        }
      />

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="font-medium">Proposals</h4>
          <Select value={filter} onValueChange={setFilter}>
            <SelectTrigger className="w-40" aria-label="Filter proposals">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["pending", "accepted", "rejected", "all"].map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {proposals.loading ? (
          <LoadingRow />
        ) : visible.length === 0 ? (
          <EmptyRow>No {filter === "all" ? "" : `${filter} `}proposals.</EmptyRow>
        ) : (
          <ul className="divide-y rounded-md border" data-testid="catalog-proposals">
            {visible.map((proposal) => {
              const sensitive = proposal.payload.columns.filter((c) => c.classification && c.classification !== "internal").length
              return (
                <li key={proposal.id} className="flex items-start justify-between gap-4 p-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{proposal.objectName}</span>
                      <StatusBadge status={proposal.status} />
                      {sensitive > 0 ? <Badge variant="outline">{sensitive} sensitive column(s)</Badge> : null}
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {connectorName(proposal.connectorId)} · {proposal.payload.columns.length} column(s) ·{" "}
                      {proposal.payload.columns.map((c) => `${c.name}:${c.role}`).slice(0, 6).join(", ")}
                    </div>
                  </div>
                  {canWrite && proposal.status === "pending" ? (
                    <div className="flex items-center gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setAcceptTarget(proposal)
                          setTargetSet(NEW_SET)
                          setNewName(proposal.objectName.slice(0, 100))
                        }}
                      >
                        <Check className="mr-1 h-3 w-3" />
                        Accept
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => void onReject(proposal)}>
                        <X className="mr-1 h-3 w-3" />
                        Reject
                      </Button>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h4 className="font-medium">Snapshots</h4>
        {snapshots.loading ? (
          <LoadingRow />
        ) : snapshots.rows.length === 0 ? (
          <EmptyRow>No snapshots recorded yet.</EmptyRow>
        ) : (
          <ul className="divide-y rounded-md border text-sm" data-testid="catalog-snapshots">
            {snapshots.rows.map((snapshot) => (
              <li key={snapshot.id} className="flex items-center justify-between gap-4 p-3">
                <span>
                  {connectorName(snapshot.connectorId)} · {snapshot.objectCount} object(s)
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {snapshot.fingerprint.slice(0, 10)} · {formatDate(snapshot.takenAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog open={scanOpen} onOpenChange={setScanOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Record schema snapshot</DialogTitle>
            <DialogDescription>
              Prefer live introspection against SQL Server (vault credential). Paste JSON only as a fallback when the
              driver cannot reach the host.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="snapshot-connector">Connection</Label>
              <Select value={connectorId} onValueChange={setConnectorId}>
                <SelectTrigger id="snapshot-connector">
                  <SelectValue placeholder="Choose a connection" />
                </SelectTrigger>
                <SelectContent>
                  {connectors.rows.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Source</Label>
              <Select value={scanMode} onValueChange={(v) => setScanMode(v as "live" | "paste")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="live">Live SQL Server introspection</SelectItem>
                  <SelectItem value="paste">Paste JSON (offline fallback)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {scanMode === "paste" ? (
              <div className="space-y-2">
                <Label htmlFor="snapshot-objects">Objects (JSON array)</Label>
                <Textarea
                  id="snapshot-objects"
                  className="min-h-[220px] font-mono text-xs"
                  spellCheck={false}
                  value={objectsText}
                  onChange={(e) => setObjectsText(e.target.value)}
                />
                {!objects ? (
                  <p className="text-xs text-destructive">Provide a non-empty array of {"{ name, columns: [{ name, type }] }"}.</p>
                ) : null}
              </div>
            ) : (
              <p className="flex items-start gap-2 text-sm text-muted-foreground">
                <Database className="mt-0.5 h-4 w-4 shrink-0" />
                Reads INFORMATION_SCHEMA over the connector&apos;s vault credential (read-only login required).
              </p>
            )}
            <FormFooter
              sticky={false}
              onCancel={() => setScanOpen(false)}
              onSave={() => void onScan()}
              saveLabel={scanMode === "live" ? "Introspect & record" : "Record"}
              isSaving={scanning || liveScanning}
              isDirty={Boolean(connectorId) && (scanMode === "live" || Boolean(objects))}
              isValid={Boolean(connectorId) && (scanMode === "live" || Boolean(objects))}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={acceptTarget !== null} onOpenChange={(next) => !next && setAcceptTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Accept {acceptTarget?.objectName}</DialogTitle>
            <DialogDescription>Adds the object to a draft mapping set. Approval stays a separate step.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="accept-target">Target mapping set</Label>
              <Select value={targetSet} onValueChange={setTargetSet}>
                <SelectTrigger id="accept-target">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NEW_SET}>New mapping set</SelectItem>
                  {draftOrApprovedSets.map((m) => (
                    <SelectItem key={m.setKey} value={m.setKey}>
                      {m.name} (v{m.version}, {m.status})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {targetSet === NEW_SET ? (
              <div className="space-y-2">
                <Label htmlFor="accept-name">Mapping set name</Label>
                <Input id="accept-name" value={newName} maxLength={100} onChange={(e) => setNewName(e.target.value)} />
              </div>
            ) : null}
            <FormFooter
              sticky={false}
              onCancel={() => setAcceptTarget(null)}
              onSave={() => void onAccept()}
              saveLabel="Accept"
              isSaving={accepting}
              isDirty
              isValid={targetSet !== NEW_SET || Boolean(newName.trim())}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
