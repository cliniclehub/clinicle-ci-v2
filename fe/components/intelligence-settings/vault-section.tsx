"use client"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Plus, Trash2 } from "lucide-react"
import { Field, OptionSelect, SectionCard } from "./settings-fields"
import { uniqueId, type SecretRef, type SettingsCatalog, type VaultConfig } from "./settings-types"

type Props = {
  value: VaultConfig
  catalog: SettingsCatalog
  readOnly: boolean
  onChange: (next: VaultConfig) => void
  onRemoveSecret: (ref: string) => void
}

export function VaultSection({ value, catalog, readOnly, onChange, onRemoveSecret }: Props) {
  function patchSecret(ref: string, patch: Partial<SecretRef>) {
    onChange({ ...value, secrets: value.secrets.map((s) => (s.ref === ref ? { ...s, ...patch } : s)) })
  }

  function addSecret() {
    const ref = uniqueId("secret", value.secrets.map((s) => s.ref))
    onChange({
      ...value,
      secrets: [
        ...value.secrets,
        { ref, label: "New secret", kind: "api_key", source: "env", locator: "" },
      ],
    })
  }

  return (
    <SectionCard
      title="Vault"
      description="Secret references only. Point to a server environment variable or an external vault path. Raw secret values are rejected and never stored here."
      actions={
        !readOnly ? (
          <Button size="sm" variant="outline" onClick={addSecret}>
            <Plus className="mr-1 h-4 w-4" /> Add secret reference
          </Button>
        ) : null
      }
    >
      {value.secrets.length === 0 ? (
        <p className="text-sm text-muted-foreground">No secret references configured.</p>
      ) : (
        <div className="space-y-4">
          {value.secrets.map((s) => (
            <div key={s.ref} className="rounded-md border p-3 space-y-3" data-testid={`secret-${s.ref}`}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">{s.ref}</code>
                  {s.source === "env" && s.resolved === true ? <Badge variant="secondary">Resolved</Badge> : null}
                  {s.source === "env" && s.resolved === false ? <Badge variant="outline">Not set on server</Badge> : null}
                </div>
                {!readOnly ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove secret ${s.label}`}
                    onClick={() => onRemoveSecret(s.ref)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                ) : null}
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <Field id={`s-label-${s.ref}`} label="Label">
                  <Input
                    id={`s-label-${s.ref}`}
                    value={s.label}
                    readOnly={readOnly}
                    onChange={(e) => patchSecret(s.ref, { label: e.target.value })}
                  />
                </Field>
                <Field id={`s-kind-${s.ref}`} label="Kind">
                  <OptionSelect
                    id={`s-kind-${s.ref}`}
                    value={s.kind}
                    options={catalog.secretKinds.map((k) => ({ value: k, label: k }))}
                    disabled={readOnly}
                    onChange={(v) => v && patchSecret(s.ref, { kind: v })}
                  />
                </Field>
                <Field id={`s-source-${s.ref}`} label="Source">
                  <OptionSelect
                    id={`s-source-${s.ref}`}
                    value={s.source}
                    options={catalog.secretSources.map((k) => ({ value: k, label: k }))}
                    disabled={readOnly}
                    onChange={(v) => v && patchSecret(s.ref, { source: v, resolved: null })}
                  />
                </Field>
                <Field
                  id={`s-locator-${s.ref}`}
                  label={s.source === "env" ? "Environment variable" : "Vault path / URI"}
                  hint={s.source === "env" ? "UPPER_SNAKE_CASE name, e.g. OPENAI_API_KEY" : "e.g. vault://kv/clinic/openai"}
                >
                  <Input
                    id={`s-locator-${s.ref}`}
                    value={s.locator}
                    readOnly={readOnly}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => patchSecret(s.ref, { locator: e.target.value, resolved: null })}
                  />
                </Field>
              </div>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  )
}
