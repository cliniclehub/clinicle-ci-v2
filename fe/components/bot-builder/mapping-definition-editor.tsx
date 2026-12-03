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
import { Textarea } from "@/components/ui/textarea"
import { Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import type { MappingColumn, MappingDefinition, MappingObject } from "./builder-shared"
import { parseJsonObject } from "./builder-shared"

const ROLES = ["dimension", "measure", "time", "identifier", "text"] as const
const CLASSIFICATIONS = ["internal", "confidential", "restricted"] as const
const ROW_FILTER_SOURCES = ["workspace", "person_email", "department", "clinic_role"] as const
const UNSET = "__unset__"

type RowFilterForm = {
  column: string
  source: (typeof ROW_FILTER_SOURCES)[number]
  valuesText: string
  allRowsText: string
}

function parseRowFilter(raw?: Record<string, unknown> | null): RowFilterForm | null {
  if (!raw || typeof raw !== "object") return null
  const source = String(raw.source || "")
  if (!ROW_FILTER_SOURCES.includes(source as (typeof ROW_FILTER_SOURCES)[number])) return null
  const values = raw.values && typeof raw.values === "object" && !Array.isArray(raw.values) ? (raw.values as Record<string, string[]>) : {}
  const valuesText = Object.entries(values)
    .map(([key, items]) => `${key}=${(items || []).join("|")}`)
    .join("\n")
  const allRows = Array.isArray(raw.allRows) ? (raw.allRows as string[]) : []
  return {
    column: String(raw.column || ""),
    source: source as (typeof ROW_FILTER_SOURCES)[number],
    valuesText,
    allRowsText: allRows.join(", "),
  }
}

function serializeRowFilter(form: RowFilterForm): Record<string, unknown> | undefined {
  if (!form.column.trim()) return undefined
  const values: Record<string, string[]> = {}
  for (const line of form.valuesText.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const items = trimmed
      .slice(eq + 1)
      .split("|")
      .map((item) => item.trim())
      .filter(Boolean)
    if (key && items.length) values[key] = items
  }
  const allRows = form.allRowsText
    .split(/[\n,]/u)
    .map((item) => item.trim())
    .filter(Boolean)
  const out: Record<string, unknown> = {
    column: form.column.trim(),
    source: form.source,
  }
  if (form.source === "department" || form.source === "clinic_role") {
    out.values = values
  } else if (allRows.length) {
    // workspace / person_email do not take values maps; keep empty for server validation.
  }
  if (allRows.length && (form.source === "department" || form.source === "clinic_role")) {
    out.allRows = allRows
  }
  return out
}

export function emptyDefinition(): MappingDefinition {
  return { objects: [{ name: "dbo.", columns: [{ name: "", role: "dimension", classification: "internal" }] }] }
}

/** True when every object and column is named (the server validates the rest). */
export function definitionComplete(definition: MappingDefinition): boolean {
  return (
    definition.objects.length > 0 &&
    definition.objects.every(
      (object) => object.name.trim().length > 0 && object.columns.length > 0 && object.columns.every((c) => c.name.trim().length > 0)
    )
  )
}

type Props = {
  value: MappingDefinition
  onChange: (next: MappingDefinition) => void
  readOnly?: boolean
}

export function MappingDefinitionEditor({ value, onChange, readOnly = false }: Props) {
  const [advanced, setAdvanced] = useState(false)
  const [jsonText, setJsonText] = useState("")
  const jsonValid = advanced ? parseJsonObject(jsonText) !== null : true

  function toggleAdvanced() {
    if (!advanced) setJsonText(JSON.stringify(value, null, 2))
    setAdvanced((current) => !current)
  }

  function updateObject(index: number, patch: Partial<MappingObject>) {
    onChange({ ...value, objects: value.objects.map((object, i) => (i === index ? { ...object, ...patch } : object)) })
  }

  function updateColumn(objectIndex: number, columnIndex: number, patch: Partial<MappingColumn>) {
    const object = value.objects[objectIndex]
    updateObject(objectIndex, { columns: object.columns.map((column, i) => (i === columnIndex ? { ...column, ...patch } : column)) })
  }

  if (advanced) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="mapping-json">Definition (JSON)</Label>
          <Button type="button" variant="ghost" size="sm" onClick={toggleAdvanced}>
            Back to structured editor
          </Button>
        </div>
        <Textarea
          id="mapping-json"
          className="min-h-[260px] font-mono text-xs"
          spellCheck={false}
          readOnly={readOnly}
          value={jsonText}
          onChange={(event) => {
            setJsonText(event.target.value)
            const parsed = parseJsonObject(event.target.value)
            if (parsed && Array.isArray(parsed.objects)) onChange(parsed as MappingDefinition)
          }}
        />
        {!jsonValid ? <p className="text-xs text-destructive">Must be a valid JSON object.</p> : null}
        <p className="text-xs text-muted-foreground">
          Use JSON for row filters, entities, relationships, glossary terms and query templates.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div className="flex-1 space-y-2">
          <Label htmlFor="mapping-domain">Domain</Label>
          <Input
            id="mapping-domain"
            value={value.domain ?? ""}
            maxLength={100}
            disabled={readOnly}
            onChange={(event) => onChange({ ...value, domain: event.target.value })}
          />
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={toggleAdvanced}>
          Advanced (JSON)
        </Button>
      </div>

      {value.objects.map((object, objectIndex) => (
        <fieldset key={objectIndex} className="space-y-3 rounded-md border p-3">
          <legend className="px-1 text-xs text-muted-foreground">Object {objectIndex + 1}</legend>
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1">
              <Label htmlFor={`obj-name-${objectIndex}`}>View / table (schema.object)</Label>
              <Input
                id={`obj-name-${objectIndex}`}
                value={object.name}
                maxLength={256}
                disabled={readOnly}
                onChange={(event) => updateObject(objectIndex, { name: event.target.value })}
              />
            </div>
            <div className="flex-1 space-y-1">
              <Label htmlFor={`obj-desc-${objectIndex}`}>Description</Label>
              <Input
                id={`obj-desc-${objectIndex}`}
                value={object.description ?? ""}
                maxLength={1000}
                disabled={readOnly}
                onChange={(event) => updateObject(objectIndex, { description: event.target.value })}
              />
            </div>
            {!readOnly && value.objects.length > 1 ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove object ${object.name || objectIndex + 1}`}
                onClick={() => onChange({ ...value, objects: value.objects.filter((_, i) => i !== objectIndex) })}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            ) : null}
          </div>

          <div className="space-y-2">
            {object.columns.map((column, columnIndex) => (
              <div key={columnIndex} className="grid grid-cols-[1.4fr_1fr_1fr_1fr_auto] items-center gap-2">
                <Input
                  aria-label={`Column name ${objectIndex + 1}.${columnIndex + 1}`}
                  placeholder="Column"
                  value={column.name}
                  maxLength={256}
                  disabled={readOnly}
                  onChange={(event) => updateColumn(objectIndex, columnIndex, { name: event.target.value })}
                />
                <Input
                  aria-label={`Column type ${objectIndex + 1}.${columnIndex + 1}`}
                  placeholder="Type"
                  value={column.type ?? ""}
                  maxLength={64}
                  disabled={readOnly}
                  onChange={(event) => updateColumn(objectIndex, columnIndex, { type: event.target.value || undefined })}
                />
                <Select
                  value={column.role ?? UNSET}
                  disabled={readOnly}
                  onValueChange={(role) => updateColumn(objectIndex, columnIndex, { role: role === UNSET ? undefined : role })}
                >
                  <SelectTrigger aria-label={`Column role ${objectIndex + 1}.${columnIndex + 1}`}>
                    <SelectValue placeholder="Role" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={UNSET}>No role</SelectItem>
                    {ROLES.map((role) => (
                      <SelectItem key={role} value={role}>
                        {role}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={column.classification ?? "internal"}
                  disabled={readOnly}
                  onValueChange={(classification) => updateColumn(objectIndex, columnIndex, { classification })}
                >
                  <SelectTrigger aria-label={`Column classification ${objectIndex + 1}.${columnIndex + 1}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CLASSIFICATIONS.map((classification) => (
                      <SelectItem key={classification} value={classification}>
                        {classification}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!readOnly && object.columns.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove column ${column.name || columnIndex + 1}`}
                    onClick={() => updateObject(objectIndex, { columns: object.columns.filter((_, i) => i !== columnIndex) })}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                ) : (
                  <span />
                )}
              </div>
            ))}
            {!readOnly ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  updateObject(objectIndex, { columns: [...object.columns, { name: "", role: "dimension", classification: "internal" }] })
                }
              >
                <Plus className="mr-1 h-3 w-3" />
                Add column
              </Button>
            ) : null}
          </div>

          <RowFilterEditor
            objectIndex={objectIndex}
            value={parseRowFilter(object.rowFilter)}
            readOnly={readOnly}
            onChange={(next) => updateObject(objectIndex, { rowFilter: next })}
          />
        </fieldset>
      ))}

      {!readOnly ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange({ ...value, objects: [...value.objects, ...emptyDefinition().objects] })}>
          <Plus className="mr-1 h-3 w-3" />
          Add object
        </Button>
      ) : null}
    </div>
  )
}

function RowFilterEditor({
  objectIndex,
  value,
  readOnly,
  onChange,
}: {
  objectIndex: number
  value: RowFilterForm | null
  readOnly: boolean
  onChange: (next: Record<string, unknown> | undefined) => void
}) {
  const enabled = value !== null
  const form = value ?? { column: "", source: "workspace" as const, valuesText: "", allRowsText: "" }
  const needsMap = form.source === "department" || form.source === "clinic_role"

  return (
    <div className="space-y-2 rounded-md border border-dashed p-3">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={`row-filter-enable-${objectIndex}`}>Row filter</Label>
        {!readOnly ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            id={`row-filter-enable-${objectIndex}`}
            onClick={() =>
              onChange(enabled ? undefined : { column: "", source: "workspace", values: {}, allRows: [] })
            }
          >
            {enabled ? "Remove" : "Add"}
          </Button>
        ) : null}
      </div>
      {!enabled ? (
        <p className="text-xs text-muted-foreground">
          Optional tenant/person scoping. Finance and restricted connections should usually set one.
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`row-filter-col-${objectIndex}`}>Column</Label>
            <Input
              id={`row-filter-col-${objectIndex}`}
              value={form.column}
              disabled={readOnly}
              maxLength={256}
              onChange={(event) =>
                onChange(serializeRowFilter({ ...form, column: event.target.value }) || { column: event.target.value, source: form.source })
              }
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`row-filter-source-${objectIndex}`}>Source</Label>
            <Select
              value={form.source}
              disabled={readOnly}
              onValueChange={(source) =>
                onChange(
                  serializeRowFilter({
                    ...form,
                    source: source as (typeof ROW_FILTER_SOURCES)[number],
                  }) || { column: form.column, source }
                )
              }
            >
              <SelectTrigger id={`row-filter-source-${objectIndex}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROW_FILTER_SOURCES.map((source) => (
                  <SelectItem key={source} value={source}>
                    {source}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {needsMap ? (
            <>
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor={`row-filter-values-${objectIndex}`}>
                  Value map (one per line: key=dbValue|dbValue2)
                </Label>
                <Textarea
                  id={`row-filter-values-${objectIndex}`}
                  className="min-h-[80px] font-mono text-xs"
                  disabled={readOnly}
                  value={form.valuesText}
                  onChange={(event) =>
                    onChange(serializeRowFilter({ ...form, valuesText: event.target.value }) || {
                      column: form.column,
                      source: form.source,
                      values: {},
                    })
                  }
                />
              </div>
              <div className="space-y-1 md:col-span-2">
                <Label htmlFor={`row-filter-all-${objectIndex}`}>Roles/departments that see all rows</Label>
                <Input
                  id={`row-filter-all-${objectIndex}`}
                  disabled={readOnly}
                  value={form.allRowsText}
                  onChange={(event) =>
                    onChange(serializeRowFilter({ ...form, allRowsText: event.target.value }) || {
                      column: form.column,
                      source: form.source,
                    })
                  }
                />
              </div>
            </>
          ) : (
            <p className="text-xs text-muted-foreground md:col-span-2">
              {form.source === "workspace"
                ? "Rows are limited to the caller’s workspace claim."
                : "Rows are limited to the caller’s person email claim."}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
