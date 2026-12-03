"use client"

import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Field, OptionSelect, SectionCard } from "./settings-fields"
import {
  toNumberOrNull,
  type BotDefaults,
  type EnginesConfig,
  type SettingsCatalog,
} from "./settings-types"

const APPROVAL_HINTS: Record<string, string> = {
  ask: "Ask before every tool call.",
  edits: "Ask before edits; allow read-only tools.",
  auto: "Auto-run safe tools; ask for risky ones.",
  full: "Run all tools without asking.",
  custom: "Per-agent allow/deny rules decide.",
}

type Props = {
  value: BotDefaults
  engines: EnginesConfig
  catalog: SettingsCatalog
  readOnly: boolean
  onChange: (next: BotDefaults) => void
}

function intField(text: string, fallback: number): number {
  const n = toNumberOrNull(text)
  return n === null ? fallback : Math.trunc(n)
}

export function BotDefaultsSection({ value, engines, catalog, readOnly, onChange }: Props) {
  const engineOptions = engines.items.map((e) => ({ value: e.id, label: e.label || e.id }))
  const patch = (next: Partial<BotDefaults>) => onChange({ ...value, ...next })

  return (
    <div className="space-y-6">
      <SectionCard
        title="Bot defaults"
        description="Applied to new bots and used when a bot does not override the setting."
      >
        <div className="grid gap-3 md:grid-cols-2">
          <Field id="bd-approval" label="Approval mode" hint={APPROVAL_HINTS[value.approvalMode]}>
            <OptionSelect
              id="bd-approval"
              value={value.approvalMode}
              options={catalog.approvalModes.map((m) => ({ value: m, label: m }))}
              disabled={readOnly}
              onChange={(v) => v && patch({ approvalMode: v })}
            />
          </Field>
          <Field id="bd-reply" label="Reply style">
            <OptionSelect
              id="bd-reply"
              value={value.replyStyle}
              options={catalog.replyStyles.map((m) => ({ value: m, label: m }))}
              disabled={readOnly}
              onChange={(v) => v && patch({ replyStyle: v })}
            />
          </Field>
          <Field id="bd-engine" label="Default engine">
            <OptionSelect
              id="bd-engine"
              value={value.defaultEngineId}
              options={engineOptions}
              allowNone
              disabled={readOnly}
              onChange={(v) => patch({ defaultEngineId: v })}
            />
          </Field>
          <Field id="bd-fallback" label="Fallback engines" hint="Tried in order if the default engine fails.">
            <div className="flex flex-wrap gap-2" id="bd-fallback">
              {engineOptions.length === 0 ? (
                <span className="text-xs text-muted-foreground">No engines configured.</span>
              ) : (
                engineOptions.map((option) => {
                  const checked = value.fallbackEngineIds.includes(option.value)
                  return (
                    <label key={option.value} className="flex items-center gap-1.5 text-xs rounded border px-2 py-1">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={readOnly || option.value === value.defaultEngineId}
                        onChange={(e) =>
                          patch({
                            fallbackEngineIds: e.target.checked
                              ? [...value.fallbackEngineIds, option.value]
                              : value.fallbackEngineIds.filter((id) => id !== option.value),
                          })
                        }
                      />
                      {option.label}
                    </label>
                  )
                })
              )}
            </div>
          </Field>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex items-center justify-between rounded-md border p-3 text-sm">
            Browser tools enabled by default
            <Switch
              checked={value.browserEnabled}
              disabled={readOnly}
              onCheckedChange={(v) => patch({ browserEnabled: v })}
              aria-label="Browser tools enabled by default"
            />
          </label>
          <label className="flex items-center justify-between rounded-md border p-3 text-sm">
            Memory enabled by default
            <Switch
              checked={value.memoryEnabled}
              disabled={readOnly}
              onCheckedChange={(v) => patch({ memoryEnabled: v })}
              aria-label="Memory enabled by default"
            />
          </label>
        </div>
      </SectionCard>

      <SectionCard title="Limits" description="Hard ceilings enforced per turn and per organization.">
        <div className="grid gap-3 md:grid-cols-3">
          <Field id="bd-steps" label="Max tool steps per turn" hint="1 – 100">
            <Input
              id="bd-steps"
              type="number"
              min={1}
              max={100}
              value={value.maxToolSteps}
              readOnly={readOnly}
              onChange={(e) => patch({ maxToolSteps: intField(e.target.value, value.maxToolSteps) })}
            />
          </Field>
          <Field id="bd-seconds" label="Max turn seconds" hint="5 – 3600">
            <Input
              id="bd-seconds"
              type="number"
              min={5}
              max={3600}
              value={value.maxTurnSeconds}
              readOnly={readOnly}
              onChange={(e) => patch({ maxTurnSeconds: intField(e.target.value, value.maxTurnSeconds) })}
            />
          </Field>
          <Field id="bd-concurrent" label="Max concurrent runs" hint="1 – 100">
            <Input
              id="bd-concurrent"
              type="number"
              min={1}
              max={100}
              value={value.maxConcurrentRuns}
              readOnly={readOnly}
              onChange={(e) => patch({ maxConcurrentRuns: intField(e.target.value, value.maxConcurrentRuns) })}
            />
          </Field>
          <Field id="bd-tokens" label="Daily token limit" hint="Blank for unlimited.">
            <Input
              id="bd-tokens"
              type="number"
              min={1}
              value={value.dailyTokenLimit ?? ""}
              readOnly={readOnly}
              onChange={(e) => patch({ dailyTokenLimit: toNumberOrNull(e.target.value) })}
            />
          </Field>
          <Field id="bd-spend" label="Monthly spend limit (USD)" hint="Blank for unlimited.">
            <Input
              id="bd-spend"
              type="number"
              min={0}
              step="0.01"
              value={value.monthlySpendLimitUsd ?? ""}
              readOnly={readOnly}
              onChange={(e) => patch({ monthlySpendLimitUsd: toNumberOrNull(e.target.value) })}
            />
          </Field>
        </div>
      </SectionCard>
    </div>
  )
}
