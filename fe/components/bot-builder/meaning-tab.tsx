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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import {
  approveMeaning,
  createMeaning,
  listMappingSets,
  listMeaning,
  retireMeaning,
  updateMeaning,
} from "@/lib/actions/bot-builder/bot-builder-actions"
import { Check, Pencil, Plus, Trash2, Undo2 } from "lucide-react"
import { useState } from "react"
import {
  EmptyRow,
  IssueList,
  LoadingRow,
  StatusBadge,
  TabHeader,
  callApi,
  splitList,
  type Issue,
  type MappingSet,
} from "./builder-shared"

type Definition = {
  id: string
  defKey: string
  version: number
  kind: string
  name: string
  description: string
  mappingSetKey?: string | null
  definition: Record<string, unknown>
  status: string
  issues: Issue[]
}

const KINDS = [
  { value: "metric", label: "Metrics" },
  { value: "entity", label: "Entities" },
  { value: "term", label: "Terms" },
  { value: "value", label: "Value aliases" },
] as const
const AGGREGATIONS = ["count", "count_distinct", "sum", "avg", "min", "max", "ratio"] as const
const OPS = ["eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null"] as const
const NO_SET = "__none__"

type FilterRow = { column: string; op: string; values: string }

type Form = {
  defKey: string
  name: string
  description: string
  mappingSetKey: string
  object: string
  aggregation: string
  column: string
  numerator: string
  denominator: string
  unit: string
  synonyms: string
  filters: FilterRow[]
  key: string
  meaning: string
  canonical: string
  aliases: string
}

const EMPTY: Form = {
  defKey: "",
  name: "",
  description: "",
  mappingSetKey: NO_SET,
  object: "",
  aggregation: "count",
  column: "",
  numerator: "",
  denominator: "",
  unit: "",
  synonyms: "",
  filters: [],
  key: "",
  meaning: "",
  canonical: "",
  aliases: "",
}

function buildDefinition(kind: string, form: Form): Record<string, unknown> {
  switch (kind) {
    case "metric": {
      const definition: Record<string, unknown> = { object: form.object.trim(), aggregation: form.aggregation }
      if (form.column.trim()) definition.column = form.column.trim()
      if (form.aggregation === "ratio") {
        definition.numerator = form.numerator.trim()
        definition.denominator = form.denominator.trim()
      }
      if (form.unit.trim()) definition.unit = form.unit.trim()
      const synonyms = splitList(form.synonyms)
      if (synonyms.length) definition.synonyms = synonyms
      const filters = form.filters.filter((f) => f.column.trim()).map((f) => ({ column: f.column.trim(), op: f.op, values: splitList(f.values) }))
      if (filters.length) definition.filters = filters
      return definition
    }
    case "entity":
      return { object: form.object.trim(), key: form.key.trim() }
    case "term":
      return { meaning: form.meaning.trim(), synonyms: splitList(form.synonyms) }
    default:
      return { object: form.object.trim(), column: form.column.trim(), canonical: form.canonical, aliases: splitList(form.aliases) }
  }
}

function formFromRow(row: Definition): Form {
  const d = row.definition as Record<string, unknown>
  const str = (value: unknown) => (typeof value === "string" ? value : "")
  const list = (value: unknown) => (Array.isArray(value) ? (value as string[]).join(", ") : "")
  return {
    ...EMPTY,
    defKey: row.defKey,
    name: row.name,
    description: row.description,
    mappingSetKey: row.mappingSetKey ?? NO_SET,
    object: str(d.object),
    aggregation: str(d.aggregation) || "count",
    column: str(d.column),
    numerator: str(d.numerator),
    denominator: str(d.denominator),
    unit: str(d.unit),
    synonyms: list(d.synonyms),
    filters: Array.isArray(d.filters)
      ? (d.filters as { column: string; op: string; values?: string[] }[]).map((f) => ({ column: f.column, op: f.op, values: (f.values ?? []).join(", ") }))
      : [],
    key: str(d.key),
    meaning: str(d.meaning),
    canonical: str(d.canonical),
    aliases: list(d.aliases),
  }
}

function summary(row: Definition): string {
  const d = row.definition as Record<string, string | undefined>
  switch (row.kind) {
    case "metric":
      return d.aggregation === "ratio" ? `${d.numerator} / ${d.denominator}` : `${d.aggregation}${d.column ? `(${d.column})` : ""} on ${d.object}`
    case "entity":
      return `${d.object} · key ${d.key}`
    case "term":
      return d.meaning ?? ""
    default:
      return `${d.object}.${d.column} = ${d.canonical}`
  }
}

export function MeaningTab({ canWrite, canManage }: { canWrite: boolean; canManage: boolean }) {
  const { rows, loading, refresh } = useMountOnceList<Definition>(() => listMeaning<Definition>(), "meaning definitions")
  const mappingSets = useMountOnceList<MappingSet>(() => listMappingSets<MappingSet>(), "mapping sets")
  const [kind, setKind] = useState<string>(KINDS[0].value)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [editing, setEditing] = useState<Definition | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)
  const [busyId, setBusyId] = useState<string | null>(null)

  const visible = rows.filter((row) => row.kind === kind)
  const kindLabel = KINDS.find((k) => k.value === kind)?.label ?? kind
  const setOptions = mappingSets.rows
  const valid = Boolean(
    form.name.trim() &&
      (editing || /^[a-z][a-z0-9_]{0,63}$/u.test(form.defKey)) &&
      (kind === "term" ? form.meaning.trim() : kind === "entity" ? form.object.trim() && form.key.trim() : kind === "value" ? form.object.trim() && form.column.trim() : form.object.trim())
  )

  function openCreate() {
    setEditing(null)
    setForm(EMPTY)
    setOpen(true)
  }

  function openEdit(row: Definition) {
    setEditing(row)
    setForm(formFromRow(row))
    setOpen(true)
  }

  async function onSave() {
    setSaving(true)
    const definition = buildDefinition(kind, form)
    const mappingSetKey = form.mappingSetKey === NO_SET ? null : form.mappingSetKey
    const result = await callApi(
      () =>
        editing
          ? updateMeaning(editing.id, { name: form.name.trim(), description: form.description.trim(), mappingSetKey, definition })
          : createMeaning({ defKey: form.defKey, kind, name: form.name.trim(), description: form.description.trim(), mappingSetKey, definition }),
      "Failed to save definition",
      editing ? "Definition saved (new draft if it was approved)" : "Definition created"
    )
    setSaving(false)
    if (result.ok) {
      setOpen(false)
      await refresh()
    }
  }

  async function onLifecycle(row: Definition, action: "approve" | "retire") {
    setBusyId(row.id)
    const result = await callApi(
      () => (action === "approve" ? approveMeaning(row.id) : retireMeaning(row.id)),
      `Failed to ${action} definition`,
      action === "approve" ? "Definition approved" : "Definition retired"
    )
    setBusyId(null)
    if (result.ok) await refresh()
  }

  return (
    <div className="space-y-4">
      <TabHeader
        title="Meaning"
        description="Business metrics, entities, terms and value aliases. Metrics are checked against approved mapping sets before approval."
        actions={
          canWrite ? (
            <Button onClick={openCreate}>
              <Plus className="mr-2 h-4 w-4" />
              New {kindLabel.toLowerCase().replace(/s$/u, "")}
            </Button>
          ) : null
        }
      />
      <Tabs value={kind} onValueChange={setKind}>
        <TabsList>
          {KINDS.map((option) => (
            <TabsTrigger key={option.value} value={option.value}>
              {option.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {loading ? (
        <LoadingRow />
      ) : visible.length === 0 ? (
        <EmptyRow>No {kindLabel.toLowerCase()} yet.</EmptyRow>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="meaning-list">
          {visible.map((row) => (
            <li key={row.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <code className="text-xs text-muted-foreground">{row.defKey}</code>
                  <span className="text-xs text-muted-foreground">v{row.version}</span>
                  <StatusBadge status={row.status} />
                </div>
                <div className="text-sm text-muted-foreground">{summary(row)}</div>
                {row.status === "draft" ? <IssueList issues={row.issues} /> : null}
              </div>
              <div className="flex items-center gap-1">
                {canWrite ? (
                  <Button variant="ghost" size="icon" aria-label={`Edit ${row.name}`} onClick={() => openEdit(row)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                ) : null}
                {canManage && row.status === "draft" ? (
                  <Button variant="outline" size="sm" disabled={busyId === row.id} onClick={() => void onLifecycle(row, "approve")}>
                    <Check className="mr-1 h-3 w-3" />
                    Approve
                  </Button>
                ) : null}
                {canManage && row.status === "approved" ? (
                  <Button variant="outline" size="sm" disabled={busyId === row.id} onClick={() => void onLifecycle(row, "retire")}>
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
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? `Edit ${editing.name}` : `New ${kindLabel.toLowerCase().replace(/s$/u, "")}`}</DialogTitle>
            <DialogDescription>Bind it to a mapping set so its objects and columns are verified.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="meaning-key">Key</Label>
                <Input
                  id="meaning-key"
                  value={form.defKey}
                  disabled={Boolean(editing)}
                  maxLength={64}
                  placeholder="total_visits"
                  onChange={(e) => setForm({ ...form, defKey: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="meaning-name">Name</Label>
                <Input id="meaning-name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="meaning-description">Description</Label>
              <Textarea id="meaning-description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            {kind !== "term" ? (
              <div className="space-y-2">
                <Label htmlFor="meaning-set">Mapping set</Label>
                <Select value={form.mappingSetKey} onValueChange={(mappingSetKey) => setForm({ ...form, mappingSetKey })}>
                  <SelectTrigger id="meaning-set">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_SET}>Not bound</SelectItem>
                    {setOptions.map((m) => (
                      <SelectItem key={m.setKey} value={m.setKey}>
                        {m.name} (v{m.version}, {m.status})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {kind === "metric" ? (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="metric-object">Object</Label>
                    <Input id="metric-object" value={form.object} onChange={(e) => setForm({ ...form, object: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="metric-agg">Aggregation</Label>
                    <Select value={form.aggregation} onValueChange={(aggregation) => setForm({ ...form, aggregation })}>
                      <SelectTrigger id="metric-agg">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {AGGREGATIONS.map((a) => (
                          <SelectItem key={a} value={a}>
                            {a}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                {form.aggregation === "ratio" ? (
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="metric-num">Numerator metric key</Label>
                      <Input id="metric-num" value={form.numerator} onChange={(e) => setForm({ ...form, numerator: e.target.value })} />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="metric-den">Denominator metric key</Label>
                      <Input id="metric-den" value={form.denominator} onChange={(e) => setForm({ ...form, denominator: e.target.value })} />
                    </div>
                  </div>
                ) : form.aggregation !== "count" ? (
                  <div className="space-y-2">
                    <Label htmlFor="metric-column">Column</Label>
                    <Input id="metric-column" value={form.column} onChange={(e) => setForm({ ...form, column: e.target.value })} />
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="metric-unit">Unit</Label>
                    <Input id="metric-unit" value={form.unit} maxLength={40} onChange={(e) => setForm({ ...form, unit: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="metric-synonyms">Synonyms (comma separated)</Label>
                    <Input id="metric-synonyms" value={form.synonyms} onChange={(e) => setForm({ ...form, synonyms: e.target.value })} />
                  </div>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>Row conditions</Label>
                    <Button type="button" variant="outline" size="sm" onClick={() => setForm({ ...form, filters: [...form.filters, { column: "", op: "eq", values: "" }] })}>
                      <Plus className="mr-1 h-3 w-3" />
                      Add condition
                    </Button>
                  </div>
                  {form.filters.map((filter, index) => (
                    <div key={index} className="grid grid-cols-[1fr_8rem_1fr_auto] items-center gap-2">
                      <Input
                        aria-label={`Condition column ${index + 1}`}
                        placeholder="Column"
                        value={filter.column}
                        onChange={(e) => setForm({ ...form, filters: form.filters.map((f, i) => (i === index ? { ...f, column: e.target.value } : f)) })}
                      />
                      <Select value={filter.op} onValueChange={(op) => setForm({ ...form, filters: form.filters.map((f, i) => (i === index ? { ...f, op } : f)) })}>
                        <SelectTrigger aria-label={`Condition operator ${index + 1}`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {OPS.map((op) => (
                            <SelectItem key={op} value={op}>
                              {op}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Input
                        aria-label={`Condition values ${index + 1}`}
                        placeholder="Values"
                        value={filter.values}
                        disabled={filter.op === "is_null" || filter.op === "not_null"}
                        onChange={(e) => setForm({ ...form, filters: form.filters.map((f, i) => (i === index ? { ...f, values: e.target.value } : f)) })}
                      />
                      <Button type="button" variant="ghost" size="icon" aria-label={`Remove condition ${index + 1}`} onClick={() => setForm({ ...form, filters: form.filters.filter((_, i) => i !== index) })}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              </>
            ) : null}

            {kind === "entity" ? (
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="entity-object">Object</Label>
                  <Input id="entity-object" value={form.object} onChange={(e) => setForm({ ...form, object: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="entity-key">Key column</Label>
                  <Input id="entity-key" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} />
                </div>
              </div>
            ) : null}

            {kind === "term" ? (
              <>
                <div className="space-y-2">
                  <Label htmlFor="term-meaning">Meaning</Label>
                  <Textarea id="term-meaning" value={form.meaning} onChange={(e) => setForm({ ...form, meaning: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="term-synonyms">Synonyms (comma separated)</Label>
                  <Input id="term-synonyms" value={form.synonyms} onChange={(e) => setForm({ ...form, synonyms: e.target.value })} />
                </div>
              </>
            ) : null}

            {kind === "value" ? (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="value-object">Object</Label>
                    <Input id="value-object" value={form.object} onChange={(e) => setForm({ ...form, object: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="value-column">Column</Label>
                    <Input id="value-column" value={form.column} onChange={(e) => setForm({ ...form, column: e.target.value })} />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="value-canonical">Stored value</Label>
                    <Input id="value-canonical" value={form.canonical} maxLength={200} onChange={(e) => setForm({ ...form, canonical: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="value-aliases">Aliases (comma separated)</Label>
                    <Input id="value-aliases" value={form.aliases} onChange={(e) => setForm({ ...form, aliases: e.target.value })} />
                  </div>
                </div>
              </>
            ) : null}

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
    </div>
  )
}
