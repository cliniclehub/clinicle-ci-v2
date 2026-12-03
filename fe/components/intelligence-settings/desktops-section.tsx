"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Plus, Trash2 } from "lucide-react"
import { Field, OptionSelect, SectionCard } from "./settings-fields"
import {
  parseList,
  uniqueId,
  type DesktopProfile,
  type DesktopsConfig,
  type SettingsCatalog,
} from "./settings-types"

type Props = {
  value: DesktopsConfig
  catalog: SettingsCatalog
  readOnly: boolean
  onChange: (next: DesktopsConfig) => void
}

export function DesktopsSection({ value, catalog, readOnly, onChange }: Props) {
  function patchProfile(id: string, patch: Partial<DesktopProfile>) {
    onChange({ ...value, profiles: value.profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)) })
  }

  function addProfile() {
    const id = uniqueId("desktop", value.profiles.map((p) => p.id))
    const profile: DesktopProfile = {
      id,
      label: "New desktop profile",
      kind: "browser",
      startUrl: null,
      allowedDomains: [],
      viewportWidth: 1280,
      viewportHeight: 800,
      headless: true,
      recordSteps: false,
      maxActions: 60,
      cwd: null,
    }
    onChange({
      ...value,
      profiles: [...value.profiles, profile],
      defaultProfileId: value.defaultProfileId ?? id,
    })
  }

  function removeProfile(id: string) {
    const remaining = value.profiles.filter((p) => p.id !== id)
    onChange({
      ...value,
      profiles: remaining,
      defaultProfileId: value.defaultProfileId === id ? (remaining[0]?.id ?? null) : value.defaultProfileId,
    })
  }

  return (
    <SectionCard
      title="Desktops"
      description="Browser / computer-use profiles that bots can run against. Restrict browsing with allowed domains."
      actions={
        !readOnly ? (
          <Button size="sm" variant="outline" onClick={addProfile}>
            <Plus className="mr-1 h-4 w-4" /> Add profile
          </Button>
        ) : null
      }
    >
      <label className="flex items-center justify-between rounded-md border p-3 text-sm">
        Enable desktops for this organization
        <Switch
          checked={value.enabled}
          disabled={readOnly}
          onCheckedChange={(v) => onChange({ ...value, enabled: v })}
          aria-label="Enable desktops"
        />
      </label>

      {value.profiles.length === 0 ? (
        <p className="text-sm text-muted-foreground">No desktop profiles configured.</p>
      ) : (
        <>
          <Field id="default-desktop" label="Default profile">
            <OptionSelect
              id="default-desktop"
              value={value.defaultProfileId}
              options={value.profiles.map((p) => ({ value: p.id, label: p.label || p.id }))}
              allowNone
              disabled={readOnly}
              onChange={(v) => onChange({ ...value, defaultProfileId: v })}
            />
          </Field>
          <div className="space-y-4">
            {value.profiles.map((p) => (
              <div key={p.id} className="rounded-md border p-3 space-y-3" data-testid={`desktop-${p.id}`}>
                <div className="flex items-center justify-between">
                  <code className="text-xs text-muted-foreground">{p.id}</code>
                  {!readOnly ? (
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove profile ${p.label}`}
                      onClick={() => removeProfile(p.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  ) : null}
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <Field id={`d-label-${p.id}`} label="Label">
                    <Input
                      id={`d-label-${p.id}`}
                      value={p.label}
                      readOnly={readOnly}
                      onChange={(e) => patchProfile(p.id, { label: e.target.value })}
                    />
                  </Field>
                  <Field id={`d-kind-${p.id}`} label="Kind">
                    <OptionSelect
                      id={`d-kind-${p.id}`}
                      value={p.kind}
                      options={catalog.desktopKinds.map((k) => ({ value: k, label: k }))}
                      disabled={readOnly}
                      onChange={(v) => v && patchProfile(p.id, { kind: v })}
                    />
                  </Field>
                  <Field id={`d-url-${p.id}`} label="Start URL">
                    <Input
                      id={`d-url-${p.id}`}
                      value={p.startUrl ?? ""}
                      readOnly={readOnly}
                      placeholder="https://"
                      onChange={(e) => patchProfile(p.id, { startUrl: e.target.value || null })}
                    />
                  </Field>
                  <Field id={`d-cwd-${p.id}`} label="Works on (cwd)" hint="Working directory for computer profiles.">
                    <Input
                      id={`d-cwd-${p.id}`}
                      value={p.cwd ?? ""}
                      readOnly={readOnly}
                      onChange={(e) => patchProfile(p.id, { cwd: e.target.value || null })}
                    />
                  </Field>
                  <Field
                    id={`d-domains-${p.id}`}
                    label="Allowed domains"
                    hint="Hostnames, comma or newline separated. Blank allows any."
                  >
                    <Input
                      id={`d-domains-${p.id}`}
                      value={p.allowedDomains.join(", ")}
                      readOnly={readOnly}
                      onChange={(e) => patchProfile(p.id, { allowedDomains: parseList(e.target.value) })}
                    />
                  </Field>
                  <div className="grid grid-cols-2 gap-3">
                    <Field id={`d-w-${p.id}`} label="Viewport width">
                      <Input
                        id={`d-w-${p.id}`}
                        type="number"
                        min={320}
                        value={p.viewportWidth}
                        readOnly={readOnly}
                        onChange={(e) =>
                          patchProfile(p.id, { viewportWidth: Number(e.target.value) || p.viewportWidth })
                        }
                      />
                    </Field>
                    <Field id={`d-h-${p.id}`} label="Viewport height">
                      <Input
                        id={`d-h-${p.id}`}
                        type="number"
                        min={240}
                        value={p.viewportHeight}
                        readOnly={readOnly}
                        onChange={(e) =>
                          patchProfile(p.id, { viewportHeight: Number(e.target.value) || p.viewportHeight })
                        }
                      />
                    </Field>
                  </div>
                  <Field
                    id={`d-max-${p.id}`}
                    label="Max actions per session"
                    hint="Hard cap for navigate / click / type / screenshot / extract (1–500)."
                  >
                    <Input
                      id={`d-max-${p.id}`}
                      type="number"
                      min={1}
                      max={500}
                      value={p.maxActions ?? 60}
                      readOnly={readOnly}
                      onChange={(e) =>
                        patchProfile(p.id, {
                          maxActions: Math.max(1, Math.min(500, Number(e.target.value) || 60)),
                        })
                      }
                    />
                  </Field>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="flex items-center justify-between rounded-md border p-3 text-sm">
                    Headless
                    <Switch
                      checked={p.headless}
                      disabled={readOnly}
                      onCheckedChange={(v) => patchProfile(p.id, { headless: v })}
                      aria-label={`Headless ${p.label}`}
                    />
                  </label>
                  <label className="flex items-center justify-between rounded-md border p-3 text-sm">
                    Record steps
                    <Switch
                      checked={p.recordSteps}
                      disabled={readOnly}
                      onCheckedChange={(v) => patchProfile(p.id, { recordSteps: v })}
                      aria-label={`Record steps ${p.label}`}
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </SectionCard>
  )
}
