"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Plus, Trash2 } from "lucide-react"
import { Field, OptionSelect, SectionCard } from "./settings-fields"
import {
  parseList,
  toNumberOrNull,
  uniqueId,
  type EngineEntry,
  type EnginesConfig,
  type ProviderEntry,
  type ProvidersConfig,
  type SettingsCatalog,
  type VaultConfig,
} from "./settings-types"

type Props = {
  providers: ProvidersConfig
  engines: EnginesConfig
  vault: VaultConfig
  catalog: SettingsCatalog
  readOnly: boolean
  onProviders: (next: ProvidersConfig) => void
  onEngines: (next: EnginesConfig) => void
}

export function ProvidersSection({
  providers,
  engines,
  vault,
  catalog,
  readOnly,
  onProviders,
  onEngines,
}: Props) {
  const providerOptions = providers.items.map((p) => ({ value: p.id, label: p.label || p.id }))
  const secretOptions = vault.secrets.map((s) => ({ value: s.ref, label: `${s.label} (${s.ref})` }))
  const engineOptions = engines.items.map((e) => ({ value: e.id, label: e.label || e.id }))

  function patchProvider(id: string, patch: Partial<ProviderEntry>) {
    onProviders({
      ...providers,
      items: providers.items.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    })
  }

  function addProvider() {
    const kind = catalog.providerKinds[0] ?? "openai"
    const id = uniqueId(kind, providers.items.map((p) => p.id))
    const entry: ProviderEntry = {
      id,
      label: kind,
      kind,
      baseUrl: null,
      enabled: true,
      keyRef: null,
      defaultModel: null,
      models: [],
    }
    onProviders({
      ...providers,
      items: [...providers.items, entry],
      defaultProviderId: providers.defaultProviderId ?? id,
    })
  }

  function removeProvider(id: string) {
    const remaining = providers.items.filter((p) => p.id !== id)
    onProviders({
      ...providers,
      items: remaining,
      defaultProviderId:
        providers.defaultProviderId === id ? (remaining[0]?.id ?? null) : providers.defaultProviderId,
    })
    // Engines that depended on this provider are removed to keep references valid.
    const keptEngines = engines.items.filter((e) => e.providerId !== id)
    if (keptEngines.length !== engines.items.length) {
      onEngines({
        ...engines,
        items: keptEngines,
        defaultEngineId: keptEngines.some((e) => e.id === engines.defaultEngineId)
          ? engines.defaultEngineId
          : null,
      })
    }
  }

  function patchEngine(id: string, patch: Partial<EngineEntry>) {
    onEngines({
      ...engines,
      items: engines.items.map((e) => (e.id === id ? { ...e, ...patch } : e)),
    })
  }

  function addEngine() {
    const provider = providers.items[0]
    if (!provider) return
    const id = uniqueId(`${provider.id}-engine`, engines.items.map((e) => e.id))
    const entry: EngineEntry = {
      id,
      label: "New engine",
      providerId: provider.id,
      model: provider.defaultModel ?? "",
      purpose: "chat",
      enabled: true,
      temperature: null,
      maxOutputTokens: null,
    }
    onEngines({
      ...engines,
      items: [...engines.items, entry],
      defaultEngineId: engines.defaultEngineId ?? id,
    })
  }

  function removeEngine(id: string) {
    const remaining = engines.items.filter((e) => e.id !== id)
    onEngines({
      ...engines,
      items: remaining,
      defaultEngineId: engines.defaultEngineId === id ? (remaining[0]?.id ?? null) : engines.defaultEngineId,
    })
  }

  return (
    <div className="space-y-6">
      <SectionCard
        title="AI providers"
        description="Model vendors available to the organization. API keys are referenced from the Vault tab; raw keys are never stored."
        actions={
          !readOnly ? (
            <Button size="sm" variant="outline" onClick={addProvider}>
              <Plus className="mr-1 h-4 w-4" /> Add provider
            </Button>
          ) : null
        }
      >
        {providers.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No providers configured.</p>
        ) : (
          <>
            <Field id="default-provider" label="Default provider">
              <OptionSelect
                id="default-provider"
                value={providers.defaultProviderId}
                options={providerOptions}
                allowNone
                disabled={readOnly}
                onChange={(v) => onProviders({ ...providers, defaultProviderId: v })}
              />
            </Field>
            <div className="space-y-4">
              {providers.items.map((p) => (
                <div key={p.id} className="rounded-md border p-3 space-y-3" data-testid={`provider-${p.id}`}>
                  <div className="flex items-center justify-between gap-2">
                    <code className="text-xs text-muted-foreground">{p.id}</code>
                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-2 text-xs">
                        Enabled
                        <Switch
                          checked={p.enabled}
                          disabled={readOnly}
                          onCheckedChange={(v) => patchProvider(p.id, { enabled: v })}
                          aria-label={`Enable ${p.label}`}
                        />
                      </label>
                      {!readOnly ? (
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Remove provider ${p.label}`}
                          onClick={() => removeProvider(p.id)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <Field id={`p-label-${p.id}`} label="Label">
                      <Input
                        id={`p-label-${p.id}`}
                        value={p.label}
                        readOnly={readOnly}
                        onChange={(e) => patchProvider(p.id, { label: e.target.value })}
                      />
                    </Field>
                    <Field id={`p-kind-${p.id}`} label="Kind">
                      <OptionSelect
                        id={`p-kind-${p.id}`}
                        value={p.kind}
                        options={catalog.providerKinds.map((k) => ({ value: k, label: k }))}
                        disabled={readOnly}
                        onChange={(v) => v && patchProvider(p.id, { kind: v })}
                      />
                    </Field>
                    <Field id={`p-base-${p.id}`} label="Base URL" hint="Optional override (Azure, Ollama, gateways).">
                      <Input
                        id={`p-base-${p.id}`}
                        value={p.baseUrl ?? ""}
                        readOnly={readOnly}
                        placeholder="https://"
                        onChange={(e) => patchProvider(p.id, { baseUrl: e.target.value || null })}
                      />
                    </Field>
                    <Field id={`p-key-${p.id}`} label="API key reference" hint="Pick a secret from the Vault tab.">
                      <OptionSelect
                        id={`p-key-${p.id}`}
                        value={p.keyRef}
                        options={secretOptions}
                        allowNone
                        disabled={readOnly}
                        onChange={(v) => patchProvider(p.id, { keyRef: v })}
                      />
                    </Field>
                    <Field id={`p-model-${p.id}`} label="Default model">
                      <Input
                        id={`p-model-${p.id}`}
                        value={p.defaultModel ?? ""}
                        readOnly={readOnly}
                        onChange={(e) => patchProvider(p.id, { defaultModel: e.target.value || null })}
                      />
                    </Field>
                    <Field id={`p-models-${p.id}`} label="Models" hint="Comma or newline separated.">
                      <Input
                        id={`p-models-${p.id}`}
                        value={p.models.join(", ")}
                        readOnly={readOnly}
                        onChange={(e) => patchProvider(p.id, { models: parseList(e.target.value) })}
                      />
                    </Field>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </SectionCard>

      <SectionCard
        title="Engines"
        description="Named model + purpose bindings that bots and defaults select from."
        actions={
          !readOnly ? (
            <Button size="sm" variant="outline" onClick={addEngine} disabled={providers.items.length === 0}>
              <Plus className="mr-1 h-4 w-4" /> Add engine
            </Button>
          ) : null
        }
      >
        {providers.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Add a provider before configuring engines.</p>
        ) : engines.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No engines configured.</p>
        ) : (
          <>
            <Field id="default-engine" label="Default engine">
              <OptionSelect
                id="default-engine"
                value={engines.defaultEngineId}
                options={engineOptions}
                allowNone
                disabled={readOnly}
                onChange={(v) => onEngines({ ...engines, defaultEngineId: v })}
              />
            </Field>
            <div className="space-y-4">
              {engines.items.map((e) => (
                <div key={e.id} className="rounded-md border p-3 space-y-3" data-testid={`engine-${e.id}`}>
                  <div className="flex items-center justify-between gap-2">
                    <code className="text-xs text-muted-foreground">{e.id}</code>
                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-2 text-xs">
                        Enabled
                        <Switch
                          checked={e.enabled}
                          disabled={readOnly}
                          onCheckedChange={(v) => patchEngine(e.id, { enabled: v })}
                          aria-label={`Enable ${e.label}`}
                        />
                      </label>
                      {!readOnly ? (
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Remove engine ${e.label}`}
                          onClick={() => removeEngine(e.id)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <Field id={`e-label-${e.id}`} label="Label">
                      <Input
                        id={`e-label-${e.id}`}
                        value={e.label}
                        readOnly={readOnly}
                        onChange={(ev) => patchEngine(e.id, { label: ev.target.value })}
                      />
                    </Field>
                    <Field id={`e-provider-${e.id}`} label="Provider">
                      <OptionSelect
                        id={`e-provider-${e.id}`}
                        value={e.providerId}
                        options={providerOptions}
                        disabled={readOnly}
                        onChange={(v) => v && patchEngine(e.id, { providerId: v })}
                      />
                    </Field>
                    <Field id={`e-model-${e.id}`} label="Model">
                      <Input
                        id={`e-model-${e.id}`}
                        value={e.model}
                        readOnly={readOnly}
                        onChange={(ev) => patchEngine(e.id, { model: ev.target.value })}
                      />
                    </Field>
                    <Field id={`e-purpose-${e.id}`} label="Purpose">
                      <OptionSelect
                        id={`e-purpose-${e.id}`}
                        value={e.purpose}
                        options={catalog.enginePurposes.map((k) => ({ value: k, label: k }))}
                        disabled={readOnly}
                        onChange={(v) => v && patchEngine(e.id, { purpose: v })}
                      />
                    </Field>
                    <Field id={`e-temp-${e.id}`} label="Temperature" hint="0 – 2, blank for provider default.">
                      <Input
                        id={`e-temp-${e.id}`}
                        type="number"
                        step="0.1"
                        min={0}
                        max={2}
                        value={e.temperature ?? ""}
                        readOnly={readOnly}
                        onChange={(ev) => patchEngine(e.id, { temperature: toNumberOrNull(ev.target.value) })}
                      />
                    </Field>
                    <Field id={`e-max-${e.id}`} label="Max output tokens">
                      <Input
                        id={`e-max-${e.id}`}
                        type="number"
                        min={1}
                        value={e.maxOutputTokens ?? ""}
                        readOnly={readOnly}
                        onChange={(ev) => patchEngine(e.id, { maxOutputTokens: toNumberOrNull(ev.target.value) })}
                      />
                    </Field>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </SectionCard>
    </div>
  )
}
