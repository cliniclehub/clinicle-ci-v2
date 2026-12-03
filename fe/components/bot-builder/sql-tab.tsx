"use client"

import { useMountOnceList } from "@/components/intelligence/use-mount-once-list"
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
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  approveMappingSet,
  createMappingSet,
  createSqlConnector,
  deleteSqlConnector,
  listMappingApprovals,
  listMappingSets,
  listSqlConnectors,
  retireMappingSet,
  testSqlConnector,
  updateMappingSet,
  updateSqlConnector,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { Check, History, Loader2, Pencil, Plus, Power, Trash2, Undo2, Wifi } from "lucide-react"
import { useState, type ReactNode } from "react"
import { toast } from "sonner"
import {
  EmptyRow,
  IssueList,
  LoadingRow,
  StatusBadge,
  TIER_LABELS,
  TabHeader,
  callApi,
  formatDate,
  type Connector,
  type MappingDefinition,
  type MappingSet,
} from "./builder-shared"
import { MappingDefinitionEditor, definitionComplete, emptyDefinition } from "./mapping-definition-editor"

type Props = { canWrite: boolean; canManage: boolean }

export function SqlTab({ canWrite, canManage }: Props) {
  return (
    <div className="space-y-8">
      <ConnectorsSection canWrite={canWrite} canManage={canManage} />
      <MappingSetsSection canWrite={canWrite} canManage={canManage} />
    </div>
  )
}

//#region Connectors
type ConnectorForm = {
  name: string
  host: string
  port: string
  databaseName: string
  username: string
  credentialRef: string
  encrypt: boolean
  trustServerCertificate: boolean
  maxRows: string
  timeoutMs: string
  tier: string
}

const EMPTY_CONNECTOR: ConnectorForm = {
  name: "",
  host: "",
  port: "1433",
  databaseName: "",
  username: "",
  credentialRef: "",
  encrypt: true,
  trustServerCertificate: false,
  maxRows: "500",
  timeoutMs: "30000",
  tier: "general",
}

function ConnectorsSection({ canWrite, canManage }: Props) {
  const { rows, loading, refresh } = useMountOnceList<Connector>(() => listSqlConnectors<Connector>(), "SQL connections")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<Connector | null>(null)
  const [form, setForm] = useState<ConnectorForm>(EMPTY_CONNECTOR)

  const valid = Boolean(form.name.trim() && form.host.trim() && form.databaseName.trim() && form.username.trim())

  function openCreate() {
    setEditing(null)
    setForm(EMPTY_CONNECTOR)
    setOpen(true)
  }

  function openEdit(row: Connector) {
    setEditing(row)
    setForm({
      name: row.name,
      host: row.host,
      port: String(row.port),
      databaseName: row.databaseName,
      username: row.username,
      credentialRef: "",
      encrypt: row.encrypt,
      trustServerCertificate: row.trustServerCertificate,
      maxRows: String(row.maxRows),
      timeoutMs: String(row.timeoutMs),
      tier: row.tier,
    })
    setOpen(true)
  }

  async function onSave() {
    setSaving(true)
    const body: Record<string, unknown> = {
      name: form.name.trim(),
      host: form.host.trim(),
      port: Number(form.port),
      databaseName: form.databaseName.trim(),
      username: form.username.trim(),
      encrypt: form.encrypt,
      trustServerCertificate: form.trustServerCertificate,
      maxRows: Number(form.maxRows),
      timeoutMs: Number(form.timeoutMs),
      tier: form.tier,
    }
    // The vault reference is write-only: omit it on edit to keep the stored one.
    if (form.credentialRef.trim()) body.credentialRef = form.credentialRef.trim()
    const result = await callApi(
      () => (editing ? updateSqlConnector(editing.id, body) : createSqlConnector(body)),
      "Failed to save SQL connection",
      editing ? "SQL connection updated" : "SQL connection created"
    )
    setSaving(false)
    if (result.ok) {
      setOpen(false)
      await refresh()
    }
  }

  async function onToggle(row: Connector) {
    const result = await callApi(
      () => updateSqlConnector(row.id, { status: row.disabled ? "active" : "disabled" }),
      "Failed to update SQL connection",
      row.disabled ? "Connection turned on" : "Connection turned off"
    )
    if (result.ok) await refresh()
  }

  async function onDelete(row: Connector) {
    const result = await callApi(() => deleteSqlConnector(row.id), "Failed to delete SQL connection", "Connection deleted")
    if (result.ok) await refresh()
  }

  async function onTest(row: Connector) {
    const result = await callApi(
      () => testSqlConnector<{ ok: boolean; serverVersion?: string }>(row.id),
      "SQL connection test failed"
    )
    if (result.ok) {
      const { ok, serverVersion } = result.data
      if (ok) {
        toast.success(serverVersion ? `Connection OK · SQL Server ${serverVersion}` : "Connection OK")
      } else {
        toast.error("Connection checks reported failures — see Bot Builder Runs/Audit")
      }
    }
  }

  return (
    <section className="space-y-3">
      <TabHeader
        title="SQL Server connections"
        description="Read-only connections. Passwords stay in the vault; only a reference is stored here."
        actions={
          canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New connection
            </Button>
          ) : null
        }
      />
      {loading ? (
        <LoadingRow />
      ) : rows.length === 0 ? (
        <EmptyRow>No SQL connections yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="sql-connectors">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <StatusBadge status={row.disabled ? "disabled" : "active"} />
                  <span className="rounded border px-1.5 text-xs">{TIER_LABELS[row.tier] ?? row.tier}</span>
                  {!row.hasCredential ? <span className="text-xs text-amber-600">no credential reference</span> : null}
                </div>
                <div className="text-sm text-muted-foreground">
                  {row.username}@{row.host}:{row.port}/{row.databaseName} · max {row.maxRows} rows · {row.timeoutMs} ms
                </div>
              </div>
              {canWrite ? (
                <div className="flex items-center gap-1">
                  {row.hasCredential && !row.disabled ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Test ${row.name}`}
                      onClick={() => void onTest(row)}
                    >
                      <Wifi className="h-4 w-4" />
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="icon" aria-label={`Edit ${row.name}`} onClick={() => openEdit(row)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`${row.disabled ? "Turn on" : "Turn off"} ${row.name}`}
                    onClick={() => void onToggle(row)}
                  >
                    <Power className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" aria-label={`Delete ${row.name}`} onClick={() => void onDelete(row)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit SQL connection" : "New SQL connection"}</DialogTitle>
            <DialogDescription>Mapping sets decide which views a bot may read on this connection.</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-4">
            <Field id="conn-name" label="Name" className="col-span-2">
              <Input id="conn-name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field id="conn-host" label="Host">
              <Input id="conn-host" value={form.host} maxLength={253} onChange={(e) => setForm({ ...form, host: e.target.value })} />
            </Field>
            <Field id="conn-port" label="Port">
              <Input id="conn-port" type="number" min={1} max={65535} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} />
            </Field>
            <Field id="conn-db" label="Database">
              <Input id="conn-db" value={form.databaseName} maxLength={128} onChange={(e) => setForm({ ...form, databaseName: e.target.value })} />
            </Field>
            <Field id="conn-user" label="Username">
              <Input id="conn-user" value={form.username} maxLength={128} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            </Field>
            <Field id="conn-cred" label={editing?.hasCredential ? "Vault reference (leave empty to keep)" : "Vault reference"} className="col-span-2">
              <Input
                id="conn-cred"
                value={form.credentialRef}
                maxLength={255}
                placeholder="vault key name"
                onChange={(e) => setForm({ ...form, credentialRef: e.target.value })}
              />
            </Field>
            <Field id="conn-rows" label="Max rows">
              <Input id="conn-rows" type="number" min={1} max={5000} value={form.maxRows} onChange={(e) => setForm({ ...form, maxRows: e.target.value })} />
            </Field>
            <Field id="conn-timeout" label="Timeout (ms)">
              <Input id="conn-timeout" type="number" min={1000} max={120000} value={form.timeoutMs} onChange={(e) => setForm({ ...form, timeoutMs: e.target.value })} />
            </Field>
            <Field id="conn-tier" label="Data tier">
              <Select value={form.tier} disabled={!canManage} onValueChange={(tier) => setForm({ ...form, tier })}>
                <SelectTrigger id="conn-tier">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(TIER_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <div className="flex items-center gap-2 self-end">
              <Switch id="conn-encrypt" checked={form.encrypt} onCheckedChange={(encrypt) => setForm({ ...form, encrypt })} />
              <Label htmlFor="conn-encrypt">Encrypt</Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id="conn-trust"
                checked={form.trustServerCertificate}
                onCheckedChange={(trustServerCertificate) => setForm({ ...form, trustServerCertificate })}
              />
              <Label htmlFor="conn-trust">Trust server certificate</Label>
            </div>
          </div>
          <FormFooter
            sticky={false}
            onCancel={() => setOpen(false)}
            onSave={() => void onSave()}
            saveLabel={editing ? "Save" : "Create"}
            isSaving={saving}
            isDirty={valid}
            isValid={valid}
          />
        </DialogContent>
      </Dialog>
    </section>
  )
}

function Field({ id, label, className, children }: { id: string; label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`space-y-2 ${className ?? ""}`}>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}
//#endregion

//#region Mapping sets
function MappingSetsSection({ canWrite, canManage }: Props) {
  const connectors = useMountOnceList<Connector>(() => listSqlConnectors<Connector>(), "SQL connections")
  const { rows, loading, refresh } = useMountOnceList<MappingSet>(() => listMappingSets<MappingSet>(), "mapping sets")
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<MappingSet | null>(null)
  const [name, setName] = useState("")
  const [connectorId, setConnectorId] = useState("")
  const [definition, setDefinition] = useState<MappingDefinition>(emptyDefinition())
  const [audienceText, setAudienceText] = useState("")
  const [history, setHistory] = useState<{ set: MappingSet; items: { id: number; version: number; action: string; note: string; createdAt: string }[] } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const connectorName = (id: string) => connectors.rows.find((c) => c.id === id)?.name ?? "Unknown connection"
  const valid = Boolean(name.trim() && connectorId && definitionComplete(definition))

  function openCreate() {
    setEditing(null)
    setName("")
    setConnectorId(connectors.rows.find((c) => !c.disabled)?.id ?? "")
    setDefinition(emptyDefinition())
    setAudienceText("")
    setOpen(true)
  }

  function openEdit(row: MappingSet) {
    setEditing(row)
    setName(row.name)
    setConnectorId(row.connectorId)
    setDefinition(JSON.parse(JSON.stringify(row.definition)) as MappingDefinition)
    const people = (row.audience?.people as string[] | undefined) ?? []
    setAudienceText(people.join(", "))
    setOpen(true)
  }

  async function onSave() {
    setSaving(true)
    const people = audienceText
      .split(/[\n,]/u)
      .map((item) => item.trim())
      .filter(Boolean)
    const audience = { everyone: people.length === 0, teams: [], people }
    const result = await callApi(
      () =>
        editing
          ? updateMappingSet(editing.id, { name: name.trim(), definition, audience })
          : createMappingSet({ connectorId, name: name.trim(), definition, audience }),
      "Failed to save mapping set",
      editing ? "Mapping set saved (new draft if it was approved)" : "Mapping set created"
    )
    setSaving(false)
    if (result.ok) {
      setOpen(false)
      await refresh()
    }
  }

  async function onApprove(row: MappingSet) {
    setBusyId(row.id)
    const result = await callApi(() => approveMappingSet(row.id), "Failed to approve mapping set", "Mapping set approved")
    setBusyId(null)
    if (result.ok) await refresh()
  }

  async function onRetire(row: MappingSet) {
    setBusyId(row.id)
    const result = await callApi(() => retireMappingSet(row.id), "Failed to retire mapping set", "Mapping set retired")
    setBusyId(null)
    if (result.ok) await refresh()
  }

  async function onHistory(row: MappingSet) {
    const result = await callApi(() => listMappingApprovals<{ id: number; version: number; action: string; note: string; createdAt: string }>(row.id), "Failed to load history")
    if (result.ok) setHistory({ set: row, items: result.data })
  }

  return (
    <section className="space-y-3">
      <TabHeader
        title="Mapping sets"
        description="Approved views, columns and meaning a bot may query. Changing an approved set opens a new draft; approval is a separate step."
        actions={
          canWrite ? (
            <Button onClick={openCreate} disabled={connectors.rows.length === 0}>
              <Plus className="mr-2 h-4 w-4" />
              New mapping set
            </Button>
          ) : null
        }
      />
      {loading ? (
        <LoadingRow />
      ) : rows.length === 0 ? (
        <EmptyRow>No mapping sets yet. Add a connection, then map its views here or accept catalog proposals.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="mapping-sets">
          {rows.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <span className="text-xs text-muted-foreground">v{row.version}</span>
                  <StatusBadge status={row.status} />
                </div>
                <div className="text-sm text-muted-foreground">
                  {connectorName(row.connectorId)} · {row.objectCount} object(s)
                  {row.approvedAt ? ` · approved ${formatDate(row.approvedAt)}` : ""}
                </div>
                {row.status === "draft" ? <IssueList issues={row.issues} /> : null}
              </div>
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="icon" aria-label={`History of ${row.name}`} onClick={() => void onHistory(row)}>
                  <History className="h-4 w-4" />
                </Button>
                {canWrite ? (
                  <Button variant="ghost" size="icon" aria-label={`Edit ${row.name}`} onClick={() => openEdit(row)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                ) : null}
                {canManage && row.status === "draft" ? (
                  <Button variant="outline" size="sm" disabled={busyId === row.id} onClick={() => void onApprove(row)}>
                    {busyId === row.id ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Check className="mr-1 h-3 w-3" />}
                    Approve
                  </Button>
                ) : null}
                {canManage && row.status === "approved" ? (
                  <Button variant="outline" size="sm" disabled={busyId === row.id} onClick={() => void onRetire(row)}>
                    <Undo2 className="mr-1 h-3 w-3" />
                    Retire
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : "New mapping set"}</DialogTitle>
            <DialogDescription>
              {editing && editing.status !== "draft"
                ? "Saving opens a new draft version; the approved version stays in use until the draft is approved."
                : "Name each view and column; mark measures, dimensions, identifiers and sensitive columns."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <Field id="mapping-name" label="Name">
                <Input id="mapping-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field id="mapping-connector" label="Connection">
                <Select value={connectorId} disabled={Boolean(editing)} onValueChange={setConnectorId}>
                  <SelectTrigger id="mapping-connector">
                    <SelectValue placeholder="Choose a connection" />
                  </SelectTrigger>
                  <SelectContent>
                    {connectors.rows
                      .filter((c) => !c.disabled || c.id === connectorId)
                      .map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <MappingDefinitionEditor value={definition} onChange={setDefinition} />
            <Field id="mapping-audience" label="Restrict to people (emails, comma separated; empty = everyone)">
              <Textarea id="mapping-audience" value={audienceText} onChange={(e) => setAudienceText(e.target.value)} />
            </Field>
            <FormFooter
              sticky={false}
              onCancel={() => setOpen(false)}
              onSave={() => void onSave()}
              saveLabel={editing ? "Save" : "Create"}
              isSaving={saving}
              isDirty={valid}
              isValid={valid}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={history !== null} onOpenChange={(next) => !next && setHistory(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{history ? `History of ${history.set.name}` : "History"}</DialogTitle>
            <DialogDescription>Every proposal, approval and retirement across all versions.</DialogDescription>
          </DialogHeader>
          {history && history.items.length === 0 ? <EmptyRow>No history yet.</EmptyRow> : null}
          <ul className="space-y-2 text-sm">
            {history?.items.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-2 border-b pb-1">
                <span>
                  v{item.version} · {item.action}
                  {item.note ? ` — ${item.note}` : ""}
                </span>
                <span className="text-xs text-muted-foreground">{formatDate(item.createdAt)}</span>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </section>
  )
}
//#endregion
